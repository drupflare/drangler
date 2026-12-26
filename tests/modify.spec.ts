import { sha256Hex } from '@drupflare/buildsmith/core';
import {
	detectProject,
	packageOf,
	RECORD_CAP,
	selectPackageFiles,
	type PackageFile
} from '@drupflare/buildsmith/migrate';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	moduleNameOf,
	onlyMissingPackages,
	requirePackages,
	runModifyActivate,
	runModifyCheck,
	runModifyDiff,
	runModifyDrop,
	runModifyEnable,
	runModifyInit,
	runModifyList,
	runModifyRelease,
	runModifyRequire,
	runModifyRevisions,
	runModifyRollback,
	runModifyStatus,
	type ModifyDiffReport,
	type ModifyInitReport,
	type ModifyStatusReport
} from '../src/commands/modify';
import { DranglerError, EXIT, FindingError, fromBuildsmith, UsageError } from '../src/errors';
import type { FetchLike } from '../src/health/probe';
import { scriptedRunner, type CommandResult } from '../src/host/exec';
import { memoryFiles, type MemoryFiles } from '../src/host/files';
import type { CheckReport } from '../src/modify/check';
import {
	packBlobs,
	readBlob,
	uploadPackage,
	type BlobEntry,
	type UploadResult
} from '../src/modify/upload';
import { ownerTarget } from '../src/owner';
import { run } from '../src/run';
import { fail, ok, testContext, testGlobals, type TestContext } from './helpers';

const ORIGIN = 'https://mysite.example';
const TOKEN = 'tok-owner-1';
const HOME = '/home/me';
const GLOBAL = `${HOME}/.config/drangler/config.json`;
const DIR = '/work/mantle2';
const MOUNT = 'modules/custom/mantle2';

function tree(over: Record<string, string> = {}): Record<string, string> {
	return {
		[`${DIR}/.git/HEAD`]: 'ref: refs/heads/master',
		[`${DIR}/mantle2.info.yml`]:
			'name: mantle2\ntype: module\ncore_version_requirement: ^11\n\ndependencies:\n  - drupal:node\n  - drupal:key\n',
		[`${DIR}/mantle2.module`]: '<?php\n// v1\n',
		[`${DIR}/src/Service/StreakService.php`]: '<?php\nclass StreakService {}\n',
		...over
	};
}

interface SiteState {
	blobs: Set<string>;
	revisions: {
		rev: string;
		label: string;
		files: number;
		createdAt: number;
		kind: string;
		manifest: Record<string, string>;
	}[];
	active: string | null;
	/** paths the site currently holds for this package */
	live: Map<string, string>;
	calls: { url: string; method: string; body: unknown; raw?: string }[];
	/** a commit the kernel refuses to boot against */
	refuseCommit: boolean;
	installable: string;
	conflicts?: unknown[];
}

function fakeSite(over: Partial<SiteState> = {}): { fetch: FetchLike; state: SiteState } {
	const state: SiteState = {
		blobs: new Set(),
		revisions: [],
		active: null,
		live: new Map(),
		calls: [],
		refuseCommit: false,
		installable: 'installable',
		...over
	};

	const json = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { 'content-type': 'application/json' }
		});

	const fn = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(String(input));
		const raw = typeof init.body === 'string' ? init.body : undefined;
		const body = raw === undefined ? undefined : JSON.parse(raw);
		state.calls.push({ url: url.toString(), method: String(init.method ?? 'GET'), body, raw });

		if (url.pathname === '/serve') {
			return new Response('<html></html>', { headers: { 'x-cfw-cache': 'MISS' } });
		}
		if (url.pathname === '/firstrun') {
			return json({ ok: true, configured: true, firstRunAt: 1 });
		}
		if (url.pathname === '/installable') {
			return json({
				name: url.searchParams.get('module'),
				verdict: state.installable,
				version: '1.4.2',
				conflicts: state.conflicts ?? []
			});
		}
		if (url.pathname === '/install') {
			return json({ ok: true, name: url.searchParams.get('module') });
		}
		if (url.pathname === '/enable') {
			return json({ ok: true, module: url.searchParams.get('module') });
		}
		if (url.pathname === '/git') return json({ ok: true, remotes: [] });
		if (url.pathname !== '/modify') return json({ ok: false }, 404);

		const action = url.searchParams.get('action');
		if (action === 'status') {
			return json({
				ok: true,
				packages:
					state.active === null
						? []
						: [
								{
									package: url.searchParams.get('package'),
									rev: state.active,
									label: state.revisions.at(-1)?.label ?? '',
									files: state.live.size,
									bytes: 100,
									at: 1_757_000_000_000,
									revisions: state.revisions.length
								}
							]
			});
		}
		if (action === 'revisions') {
			return json({
				ok: true,
				revisions: [...state.revisions].reverse(),
				active: state.active
			});
		}
		if (action === 'plan') {
			const declared = (body as { files: { path: string; hash: string }[] }).files;
			const have = declared.filter((f) => state.blobs.has(f.hash)).map((f) => f.hash);
			const want = declared.filter((f) => !state.blobs.has(f.hash)).map((f) => f.hash);
			// the same walk `planDeclared()` does on the worker: over EVERY declared file, against
			// the mounted tree, rather than over the ones whose blobs are already here
			const counts = { added: 0, modified: 0, removed: 0, unchanged: 0 };
			const seen = new Set<string>();
			for (const file of declared) {
				seen.add(file.path);
				const before = state.live.get(file.path);
				if (before === undefined) counts.added++;
				else if (before === file.hash) counts.unchanged++;
				else counts.modified++;
			}
			const removed = [...state.live.keys()].filter((path) => !seen.has(path));
			counts.removed = removed.length;
			return json({
				ok: true,
				have,
				want,
				wantBytes: want.length * 32,
				counts,
				rowsWritten: counts.added + counts.modified + counts.removed,
				removed
			});
		}
		if (action === 'manifest') {
			const wanted = url.searchParams.get('rev') ?? 'active';
			const target =
				wanted === 'active'
					? state.revisions.at(-1)
					: wanted === 'previous'
						? state.revisions.at(-2)
						: state.revisions.find((r) => r.rev === wanted);
			if (target === undefined) return json({ ok: false, error: 'no such revision' }, 404);
			return json({
				ok: true,
				rev: target.rev,
				label: target.label,
				createdAt: target.createdAt,
				active: target.rev === state.active,
				manifest: target.manifest
			});
		}
		if (action === 'blobs') {
			const sent = (body as { blobs: { hash: string }[] }).blobs;
			for (const blob of sent) state.blobs.add(blob.hash);
			return json({ ok: true, stored: sent.length, skipped: 0, bytes: sent.length * 32 });
		}
		if (action === 'commit') {
			const files = (body as { files: { path: string; hash: string }[] }).files;
			const missing = files.filter((f) => !state.blobs.has(f.hash));
			if (missing.length > 0) {
				return json(
					{ ok: false, error: 'file(s) name a blob this site does not hold', missing },
					409
				);
			}
			// `hashManifest()` in the worker, byte for byte: sorted by path, NUL between the two
			// fields. It said space here and in `manifestRev()`, so the fake agreed with the code
			// it was checking and both were wrong against the site that actually stores revisions
			const rev = sha256Hex(
				[...files]
					.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
					.map((f) => `${f.path}\0${f.hash}`)
					.join('\n')
			);
			if (state.refuseCommit) {
				return json(
					{
						ok: false,
						rev,
						applied: false,
						rolledBack: true,
						error: 'rolled back: the kernel refused to boot'
					},
					409
				);
			}
			state.revisions.push({
				rev,
				label: url.searchParams.get('label') ?? '',
				files: files.length,
				createdAt: 1_757_000_000_000,
				kind: 'upload',
				manifest: Object.fromEntries(files.map((f) => [f.path, f.hash]))
			});
			state.active = rev;
			state.live = new Map(files.map((f) => [f.path, f.hash]));
			return json({ ok: true, rev, applied: true, rolledBack: false, counts: {} });
		}
		if (action === 'activate') {
			const wanted = url.searchParams.get('rev');
			const target =
				wanted === 'previous'
					? state.revisions.at(-2)
					: state.revisions.find((r) => r.rev === wanted);
			if (target === undefined) return json({ ok: false, error: 'no such revision' }, 404);
			state.active = target.rev;
			return json({ ok: true, rev: target.rev, applied: true, rolledBack: false });
		}
		if (action === 'drop') {
			const wanted = url.searchParams.get('rev');
			if (wanted === state.active) {
				return json({ ok: false, dropped: false, reason: 'that revision is active' }, 409);
			}
			state.revisions = state.revisions.filter((r) => r.rev !== wanted);
			return json({ ok: true, dropped: true, blobsFreed: 2 });
		}
		return json({ ok: false, error: `unknown action: ${action}` }, 400);
	};
	return { fetch: fn as unknown as FetchLike, state };
}

