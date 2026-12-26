import { sha256Hex } from '@drupflare/buildsmith/core';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../src/errors';
import { scriptedRunner } from '../src/host/exec';
import { memoryFiles, type MemoryFiles } from '../src/host/files';
import { run } from '../src/run';
import {
	calls,
	context,
	dashboard,
	json,
	on,
	OP,
	OP2,
	operation,
	ORG,
	orgSite,
	PROJECT,
	site,
	SITE,
	type Route
} from './dashboard-helpers';
import { fail, fakeFetch, ok, testContext, WORKSPACE } from './helpers';

const P = PROJECT;
const OWNER = ['--site', 'https://mysite.example', '--token', 'tok-owner-1'];
const LINK = { [`${P}/drangler.json`]: JSON.stringify({ dashboard: { site: SITE } }) };

const TWO = {
	[`${P}/modules/custom/alpha/alpha.info.yml`]: 'name: alpha\ntype: module\n',
	[`${P}/modules/custom/alpha/alpha.module`]: '<?php\n// a\n',
	[`${P}/themes/custom/beta/beta.info.yml`]: 'name: beta\ntype: theme\n',
	[`${P}/themes/custom/beta/beta.theme`]: '<?php\n// b\n'
};

const WORKER = {
	[`${P}/wrangler.jsonc`]: '{"name":"w","main":"dist/index.js"}',
	[`${P}/dist/index.js`]: 'export default {};'
};

interface Sent {
	path: string;
	action: string | null;
	pkg: string | null;
	params: URLSearchParams;
	body: unknown;
}

/** a site behind its owner routes; `remotes` null is a worker with no git route */
function ownerSite(over: { remotes?: unknown[] | null; refuse?: string } = {}) {
	const sent: Sent[] = [];
	const blobs = new Set<string>();
	const manifests = new Map<string, Record<string, string>>();
	const fetch = fakeFetch(async (input, init) => {
		const url = new URL(input);
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		const action = url.searchParams.get('action');
		const pkg = url.searchParams.get('package');
		sent.push({ path: url.pathname, action, pkg, params: url.searchParams, body });
		if (url.pathname === '/git') {
			return over.remotes === null
				? json({ ok: false }, 404)
				: json({ ok: true, remotes: over.remotes ?? [] });
		}
		if (action === 'manifest') {
			const manifest = manifests.get(pkg!);
			return manifest === undefined
				? json({ ok: false, error: 'no revision' }, 404)
				: json({ ok: true, manifest });
		}
		if (action === 'plan') {
			const declared = (body as { files: { hash: string }[] }).files.map((f) => f.hash);
			return json({
				ok: true,
				have: declared.filter((h) => blobs.has(h)),
				want: declared.filter((h) => !blobs.has(h))
			});
		}
		if (action === 'blobs') {
			for (const blob of (body as { blobs: { hash: string }[] }).blobs) blobs.add(blob.hash);
			return json({ ok: true, stored: 1 });
		}
		if (pkg === over.refuse) {
			return json({ ok: false, rolledBack: true, error: 'the kernel refused to boot' }, 409);
		}
		const files = (body as { files: { path: string; hash: string }[] }).files;
		manifests.set(pkg!, Object.fromEntries(files.map((f) => [f.path, f.hash])));
		return json({ ok: true, applied: true, rev: sha256Hex(pkg!) });
	});
	/** every request as `path action package` */
	const trail = () => sent.map((s) => [s.path, s.action, s.pkg].filter(Boolean).join(' '));
	return { fetch, sent, trail };
}

const local = (files: MemoryFiles, fetch: ReturnType<typeof fakeFetch>) =>
	testContext({ files, fetch, cwd: P, env: { HOME: '/home/me' } });

const writes = (trail: string[]) => trail.filter((t) => / (blobs|commit) /.test(t));

function dash(remotes: unknown[] = []): Route[] {
	return [
		on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))),
		on('GET', `${orgSite()}/remotes`, json({ items: remotes })),
		on('GET', `${orgSite()}/revisions`, json({ items: [] })),
		on('POST', `${orgSite()}/modify`, (s) =>
			json(
				operation('succeeded', [], JSON.stringify(s.body).includes('themes/') ? OP2 : OP),
				202
			)
		),
		on('GET', new RegExp(`/api/v1/orgs/${ORG}/operations/`), (s) =>
			json(operation('succeeded', [], s.path.split('/').pop()))
		)
	];
}