function ctxFor(
	files: MemoryFiles = memoryFiles(tree()),
	fetch: FetchLike = fakeSite().fetch,
	script: Record<string, CommandResult> = {}
): TestContext {
	return testContext({
		files,
		fetch,
		runner: scriptedRunner(script),
		env: { HOME },
		cwd: DIR
	});
}

const globalsFor = (ctx: TestContext, over = {}) =>
	testGlobals({ json: true, ...over }, ctx, { site: ORIGIN, token: TOKEN });

/** `drangler modify upload` through the parser, which is the only way in */
const upload = (ctx: TestContext, ...flags: string[]) =>
	run(ctx, ['modify', 'upload', '--site', ORIGIN, '--token', TOKEN, '--yes', ...flags]);

/** an upload a later step depends on */
const uploaded = async (ctx: TestContext) =>
	expect(await upload(ctx, '--json'), ctx.io.stderr.join('\n')).toBe(EXIT.OK);

describe('modify init', () => {
	it('writes the module block to drangler.json and the token to the global config', async () => {
		const files = memoryFiles(tree());
		const ctx = ctxFor(files);
		await runModifyInit(ctx, { globals: globalsFor(ctx) });

		const project = JSON.parse(files.written.get(`${DIR}/drangler.json`) as string) as {
			site: { origin: string };
			module: { root: string; package: string };
		};
		expect(project.module).toEqual({ root: '.', package: 'mantle2' });
		expect(project.site.origin).toBe(ORIGIN);
		expect(files.written.get(`${DIR}/drangler.json`)).not.toContain(TOKEN);
		expect(files.written.get(GLOBAL)).toContain(TOKEN);
		expect(files.secrets.has(GLOBAL)).toBe(true);

		expect(ctx.io.json<ModifyInitReport>()).toMatchObject({
			shape: 'module-project',
			package: 'mantle2',
			mount: MOUNT,
			claimed: 'claimed'
		});
	});

	// a claimed site keeps only a hash, so the way to a token is a rotation and not a claim
	it('sends a claimed site with no token to recover-token, not to a claim', async () => {
		const ctx = ctxFor(memoryFiles(tree()));
		await runModifyInit(ctx, {
			globals: testGlobals({ json: true }, ctx, { site: ORIGIN })
		});
		expect(ctx.io.json<ModifyInitReport>()).toMatchObject({
			claimed: 'claimed',
			next: [`drangler recover-token ${ORIGIN} --store`]
		});
	});

	it('exits 2 on a directory that matches no shape, naming what it looked for', async () => {
		const ctx = ctxFor(memoryFiles({ '/work/mantle2/notes.txt': 'x' }));
		const failure = await runModifyInit(ctx, { globals: globalsFor(ctx) }).catch(
			fromBuildsmith
		);
		expect(failure).toBeInstanceOf(UsageError);
	});
});

describe('modify status', () => {
	it('says clean when the local manifest is the live revision', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		const ctx = ctxFor(files, site.fetch);
		await runModifyStatus(ctx, { globals: globalsFor(ctx) });
		const report = ctx.io.json<ModifyStatusReport>();
		expect(report.clean).toBe(true);
		expect(report.live?.rev).toBe(report.local.rev);
	});

	it('reports a site holding no revision of this package yet', async () => {
		const ctx = ctxFor();
		await runModifyStatus(ctx, { globals: globalsFor(ctx) });
		const report = ctx.io.json<ModifyStatusReport>();
		expect(report.live).toBeNull();
		expect(report.notes.join(' ')).toContain('no uploaded revision');
	});
});

describe('modify diff', () => {
	it('exits 3 on a difference and names the paths that would be sent', async () => {
		const ctx = ctxFor();
		await expect(runModifyDiff(ctx, { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			FindingError
		);
		const report = ctx.io.json<ModifyDiffReport>();
		expect(report.clean).toBe(false);
		expect(report.comparedTo).toBe('what is live');
		expect(report.outgoing).toContain(`${MOUNT}/mantle2.module`);
		// nothing is mounted yet, so every declared file is an addition
		expect(report.counts).toMatchObject({ added: 3, modified: 0, removed: 0, unchanged: 0 });
		expect(report.changes.every((c) => c.kind === 'added')).toBe(true);
	});

	/**
	 * The split the site computes, attributed back to paths.
	 *
	 * The route used to count a modified file as REMOVED, because it planned over only the files
	 * whose blobs were already there and a changed file has none. It walks every declared file now,
	 * so an edit, an addition and a deletion each read as themselves in one report.
	 */
	it('separates added from modified from removed against a live tree', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		files.writeText(`${DIR}/mantle2.module`, '<?php\n// edited\n');
		files.writeText(`${DIR}/src/Streak.php`, '<?php\nclass Streak {}\n');
		const ctx = ctxFor(files, site.fetch);
		// the info file is untouched, StreakService.php is gone from neither side
		await expect(runModifyDiff(ctx, { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			FindingError
		);
		const report = ctx.io.json<ModifyDiffReport>();
		expect(report.counts).toMatchObject({ added: 1, modified: 1, removed: 0, unchanged: 2 });
		const byPath = new Map(report.changes.map((c) => [c.path, c.kind]));
		expect(byPath.get(`${MOUNT}/src/Streak.php`)).toBe('added');
		expect(byPath.get(`${MOUNT}/mantle2.module`)).toBe('modified');
		// the list is what differs; an untouched file is counted and not listed
		expect(byPath.has(`${MOUNT}/mantle2.info.yml`)).toBe(false);
		expect(byPath.size).toBe(2);
	});

	it('names a path the site holds and the local tree dropped as removed', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		const shrunk = memoryFiles({
			[`${DIR}/.git/HEAD`]: 'ref: refs/heads/master',
			[`${DIR}/mantle2.info.yml`]: files.readText(`${DIR}/mantle2.info.yml`),
			[`${DIR}/mantle2.module`]: files.readText(`${DIR}/mantle2.module`)
		});
		const ctx = ctxFor(shrunk, site.fetch);
		await expect(runModifyDiff(ctx, { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			FindingError
		);
		const report = ctx.io.json<ModifyDiffReport>();
		expect(report.counts).toMatchObject({ removed: 1, unchanged: 2 });
		expect(report.changes.find((c) => c.kind === 'removed')?.path).toBe(
			`${MOUNT}/src/Service/StreakService.php`
		);
	});

	/** a modified path can still need no bytes, when the site kept the blob from an earlier revision */
	it('separates what changed from what has to be sent', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const first = ctxFor(files, site.fetch);
		await uploaded(first);
		files.writeText(`${DIR}/mantle2.module`, '<?php\n// v2\n');
		const second = ctxFor(files, site.fetch);
		await uploaded(second);
		// back to the first revision's bytes: the site still holds that blob
		files.writeText(`${DIR}/mantle2.module`, '<?php\n// v1\n');

		const ctx = ctxFor(files, site.fetch);
		await expect(runModifyDiff(ctx, { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			FindingError
		);
		const report = ctx.io.json<ModifyDiffReport>();
		expect(report.counts).toMatchObject({ modified: 1 });
		expect(report.outgoing).toEqual([]);
		expect(report.notes.join(' ')).toContain('already holds from an earlier revision');
	});

	describe('--against', () => {
		async function twoRevisions() {
			const site = fakeSite();
			const files = memoryFiles(tree());
			const first = ctxFor(files, site.fetch);
			await uploaded(first);
			files.writeText(`${DIR}/mantle2.module`, '<?php\n// v2\n');
			const second = ctxFor(files, site.fetch);
			await uploaded(second);
			return { site, files };
		}

		it('compares against a stored revision rather than against what is mounted', async () => {
			const { site, files } = await twoRevisions();
			const ctx = ctxFor(files, site.fetch);
			await expect(
				runModifyDiff(ctx, { against: 'previous', globals: globalsFor(ctx) })
			).rejects.toBeInstanceOf(FindingError);
			const report = ctx.io.json<ModifyDiffReport>();
			expect(report.comparedTo).toBe(
				`rev ${(site.state.revisions[0]?.rev as string).slice(0, 8)}`
			);
			expect(report.counts).toMatchObject({ modified: 1, unchanged: 2 });
			expect(report.notes.join(' ')).toContain('not necessarily what is mounted');
		});

		it('is clean against the revision the local tree produced', async () => {
			const { site, files } = await twoRevisions();
			const ctx = ctxFor(files, site.fetch);
			await runModifyDiff(ctx, {
				against: site.state.revisions[1]?.rev as string,
				globals: globalsFor(ctx)
			});
			expect(ctx.io.json<ModifyDiffReport>().clean).toBe(true);
		});

		it('refuses a revision the site does not hold', async () => {
			const { site, files } = await twoRevisions();
			const ctx = ctxFor(files, site.fetch);
			await expect(
				runModifyDiff(ctx, { against: 'f'.repeat(64), globals: globalsFor(ctx) })
			).rejects.toThrow(/no such revision|no revision/);
		});
	});

	it('exits 0 when the site already holds every byte', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		const ctx = ctxFor(files, site.fetch);
		await runModifyDiff(ctx, { globals: globalsFor(ctx) });
		expect(ctx.io.json<ModifyDiffReport>().clean).toBe(true);
	});

	it('prints paths and nothing else under --name-only', async () => {
		const ctx = ctxFor();
		await expect(
			runModifyDiff(ctx, { nameOnly: true, globals: globalsFor(ctx, { json: false }) })
		).rejects.toBeInstanceOf(FindingError);
		for (const line of ctx.io.stdout) expect(line.startsWith(MOUNT)).toBe(true);
		expect(ctx.io.stdout.length).toBe(3);
	});
});

describe('modify check', () => {
	it('passes a clean project and says the lint was skipped without --php', async () => {
		const ctx = ctxFor();
		await runModifyCheck(ctx, { globals: globalsFor(ctx) });
		const report = ctx.io.json<CheckReport>();
		expect(report).toMatchObject({ ok: true, package: 'mantle2', mount: MOUNT });
		expect(report.lint).toMatchObject({ ran: false });
		expect(report.lint.reason).toContain('--php');
	});

	it('exits 3 on a lint failure and repeats the parser message', async () => {
		const ctx = ctxFor(memoryFiles(tree()), fakeSite().fetch, {
			'php --version': ok('PHP 8.4.12 (cli)'),
			[`php -l ${DIR}/mantle2.info.yml`]: ok('No syntax errors detected'),
			[`php -l ${DIR}/mantle2.module`]: fail(
				255,
				'PHP Parse error: syntax error, unexpected'
			),
			[`php -l ${DIR}/src/Service/StreakService.php`]: ok('No syntax errors detected')
		});
		await expect(
			runModifyCheck(ctx, { php: 'php', globals: globalsFor(ctx) })
		).rejects.toBeInstanceOf(FindingError);
		const report = ctx.io.json<CheckReport>();
		expect(report.lint.ran).toBe(true);
		expect(report.findings.join(' ')).toContain('Parse error');
	});

	/**
	 * A file can pass the record cap and still have no request that carries it.
	 *
	 * `RECORD_CAP` is 2,199,995 and the body limit is 2 MiB, so the band between them is real and a
	 * blob cannot be split across two requests.
	 */
	it('names a file too big for a request body, which the record cap alone would let through', async () => {
		const files = memoryFiles(tree({ [`${DIR}/src/Big.php`]: '<?php\n' }));
		const inflated = {
			...files,
			size: (path: string) => (path.endsWith('Big.php') ? 2_150_000 : files.size(path))
		} as MemoryFiles;
		const ctx = ctxFor(inflated);
		await expect(runModifyCheck(ctx, { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			FindingError
		);
		expect(ctx.io.json<CheckReport>().findings.join(' ')).toContain('request body limit');
		expect(2_150_000).toBeLessThan(RECORD_CAP);
	});

	it('refuses two packages in one project that want one mount', async () => {
		const files = memoryFiles({
			'/work/site/core/lib/Drupal.php': '<?php\n',
			'/work/site/modules/custom/a/mantle2.info.yml': 'name: A\ntype: module\n',
			'/work/site/modules/custom/b/mantle2.info.yml': 'name: B\ntype: module\n'
		});
		const ctx = testContext({
			files,
			fetch: fakeSite().fetch,
			env: { HOME },
			cwd: '/work/site'
		});
		await expect(
			runModifyCheck(ctx, { package: 'mantle2', globals: globalsFor(ctx) })
		).rejects.toBeInstanceOf(FindingError);
		expect(ctx.io.json<CheckReport>().collisions[0]?.path).toBe(MOUNT);
	});

	it('resolves every declared dependency against /installable under --deps', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		await runModifyCheck(ctx, { deps: true, globals: globalsFor(ctx) });
		const report = ctx.io.json<CheckReport>();
		expect(report.dependencies.map((d) => d.name)).toEqual(['drupal/node', 'drupal/key']);
		expect(site.state.calls.filter((c) => c.url.includes('/installable'))).toHaveLength(2);
	});
});

describe('modify upload', () => {
	it('sends only what the site is missing on the second upload', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const first = ctxFor(files, site.fetch);
		await uploaded(first);
		expect(first.io.json<UploadResult>()).toMatchObject({
			files: 3,
			stored: 3,
			applied: true,
			rolledBack: false
		});

		files.writeText(`${DIR}/mantle2.module`, '<?php\n// v2\n');
		const second = ctxFor(files, site.fetch);
		await uploaded(second);
		const report = second.io.json<UploadResult>();
		expect(report.plan.have).toHaveLength(2);
		expect(report.plan.want).toHaveLength(1);
		expect(report.stored).toBe(1);
	});

	/** the kernel refused to boot, so nothing the caller asked for happened: exit 1, not 3 */
	it('exits 1 when the commit rolled back, and says the previous revision is still serving', async () => {
		const site = fakeSite({ refuseCommit: true });
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		expect(await upload(ctx, '--json')).toBe(EXIT.FAILED);
		// the report is the first document; the error object follows it
		expect(JSON.parse(ctx.io.stdout[0]!)).toMatchObject({ applied: false, rolledBack: true });
	});

	it('refuses to upload over a check finding, and exits 3 when --force overrides one', async () => {
		const files = memoryFiles(tree());
		const inflated = {
			...files,
			size: (path: string) => (path.endsWith('.module') ? 2_150_000 : files.size(path))
		} as MemoryFiles;
		const site = fakeSite();

		const refused = ctxFor(inflated, site.fetch);
		expect(await upload(refused, '--json')).toBe(EXIT.FINDING);
		expect(refused.io.stderr.join('\n')).toContain('--force');
		// only the read of where the site takes its code from
		expect(site.state.calls.map((c) => new URL(c.url).pathname)).toEqual(['/git']);

		const forced = ctxFor(inflated, site.fetch);
		expect(await upload(forced, '--json', '--force')).toBe(EXIT.FINDING);
		expect(JSON.parse(forced.io.stdout[0]!)).toMatchObject({ applied: true });
	});

	it('sends nothing under --dry-run and still reports the plan', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		expect(await upload(ctx, '--json', '--dry-run')).toBe(EXIT.OK);
		expect(site.state.calls.filter((c) => c.url.includes('action=blobs'))).toHaveLength(0);
		expect(site.state.calls.filter((c) => c.url.includes('action=commit'))).toHaveLength(0);
		expect(ctx.io.json<UploadResult>().plan.want).toHaveLength(3);
	});

	it('labels the revision with the git subject when there is one', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch, {
			'git log -1 --format=%s': ok('add the streak service\n')
		});
		await uploaded(ctx);
		const commit = site.state.calls.find((c) => c.url.includes('action=commit'));
		expect(new URL(commit?.url as string).searchParams.get('label')).toBe(
			'add the streak service'
		);
	});

	it('asks the site to skip the boot check only under --defer-verify', async () => {
		const sent = async (...flags: string[]) => {
			const site = fakeSite();
			const ctx = ctxFor(memoryFiles(tree()), site.fetch);
			expect(await upload(ctx, ...flags)).toBe(EXIT.OK);
			const commit = site.state.calls.find((c) => c.url.includes('action=commit'));
			return new URL(commit?.url as string).searchParams.get('verify');
		};
		expect(await sent()).toBeNull();
		expect(await sent('--defer-verify')).toBe('0');
	});
});

describe('batching', () => {
	/** packs in-memory blobs through the same generator the upload runs, with each blob as its own file */
	async function batchesOf(blobs: BlobEntry[], max?: number): Promise<BlobEntry[][]> {
		const byHash = new Map(blobs.map((blob) => [blob.hash, blob]));
		const files = blobs.map(
			(blob) =>
				({
					path: blob.hash,
					local: blob.hash,
					bytes: 0,
					hash: blob.hash,
					asset: false
				}) as PackageFile
		);
		const out: BlobEntry[][] = [];
		for await (const batch of packBlobs(
			files,
			(file) => byHash.get(file.hash) as BlobEntry,
			max
		)) {
			out.push(batch);
		}
		return out;
	}

	/** the budget is measured on the ENCODED entry, because JSON escaping grows a source */
	it('splits blobs so no request exceeds the body limit', async () => {
		const blobs = Array.from({ length: 4 }, (_, i) => ({
			hash: String(i).repeat(64),
			source: 'x'.repeat(400)
		}));
		expect(await batchesOf(blobs, 2_097_152)).toHaveLength(1);
		const split = await batchesOf(blobs, 1_024 + 1_000);
		expect(split.length).toBeGreaterThan(1);
		expect(split.flat()).toHaveLength(4);
	});

	it('measures the request in UTF-8 bytes, so multi-byte sources do not overflow a batch', async () => {
		const blobs = Array.from({ length: 4 }, (_, i) => ({
			hash: String(i).repeat(64),
			source: '\u00e9'.repeat(400)
		}));
		for (const batch of await batchesOf(blobs, 1_024 + 1_500)) {
			expect(
				new TextEncoder().encode(JSON.stringify({ blobs: batch })).length
			).toBeLessThanOrEqual(1_024 + 1_500);
		}
	});

	it('gives a blob larger than the whole budget its own request', async () => {
		const batches = await batchesOf(
			[{ hash: 'a'.repeat(64), source: 'x'.repeat(5_000) }],
			1_100
		);
		expect(batches).toHaveLength(1);
		expect(batches[0]).toHaveLength(1);
	});

	it('returns nothing for nothing', async () => {
		expect(await batchesOf([])).toEqual([]);
	});

	it('reads a source file as text and an asset as base64', () => {
		const files = memoryFiles({ '/x/a.module': '<?php\n' });
		files.writeBytes('/x/logo.png', Uint8Array.from([0, 255, 128]));
		const blob = (local: string, asset: boolean) =>
			readBlob(files, { path: local, local, bytes: 0, hash: 'h', asset } as PackageFile);
		expect(blob('/x/a.module', false)).toEqual({ hash: 'h', source: '<?php\n' });
		expect(blob('/x/logo.png', true)).toEqual({
			hash: 'h',
			source: 'AP+A',
			encoding: 'base64'
		});
	});

	/** one blob is read ahead of the batch it may close, since its size is only known once it is read */
	it('reads each blob as it is packed, never more than one blob ahead of the batch it closes', async () => {
		const files = ['a', 'b', 'c'].map(
			(name) =>
				({
					path: name,
					local: name,
					bytes: 0,
					hash: name.repeat(64),
					asset: false
				}) as PackageFile
		);
		const events: string[] = [];
		const gen = packBlobs(
			files,
			(file) => {
				events.push(`read ${file.path}`);
				return { hash: file.hash, source: 'x'.repeat(900) };
			},
			2_100
		);
		for await (const batch of gen) events.push(`batch of ${batch.length}`);
		expect(events).toEqual([
			'read a',
			'read b',
			'batch of 1',
			'read c',
			'batch of 1',
			'batch of 1'
		]);
	});
});

describe('the request bytes a fixed tree produces', () => {
	const WIRE = 'tests/fixtures/modify-wire.json';
	const TARGET = { origin: ORIGIN, site: null, token: TOKEN, timeoutMs: 15_000 };

	/** every file kind the selection treats differently: text, BOM, invalid UTF-8, data, binary, oversize */
	function fixedTree(): MemoryFiles {
		const files = memoryFiles(
			tree({
				[`${DIR}/src/Quoted.php`]: '<?php\n// "q" \\ tab\té 漢  \n',
				[`${DIR}/src/Bom.php`]: '﻿<?php\n',
				[`${DIR}/src/Big.php`]: `<?php\n${'x'.repeat(1_500)}\n`,
				[`${DIR}/data/table.csv`]: 'a,b\n1,é\n'
			})
		);
		files.writeBytes(
			`${DIR}/src/Broken.php`,
			new Uint8Array([0x3c, 0x3f, 0x70, 0xff, 0xfe, 0x0a])
		);
		files.writeBytes(
			`${DIR}/data/archive.zip`,
			Uint8Array.from({ length: 300 }, (_, i) => (i * 37) % 256)
		);
		return files;
	}

	/** the bytes before the streaming change: the golden file was recorded from that code */
	it('sends the same bodies, in the same order, as the recorded fixture', async () => {
		const { fetch, state } = fakeSite();
		const files = fixedTree();
		const ctx = ctxFor(files, fetch);
		const pkg = packageOf(detectProject(files, DIR));
		const selection = await selectPackageFiles(files, pkg);
		await uploadPackage(ctx, TARGET, pkg, selection, {
			label: 'wire',
			origin: 'wire',
			maxBodyBytes: 2_000
		});
		const wire = state.calls.map((call) => ({ url: call.url, raw: call.raw ?? null }));
		if (process.env.RECORD_MODIFY_WIRE === '1') {
			writeFileSync(WIRE, `${JSON.stringify(wire, null, 1)}\n`);
		}
		expect(wire).toEqual(JSON.parse(readFileSync(WIRE, 'utf8')));
		expect(wire.filter((call) => call.url.includes('action=blobs')).length).toBeGreaterThan(1);
	});

	it('reads no file content before the plan, and reads each file as its batch is built', async () => {
		const { fetch } = fakeSite();
		const files = fixedTree();
		const log: string[] = [];
		const spied = {
			...files,
			readText: (path: string) => {
				log.push(`read ${path}`);
				return files.readText(path);
			},
			readBytes: (path: string) => {
				log.push(`read ${path}`);
				return files.readBytes(path);
			}
		} as MemoryFiles;
		const traced: FetchLike = (url, init) => {
			log.push(`request ${new URL(String(url)).searchParams.get('action')}`);
			return fetch(url, init);
		};
		const ctx = ctxFor(spied, traced);
		const pkg = packageOf(detectProject(files, DIR));
		const selection = await selectPackageFiles(files, pkg);
		await uploadPackage(ctx, TARGET, pkg, selection, {
			label: 'lazy',
			origin: 'lazy',
			maxBodyBytes: 2_000
		});
		const planAt = log.indexOf('request plan');
		expect(planAt).toBeGreaterThan(-1);
		expect(log.slice(0, planAt)).toEqual([]);
		expect(log.filter((entry) => entry.startsWith('read '))).toHaveLength(
			selection.files.length
		);
		const firstBlobs = log.indexOf('request blobs');
		expect(log.slice(firstBlobs).some((entry) => entry.startsWith('read '))).toBe(true);
	});
});

describe('revisions, activate, rollback and drop', () => {
	async function twoRevisions(): Promise<{
		site: ReturnType<typeof fakeSite>;
		files: MemoryFiles;
	}> {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const first = ctxFor(files, site.fetch);
		await uploaded(first);
		files.writeText(`${DIR}/mantle2.module`, '<?php\n// v2\n');
		const second = ctxFor(files, site.fetch);
		await uploaded(second);
		return { site, files };
	}

	it('lists the stored revisions with the active one marked', async () => {
		const { site, files } = await twoRevisions();
		const ctx = ctxFor(files, site.fetch);
		await runModifyRevisions(ctx, { globals: globalsFor(ctx, { json: false }) });
		expect(ctx.io.text()).toContain('*');
		expect(ctx.io.text().split('\n').length).toBeGreaterThan(3);
	});

	it('rolls back to the revision before the active one', async () => {
		const { site, files } = await twoRevisions();
		const firstRev = site.state.revisions[0]?.rev;
		const ctx = ctxFor(files, site.fetch);
		await runModifyRollback(ctx, { globals: globalsFor(ctx, { yes: true }) });
		expect(site.state.active).toBe(firstRev);
		expect(ctx.io.json<UploadResult>()).toMatchObject({ applied: true, rev: firstRev });
	});

	it('refuses to change what the site serves without --yes', async () => {
		const { site, files } = await twoRevisions();
		const ctx = ctxFor(files, site.fetch);
		await expect(runModifyRollback(ctx, { globals: globalsFor(ctx) })).rejects.toThrow(/--yes/);
	});

	it('refuses a revision the site does not hold', async () => {
		const { site, files } = await twoRevisions();
		const ctx = ctxFor(files, site.fetch);
		await expect(
			runModifyActivate(ctx, 'f'.repeat(64), { globals: globalsFor(ctx, { yes: true }) })
		).rejects.toThrow(/no such revision/);
	});

	it('drops a stored revision and refuses to drop the active one', async () => {
		const { site, files } = await twoRevisions();
		const stale = site.state.revisions[0]?.rev as string;
		const ctx = ctxFor(files, site.fetch);
		await runModifyDrop(ctx, stale, { globals: globalsFor(ctx, { yes: true }) });
		expect(site.state.revisions.map((r) => r.rev)).not.toContain(stale);

		const active = site.state.active as string;
		const refusing = ctxFor(files, site.fetch);
		await expect(
			runModifyDrop(refusing, active, { globals: globalsFor(refusing, { yes: true }) })
		).rejects.toThrow(/active/);
	});
});

describe('modify require and enable', () => {
	it('checks, installs and optionally enables, in that order', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		await runModifyRequire(ctx, ['drupal/key'], {
			enable: true,
			globals: globalsFor(ctx)
		});
		expect(site.state.calls.map((c) => new URL(c.url).pathname)).toEqual([
			'/installable',
			'/install',
			'/enable'
		]);
		expect(
			ctx.io.json<{ packages: { installed: boolean; enabled: boolean }[] }>()
		).toMatchObject({ packages: [{ installed: true, enabled: true }] });
	});

	it('stops at the refusal when /installable says no, and passes force=1 when told to', async () => {
		const refusing = fakeSite({ installable: 'blocked' });
		const ctx = ctxFor(memoryFiles(tree()), refusing.fetch);
		await expect(
			runModifyRequire(ctx, ['drupal/key'], { globals: globalsFor(ctx) })
		).rejects.toThrow(/did not land/);
		expect(refusing.state.calls.map((c) => new URL(c.url).pathname)).toEqual(['/installable']);

		const forced = fakeSite({ installable: 'blocked' });
		const forcing = ctxFor(memoryFiles(tree()), forced.fetch);
		await runModifyRequire(forcing, ['drupal/key'], {
			force: true,
			globals: globalsFor(forcing)
		});
		const install = forced.state.calls.find((c) => new URL(c.url).pathname === '/install');
		expect(new URL(install?.url as string).searchParams.get('force')).toBe('1');
	});

	it('installs a package whose only conflicts are registry packages, with its dependencies', async () => {
		const site = fakeSite({
			installable: 'blocked',
			conflicts: [{ requires: 'drupal/consumers', reason: 'missing', constraint: '^1.17' }]
		});
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		await runModifyRequire(ctx, ['drupal/simple_oauth'], { globals: globalsFor(ctx) });
		const install = site.state.calls.find((c) => new URL(c.url).pathname === '/install');
		expect(new URL(install?.url as string).searchParams.get('deps')).toBe('1');
		expect(new URL(install?.url as string).searchParams.has('force')).toBe(false);
	});

	it('installs each library at its own version and reports a refusal as a row, not a throw', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		const rows = await requirePackages(
			ctx,
			ownerTarget(globalsFor(ctx)),
			[
				{ name: 'phpmailer/phpmailer', version: 'v6.12.0' },
				{ name: 'google/auth', version: 'v1.53.0' }
			],
			{}
		);
		expect(rows.map((r) => [r.name, r.installed])).toEqual([
			['phpmailer/phpmailer', true],
			['google/auth', true]
		]);
		const versions = site.state.calls
			.filter((c) => new URL(c.url).pathname === '/install')
			.map((c) => new URL(c.url).searchParams.get('version'));
		expect(versions).toEqual(['v6.12.0', 'v1.53.0']);

		const refusing = fakeSite({ installable: 'blocked' });
		const second = ctxFor(memoryFiles(tree()), refusing.fetch);
		const refused = await requirePackages(
			second,
			ownerTarget(globalsFor(second)),
			[{ name: 'x/y', version: '1' }],
			{}
		);
		expect(refused[0]).toMatchObject({ installed: false });
		expect(refused[0]?.error).toContain('blocked');
	});

	it('still refuses a platform or version conflict, which no registry install supplies', () => {
		expect(onlyMissingPackages([{ requires: 'drupal/consumers', reason: 'missing' }])).toBe(
			true
		);
		expect(onlyMissingPackages([{ requires: 'ext-sodium', reason: 'missing' }])).toBe(false);
		expect(onlyMissingPackages([{ requires: 'drupal/core', reason: 'version' }])).toBe(false);
		expect(onlyMissingPackages([])).toBe(false);
		expect(onlyMissingPackages(undefined)).toBe(false);
	});

	it('enables by machine name, which a registry name is not', async () => {
		expect(moduleNameOf('drupal/json_field')).toBe('json_field');
		expect(moduleNameOf('mantle2')).toBe('mantle2');
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		await runModifyEnable(ctx, ['drupal/json_field'], { globals: globalsFor(ctx) });
		expect(new URL(site.state.calls[0]?.url as string).searchParams.get('module')).toBe(
			'json_field'
		);
	});
});