const REMOTE = {
	id: 'r1',
	repo: 'https://git.example/x',
	branch: 'main',
	mountPath: 'modules/x',
	intervalMinutes: 5,
	lastPullStatus: null,
	lastPullAt: null,
	lastPullReason: null
};

describe('push with the owner token', () => {
	it('reads the git source, then plans, sends and commits each package', async () => {
		const owner = ownerSite();
		const ctx = local(memoryFiles(TWO), owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes', '--json'])).toBe(EXIT.OK);
		// a module goes before a theme, which may depend on it
		expect(owner.trail()).toEqual([
			'/git list',
			'/modify plan alpha',
			'/modify blobs alpha',
			'/modify commit alpha',
			'/modify plan beta',
			'/modify blobs beta',
			'/modify commit beta'
		]);
		expect(ctx.io.json<{ packages: { package: string }[] }>().packages).toMatchObject([
			{ package: 'alpha', applied: true },
			{ package: 'beta', applied: true }
		]);
	});

	it('leaves contrib code out unless it is named', async () => {
		const files = memoryFiles({
			...TWO,
			[`${P}/modules/contrib/token/token.info.yml`]: 'name: token\ntype: module\n'
		});
		const owner = ownerSite();
		const ctx = local(files, owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes'])).toBe(EXIT.OK);
		expect(owner.sent.some((s) => s.pkg === 'token')).toBe(false);
	});

	// a module is sent whole, so a file left out of the request is a file the site deletes
	it('sends nothing when a file is too large for the site to hold', async () => {
		const files = memoryFiles({
			...TWO,
			[`${P}/themes/custom/beta/src/Huge.php`]: `<?php\n//${'x'.repeat(2_300_000)}\n`
		});
		const owner = ownerSite();
		const ctx = local(files, owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes', '--force'])).toBe(EXIT.USAGE);
		expect(owner.sent).toHaveLength(0);
		expect(ctx.io.stderr.join('\n')).toContain('Huge.php');
	});

	it('says which files the site does not mount', async () => {
		const files = memoryFiles({ ...TWO, [`${P}/themes/custom/beta/logo.png`]: 'png' });
		const ctx = local(files, ownerSite().fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes'])).toBe(EXIT.OK);
		expect(ctx.io.stderr.join('\n')).toContain('themes/custom/beta/logo.png');
	});

	it('takes a path, keeps the one-package report, and narrows with --only', async () => {
		for (const argv of [['themes/custom/beta'], ['--only', 'beta']]) {
			const owner = ownerSite();
			const ctx = local(memoryFiles(TWO), owner.fetch);
			expect(await run(ctx, ['push', ...argv, ...OWNER, '--yes', '--json'])).toBe(EXIT.OK);
			expect(ctx.io.json()).toMatchObject({ package: 'beta', applied: true });
			expect(owner.sent.filter((s) => s.action === 'commit').map((s) => s.pkg)).toEqual([
				'beta'
			]);
		}
	});

	it('labels the change with --message, and --note is the same', async () => {
		for (const flag of ['--message', '--note']) {
			const owner = ownerSite();
			const ctx = local(memoryFiles(TWO), owner.fetch);
			await run(ctx, ['push', flag, 'Fix the footer', ...OWNER, '--yes']);
			const commit = owner.sent.find((s) => s.action === 'commit');
			expect(commit?.params.get('label')).toBe('Fix the footer');
		}
	});

	it('goes ahead against a worker with no git route', async () => {
		const owner = ownerSite({ remotes: null });
		const ctx = local(memoryFiles(TWO), owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes'])).toBe(EXIT.OK);
		expect(writes(owner.trail())).toHaveLength(4);
	});

	it('stops at a refused commit and says what was not sent', async () => {
		const owner = ownerSite({ refuse: 'alpha' });
		const ctx = local(memoryFiles(TWO), owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--yes'])).toBe(EXIT.FAILED);
		expect(owner.sent.some((s) => s.pkg === 'beta')).toBe(false);
		expect(ctx.io.stderr.join('\n')).toContain('1 package(s) were not sent');
	});

	it('sends no package when a later one has a finding', async () => {
		const owner = ownerSite();
		// alpha goes first and parses; beta, which goes second, does not
		const ctx = testContext({
			files: memoryFiles(TWO),
			fetch: owner.fetch,
			cwd: P,
			runner: scriptedRunner({
				'php --version': ok('PHP 8.5.0'),
				[`php -l ${P}/modules/custom/alpha/alpha.module`]: ok(''),
				[`php -l ${P}/themes/custom/beta/beta.theme`]: fail(255, 'PHP Parse error')
			})
		});
		expect(await run(ctx, ['push', ...OWNER, '--php', 'php', '--yes'])).toBe(EXIT.FINDING);
		expect(owner.trail()).toEqual(['/git list']);
		expect(ctx.io.text()).toContain('Parse error');
	});

	it('writes nothing under --dry-run, and lists what differs from the stored revision', async () => {
		const owner = ownerSite();
		const files = memoryFiles(TWO);
		const first = local(files, owner.fetch);
		await run(first, ['push', '--only', 'alpha', ...OWNER, '--yes']);
		files.writeText(`${P}/modules/custom/alpha/alpha.module`, '<?php\n// edited\n');
		const before = owner.sent.length;

		const ctx = local(files, owner.fetch);
		expect(await run(ctx, ['push', ...OWNER, '--dry-run', '--json'])).toBe(EXIT.OK);
		expect(owner.trail().slice(before)).toEqual([
			'/git list',
			'/modify plan alpha',
			'/modify manifest alpha',
			'/modify plan beta',
			'/modify manifest beta'
		]);
		const { packages } = ctx.io.json<{
			packages: { changes: unknown[]; notes: string[] }[];
		}>();
		expect(packages[1]?.notes.join(' ')).toContain('no stored revision');
		expect(packages[0]?.changes).toEqual([
			{ path: 'modules/custom/alpha/alpha.module', kind: 'modified' }
		]);
	});
});

describe('push through the dashboard', () => {
	it('is what a linked folder does, even with a site and token given', async () => {
		const d = dashboard(...dash());
		const ctx = context(d.fetch, { ...TWO, ...LINK });
		expect(await run(ctx, ['push', ...OWNER, '--yes'])).toBe(EXIT.OK);
		expect(d.seen.every((s) => s.path.startsWith('/api/v1/'))).toBe(true);
		expect(d.seen.filter((s) => s.method === 'POST')).toHaveLength(2);
	});

	it('is what --to does from an unlinked folder', async () => {
		const d = dashboard(...dash());
		const ctx = context(d.fetch, TWO);
		expect(await run(ctx, ['push', '--to', SITE, '--yes'])).toBe(EXIT.OK);
		expect(d.seen.filter((s) => s.method === 'POST')).toHaveLength(2);
	});

	it('sends no package when a later one cannot be sent', async () => {
		const files = memoryFiles({ ...TWO, ...LINK });
		files.writeBytes(`${P}/themes/custom/beta/bad.theme`, new Uint8Array([0xff, 0xfe]));
		const d = dashboard(...dash());
		const ctx = context(d.fetch);
		ctx.files = files;
		expect(await run(ctx, ['push', '--yes'])).toBe(EXIT.USAGE);
		expect(d.seen).toHaveLength(0);
	});
});

describe('a site that takes its code from git', () => {
	const refused = [['push'], ['modify', 'upload'], ['sites', 'push']];

	it.each(refused)('refuses %s %s with the owner token, after one read', async (...argv) => {
		const owner = ownerSite({ remotes: [REMOTE] });
		const ctx = local(memoryFiles(TWO), owner.fetch);
		const flags = [...OWNER, '--yes', '--json'];
		expect(await run(ctx, [...argv.filter(Boolean), ...flags] as string[])).toBe(EXIT.FINDING);
		expect(ctx.io.json()).toMatchObject({ error: { code: 'push-refused' } });
		expect(ctx.io.stderr.join('\n')).toContain('https://git.example/x@main');
		expect(owner.trail()).toEqual(['/git list']);
	});

	it('refuses a release', async () => {
		const owner = ownerSite({ remotes: [REMOTE] });
		const ctx = testContext({
			files: memoryFiles({
				[`${P}/.git/HEAD`]: 'ref',
				[`${P}/alpha.info.yml`]: 'name: alpha\ntype: module\n'
			}),
			fetch: owner.fetch,
			cwd: P,
			runner: scriptedRunner({
				'git status --porcelain': ok(''),
				'git rev-parse v1^{commit}': ok('abc\n'),
				'git rev-parse HEAD': ok('abc\n')
			})
		});
		expect(await run(ctx, ['modify', 'release', '--tag', 'v1', ...OWNER, '--yes'])).toBe(
			EXIT.FINDING
		);
		expect(owner.trail()).toEqual(['/git list']);
	});

	it('refuses a push through the dashboard before any write', async () => {
		const d = dashboard(...dash([REMOTE]));
		const ctx = context(d.fetch, { ...TWO, ...LINK });
		expect(await run(ctx, ['push', '--yes'])).toBe(EXIT.FINDING);
		expect(d.seen.every((s) => s.method === 'GET')).toBe(true);
	});

	it('refuses a Worker deploy before the bundle is uploaded', async () => {
		const d = dashboard(
			on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'edge', { kind: 'custom' }))),
			on('GET', `${orgSite()}/remotes`, json({ items: [REMOTE] }))
		);
		const ctx = context(d.fetch, { ...WORKER, ...LINK });
		expect(await run(ctx, ['deploy', '--yes'])).toBe(EXIT.FINDING);
		expect(d.seen.every((s) => s.method === 'GET')).toBe(true);
	});
});

describe('the aliases of push', () => {
	it('modify upload makes the same requests with the owner token', async () => {
		const requests = async (...argv: string[]) => {
			const owner = ownerSite();
			const ctx = local(memoryFiles(TWO), owner.fetch);
			expect(await run(ctx, [...argv, ...OWNER, '--yes'])).toBe(EXIT.OK);
			return owner.sent.map((s) => [s.path, s.params.toString(), s.body]);
		};
		const pushed = await requests('push');
		expect(await requests('modify', 'upload')).toEqual(pushed);
		expect(await requests('sites', 'push')).toEqual(pushed);
	});

	it('sites push and modify upload make the same requests through the dashboard', async () => {
		const requests = async (...argv: string[]) => {
			const d = dashboard(...dash());
			const ctx = context(d.fetch, { ...TWO, ...LINK });
			expect(await run(ctx, [...argv, '--yes'])).toBe(EXIT.OK);
			return { calls: calls(d.seen), bodies: d.seen.map((s) => s.body) };
		};
		const pushed = await requests('push');
		expect(await requests('sites', 'push')).toEqual(pushed);
		expect(await requests('modify', 'upload')).toEqual(pushed);
	});
});

describe('a Worker project', () => {
	it('is refused by push, with the deploy command named', async () => {
		for (const [files, flags] of [
			[WORKER, OWNER],
			[{ ...WORKER, ...LINK }, []]
		] as const) {
			const d = dashboard();
			const ctx = context(d.fetch, files);
			expect(await run(ctx, ['push', ...flags, '--yes'])).toBe(EXIT.USAGE);
			expect(ctx.io.stderr.join('\n')).toContain('drangler deploy --to <site>');
			expect(d.seen).toHaveLength(0);
		}
	});

	it('is sent by deploy from a linked folder only after consent', async () => {
		const d = dashboard();
		const ctx = context(d.fetch, { ...WORKER, ...LINK });
		expect(await run(ctx, ['deploy'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain('replace the code the site runs');
		expect(d.seen).toHaveLength(0);
	});

	it('refuses --to on a folder that is not a Worker project', async () => {
		const d = dashboard();
		const ctx = context(d.fetch, TWO);
		expect(await run(ctx, ['deploy', '--to', SITE, '--yes'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain('is not a Worker project');
		expect(d.seen).toHaveLength(0);
	});

	it('leaves the drupflare worker checkout going to your own account from a linked folder', async () => {
		const d = dashboard();
		const ctx = context(d.fetch, {
			...LINK,
			[`${P}/package.json`]: JSON.stringify({ name: '@drupflare/worker' }),
			[`${P}/wrangler.jsonc`]: '{}'
		});
		expect(P).not.toBe(WORKSPACE);
		expect(await run(ctx, ['deploy', '--dry-run', '--json'])).toBe(EXIT.OK);
		expect(ctx.io.json()).toEqual({ dryRun: true, would: 'deploy to your Cloudflare account' });
		expect(d.seen).toHaveLength(0);
	});
});