describe('modify release', () => {
	const CLEAN = {
		'git status --porcelain': ok(''),
		'git rev-parse v1.2.0^{commit}': ok('abc1234def\n'),
		'git rev-parse HEAD': ok('abc1234def\n')
	};

	it('uploads from the tag and records the sha as the revision origin', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch, CLEAN);
		await runModifyRelease(ctx, { tag: 'v1.2.0', globals: globalsFor(ctx) });
		const commit = site.state.calls.find((c) => c.url.includes('action=commit'));
		const params = new URL(commit?.url as string).searchParams;
		expect(params.get('label')).toBe('v1.2.0');
		expect(params.get('origin')).toBe('abc1234def');
	});

	it('refuses a dirty tree before it reads the tag', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch, {
			...CLEAN,
			'git status --porcelain': ok(' M mantle2.module\n')
		});
		await expect(
			runModifyRelease(ctx, { tag: 'v1.2.0', globals: globalsFor(ctx) })
		).rejects.toThrow(/uncommitted changes/);
		expect(site.state.calls).toHaveLength(0);
	});

	it('refuses a tag that is not what is checked out, and names the checkout', async () => {
		const ctx = ctxFor(memoryFiles(tree()), fakeSite().fetch, {
			...CLEAN,
			'git rev-parse HEAD': ok('999999999\n')
		});
		await expect(
			runModifyRelease(ctx, { tag: 'v1.2.0', globals: globalsFor(ctx) })
		).rejects.toThrow(/git checkout v1\.2\.0/);
	});

	it('refuses a tag the repository does not have', async () => {
		const ctx = ctxFor(memoryFiles(tree()), fakeSite().fetch, {
			...CLEAN,
			'git rev-parse v1.2.0^{commit}': fail(128, 'unknown revision')
		});
		await expect(
			runModifyRelease(ctx, { tag: 'v1.2.0', globals: globalsFor(ctx) })
		).rejects.toThrow(/no tag/);
	});

	it('refuses a project with no repository around it', async () => {
		const files = tree();
		delete files[`${DIR}/.git/HEAD`];
		const ctx = ctxFor(memoryFiles(files), fakeSite().fetch, CLEAN);
		await expect(
			runModifyRelease(ctx, { tag: 'v1.2.0', globals: globalsFor(ctx) })
		).rejects.toThrow(/not a git checkout/);
	});
});

describe('the parser', () => {
	it('reads the project directory out of drangler.json', async () => {
		const site = fakeSite();
		const files = memoryFiles({
			...tree(),
			[`${DIR}/drangler.json`]: JSON.stringify({
				site: { origin: ORIGIN },
				module: { root: '.', package: 'mantle2' }
			}),
			[GLOBAL]: JSON.stringify({ sites: { [ORIGIN]: { ownerToken: TOKEN } } })
		});
		const ctx = ctxFor(files, site.fetch);
		expect(await run(ctx, ['modify', 'status'])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('mantle2');
	});

	it('exits 3 from `modify diff` so a CI step reads a status', async () => {
		const files = memoryFiles({
			...tree(),
			[`${DIR}/drangler.json`]: JSON.stringify({ site: { origin: ORIGIN } }),
			[GLOBAL]: JSON.stringify({ sites: { [ORIGIN]: { ownerToken: TOKEN } } })
		});
		const ctx = ctxFor(files, fakeSite().fetch);
		expect(await run(ctx, ['modify', 'diff'])).toBe(EXIT.FINDING);
	});
});

/**
 * The text render, which the cases above skip by asking for `--json`.
 *
 * The two are built from the same object, so a render that threw would be invisible to a suite that
 * only reads the JSON.
 */
describe('the text render', () => {
	const plain = (ctx: TestContext) => globalsFor(ctx, { json: false });

	it('prints where init detected the project and where each answer landed', async () => {
		const ctx = ctxFor();
		await runModifyInit(ctx, { globals: plain(ctx) });
		expect(ctx.io.text()).toContain('detected     module-project');
		expect(ctx.io.text()).toContain('mounts to    modules/custom/mantle2');
		expect(ctx.io.text()).toContain('(mode 0600)');
	});

	it('prints live against local, and the history behind it', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		const ctx = ctxFor(files, site.fetch);
		await runModifyStatus(ctx, { globals: plain(ctx) });
		expect(ctx.io.text()).toContain('(clean)');
		expect(ctx.io.text()).toContain('revision(s)');
	});

	it('prints the dependency table and the require line that follows from it', async () => {
		const ctx = ctxFor();
		await runModifyCheck(ctx, { deps: true, globals: plain(ctx) });
		expect(ctx.io.text()).toContain('drupal:json_field'.slice(0, 7));
		expect(ctx.io.text()).toContain('drangler modify require drupal/node drupal/key --enable');
	});

	it('prints the plan, the batches and the changed files an upload landed', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		expect(await upload(ctx)).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('3 files, 3 not on the site, 0 already there');
		expect(ctx.io.text()).toContain('verify     kernel booted');
		expect(ctx.io.stderr.join('\n')).toContain('uploading 3 blob(s)');
	});

	it('says there is no difference when there is none', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const uploading = ctxFor(files, site.fetch);
		await uploaded(uploading);

		const ctx = ctxFor(files, site.fetch);
		await runModifyDiff(ctx, { globals: plain(ctx) });
		expect(ctx.io.text()).toContain('no difference');
	});

	it('says a site holds no revision rather than printing an empty table', async () => {
		const ctx = ctxFor();
		await runModifyRevisions(ctx, { globals: plain(ctx) });
		expect(ctx.io.text()).toContain('no stored revision of mantle2');
	});

	it('prints what a drop freed', async () => {
		const site = fakeSite();
		const files = memoryFiles(tree());
		const first = ctxFor(files, site.fetch);
		await uploaded(first);
		files.writeText(`${DIR}/mantle2.module`, '<?php\n// v2\n');
		const second = ctxFor(files, site.fetch);
		await uploaded(second);

		const ctx = ctxFor(files, site.fetch);
		await runModifyDrop(ctx, site.state.revisions[0]?.rev as string, {
			globals: globalsFor(ctx, { yes: true, json: false })
		});
		expect(ctx.io.text()).toContain('blobs freed  2');
	});
});

describe('resolving the project', () => {
	it('takes --dir relative to the working directory', async () => {
		const files = memoryFiles(tree());
		const ctx = testContext({
			files,
			fetch: fakeSite().fetch,
			env: { HOME },
			cwd: '/work'
		});
		await runModifyCheck(ctx, { dir: 'mantle2', globals: globalsFor(ctx) });
		expect(ctx.io.json<CheckReport>().package).toBe('mantle2');
	});

	it('reports a site that did not answer rather than abandoning init', async () => {
		const ctx = ctxFor(memoryFiles(tree()), (async () => {
			throw new Error('ENOTFOUND');
		}) as unknown as FetchLike);
		await runModifyInit(ctx, { globals: globalsFor(ctx) });
		expect(ctx.io.json<ModifyInitReport>()).toMatchObject({
			reachable: false,
			claimed: null
		});
	});

	it('writes only the global config under --global', async () => {
		const files = memoryFiles(tree());
		const ctx = ctxFor(files);
		await runModifyInit(ctx, { global: true, globals: globalsFor(ctx) });
		expect(files.written.has(`${DIR}/drangler.json`)).toBe(false);
		expect(files.secrets.has(GLOBAL)).toBe(true);
	});

	/**
	 * Reachable only through `--config-file`, which replaces the search.
	 *
	 * Every other route reads the global file during resolution and refuses there first; with the
	 * search replaced nothing has read it, so the write path is the last thing between a broken file
	 * and a clobbered one.
	 */
	it('refuses to overwrite a global config it cannot parse', async () => {
		const ctx = ctxFor(memoryFiles({ ...tree(), [GLOBAL]: 'not json', '/tmp/one.json': '{}' }));
		await expect(
			runModifyInit(ctx, {
				globals: testGlobals({ json: true }, ctx, {
					configFile: '/tmp/one.json',
					site: ORIGIN,
					token: TOKEN
				})
			})
		).rejects.toThrow(/not valid JSON/);
	});

	it('enables nothing under --dry-run', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		await runModifyEnable(ctx, ['mantle2'], { globals: globalsFor(ctx, { dryRun: true }) });
		expect(site.state.calls).toHaveLength(0);
	});

	it('names at least one package for require and enable', async () => {
		const ctx = ctxFor();
		await expect(
			runModifyRequire(ctx, [], { globals: globalsFor(ctx) })
		).rejects.toBeInstanceOf(UsageError);
		await expect(runModifyEnable(ctx, [], { globals: globalsFor(ctx) })).rejects.toBeInstanceOf(
			UsageError
		);
	});

	it('needs a revision to activate, or the rollback command', async () => {
		const ctx = ctxFor();
		await expect(
			runModifyActivate(ctx, undefined, { globals: globalsFor(ctx, { yes: true }) })
		).rejects.toThrow(/modify rollback/);
	});

	// a revision with no files would unmount the package, so it is refused before anything is sent
	it('refuses a selection with no mountable file at all', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		const pkg = packageOf(detectProject(ctx.files, DIR));
		await expect(
			uploadPackage(
				ctx,
				ownerTarget(globalsFor(ctx)),
				pkg,
				{ files: [], skipped: [], refused: [], totalBytes: 0 },
				{
					label: 'empty',
					origin: DIR
				}
			)
		).rejects.toBeInstanceOf(DranglerError);
		expect(site.state.calls).toHaveLength(0);
	});

	it('reports a commit naming a blob the site does not hold', async () => {
		const site = fakeSite();
		const ctx = ctxFor(memoryFiles(tree()), site.fetch);
		// the blobs are dropped on the floor, so the manifest names nothing the site has
		site.state.blobs = { add: () => {}, has: () => false } as unknown as Set<string>;
		expect(await upload(ctx, '--json')).toBe(EXIT.FAILED);
		expect(ctx.io.stderr.join('\n')).toContain('does not hold');
		expect((JSON.parse(ctx.io.stdout[0]!) as UploadResult).notes.join(' ')).toContain(
			'does not hold'
		);
	});
});

describe('modify list', () => {
	const answer =
		(packages: unknown[], remotes: unknown[]): FetchLike =>
		async (url) => {
			const path = new URL(String(url)).pathname;
			return new Response(
				JSON.stringify(path === '/git' ? { ok: true, remotes } : { ok: true, packages }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

	it('names uploaded packages and followed repositories side by side', async () => {
		const ctx = ctxFor(
			memoryFiles(tree()),
			answer(
				[
					{
						package: 'custom_a',
						rev: 'a'.repeat(64),
						files: 4,
						revisions: 2,
						kind: 'upload',
						label: 'v2'
					}
				],
				[
					{
						id: 'generic:earth-app/mantle2@master',
						mount: 'modules/mantle2',
						installed: 'e0b02785bec991ca',
						head: 'e0b02785bec991ca',
						intervalMinutes: 5,
						files: 78,
						lastError: null
					}
				]
			)
		);
		await runModifyList(ctx, { globals: globalsFor(ctx, { json: false }) });
		const text = ctx.io.text();
		expect(text).toContain('uploaded packages');
		expect(text).toContain('custom_a');
		expect(text).toContain('followed repositories');
		expect(text).toContain('generic:earth-app/mantle2@master');
		expect(text).toContain('modules/mantle2');
		expect(text).toContain('e0b0278');
		expect(text).toContain('5 min');
	});

	it('says plainly when nothing is kept current', async () => {
		const ctx = ctxFor(memoryFiles(tree()), answer([], []));
		await runModifyList(ctx, { globals: globalsFor(ctx, { json: false }) });
		expect(ctx.io.text()).toContain(
			'no package has a stored revision and no repository is followed'
		);
	});

	it('prints both lists as one object under --json', async () => {
		const ctx = ctxFor(
			memoryFiles(tree()),
			answer([{ package: 'p', rev: null, files: 0, revisions: 0 }], [{ id: 'r', files: 1 }])
		);
		await runModifyList(ctx, { globals: globalsFor(ctx, { json: true }) });
		const out = ctx.io.json<{ packages: unknown[]; remotes: unknown[] }>();
		expect(out.packages).toHaveLength(1);
		expect(out.remotes).toHaveLength(1);
	});
});
