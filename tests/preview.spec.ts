import {
	previewCommands,
	refuseRemote,
	sourceId,
	type Transport
} from '@drupflare/buildsmith/migrate';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	bootDuplicate,
	ownDuplicate,
	PREVIEW_MIN_WORKER,
	previewEnv,
	previewName,
	previewPlan,
	publishRootFiles,
	refuseOldWorker,
	runPreviewCommand,
	verify,
	WRANGLER_DEV_FIXED
} from '../src/commands/preview';
import { DranglerError, EXIT, FindingError, fromBuildsmith, UsageError } from '../src/errors';
import { nodeRunner, type CommandResult, type CommandRunner } from '../src/host/exec';
import { memoryFiles, nodeFiles } from '../src/host/files';
import { run } from '../src/run';
import { fakeFetch, ok, phpSerialize, testContext, testGlobals } from './helpers';

// the dev server runs until it is stopped: by Ctrl-C (release) or by the run aborting its signal
const dev = vi.hoisted(() => ({
	stopped: false,
	aborted: false,
	release: (): void => {}
}));
vi.mock('../src/commands/workspace', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/commands/workspace')>()),
	runDevCommand: (_ctx: unknown, _extra: unknown, opts: { signal?: AbortSignal }) =>
		new Promise<void>((resolve) => {
			dev.stopped = false;
			dev.aborted = false;
			const stop = () => {
				dev.stopped = true;
				resolve();
			};
			dev.release = stop;
			opts.signal?.addEventListener('abort', () => {
				dev.aborted = true;
				stop();
			});
		})
}));

const ROOT = '/var/www/html';
const SITE_UUID = '3f0a8f0e-7a52-4c41-9d0f-1c2b3a4d5e6f';
const SITE_CONFIG_ROW = `a:2:{s:4:"uuid";s:36:"${SITE_UUID}";s:4:"name";s:4:"Test";}`;

/** an excerpt of the .htaccess drupal/core scaffolds, enough to exercise every stock shape */
const STOCK_HTACCESS = [
	'<FilesMatch "\\.(engine|inc|install|make|module|profile|po|sh|.*sql|theme|twig|tpl(\\.php)?|xtmpl|yml)(~|\\.sw[op]|\\.bak|\\.orig|\\.save)?$|^(\\.(?!well-known).*|Entries.*|Repository|Root|Tag|Template|composer\\.(json|lock)|web\\.config|yarn\\.lock|package\\.json)$|^#.*#$|\\.php(~|\\.sw[op]|\\.bak|\\.orig|\\.save)$">',
	'  <IfModule mod_authz_core.c>',
	'    Require all denied',
	'  </IfModule>',
	'</FilesMatch>',
	'Options -Indexes',
	'<IfModule mod_rewrite.c>',
	'  RewriteEngine on',
	'  RewriteRule ^ - [E=protossl]',
	'  RewriteCond %{HTTPS} on',
	'  RewriteRule ^ - [E=protossl:s]',
	'  RewriteRule "/\\.|^\\.(?!well-known/)" - [F]',
	'  # RewriteRule ^ http%{ENV:protossl}://www.%{HTTP_HOST}%{REQUEST_URI} [L,R=301]',
	'  RewriteCond %{REQUEST_FILENAME} !-f',
	'  RewriteCond %{REQUEST_FILENAME} !-d',
	'  RewriteCond %{REQUEST_URI} !=/favicon.ico',
	'  RewriteRule ^ index.php [L]',
	'</IfModule>',
	'<IfModule mod_headers.c>',
	'  Header always set X-Content-Type-Options nosniff',
	'</IfModule>'
].join('\n');

/** wrangler's bundled dotenv 16.3.1 value handling, which is what reads .dev.vars */
function wranglerDotenv(src: string): Record<string, string> {
	const LINE =
		/(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;
	const obj: Record<string, string> = {};
	for (const m of src.matchAll(LINE)) {
		let value = (m[2] ?? '').trim();
		const quote = value[0];
		value = value.replace(/^(['"`])([\s\S]*)\1$/gm, '$2');
		if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
		obj[m[1]!] = value;
	}
	return obj;
}

/** a transport that records every command and answers from a table */
function recording(
	answers: Record<string, CommandResult> = {},
	downloads: Record<string, Uint8Array> = {}
) {
	const calls: string[] = [];
	const transport: Transport = {
		label: 'fake',
		async exec(command) {
			calls.push(command);
			// every real site holds this row, and a source without it is refused
			if (answers[command] === undefined && command.includes("name = 'system.site'")) {
				return ok(SITE_CONFIG_ROW);
			}
			return answers[command] ?? { code: 127, stdout: '', stderr: 'not scripted' };
		},
		async download(command, out) {
			calls.push(command);
			const bytes = downloads[command];
			// an unscripted code tree is a site that does not have one, which is how tar reports it
			if (bytes === undefined && command.startsWith('tar -cf - -C ')) {
				return {
					code: 2,
					stderr: 'tar: x: Cannot stat: No such file or directory',
					bytes: 0
				};
			}
			if (bytes === undefined) return { code: 127, stderr: 'not scripted', bytes: 0 };
			mkdirSync(join(out, '..'), { recursive: true });
			writeFileSync(out, bytes);
			return { code: 0, stderr: '', bytes: bytes.length };
		}
	};
	return { transport, calls };
}

const scratch: string[] = [];
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), 'drangler-preview-'));
	scratch.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('previewName', () => {
	it('always carries the preview prefix, so a deploy cannot name a real worker', () => {
		expect(previewName('Old.Example.com')).toBe('drupflare-preview-old-example-com');
		const long = previewName(`${'a'.repeat(80)}.example`);
		expect(long.startsWith('drupflare-preview-')).toBe(true);
		expect(long.length).toBeLessThanOrEqual(63);
		expect(long.endsWith('-')).toBe(false);
	});

	it('keeps the host-only names a release already deployed', () => {
		expect(previewName('earth-app')).toBe('drupflare-preview-earth-app');
		expect(previewName('deploy@old.example:2222')).toBe(
			'drupflare-preview-deploy-old-example-2222'
		);
		expect(previewName('a_b.Example')).toBe('drupflare-preview-a-b-example');
		expect(previewName(`${'a'.repeat(80)}.example`)).toBe(
			`drupflare-preview-${'a'.repeat(45)}`
		);
		expect(previewName(`${'x'.repeat(60)}--${'y'.repeat(10)}`)).toBe(
			`drupflare-preview-${'x'.repeat(45)}`
		);
	});

	it('gives two docroots behind one alias different names', () => {
		const host = 'deploy@old.example';
		const first = previewName(host, sourceId(host, '/var/www/a', '/var/www/a/web', 'default'));
		const second = previewName(host, sourceId(host, '/var/www/b', '/var/www/b/web', 'default'));
		expect(first).not.toBe(second);
	});

	it('keeps two sites behind one host apart, and cuts the host before the id', () => {
		expect(previewName('earth-app', 'a1b2c3d4')).toBe('drupflare-preview-earth-app-a1b2c3d4');
		expect(previewName('earth-app', 'a1b2c3d4')).not.toBe(previewName('earth-app', 'e5f6a7b8'));
		const long = previewName(`${'a'.repeat(80)}.example`, 'a1b2c3d4');
		expect(long.length).toBeLessThanOrEqual(63);
		expect(long.endsWith('-a1b2c3d4')).toBe(true);
	});
});

describe('interaction', () => {
	const base = { host: 'deploy@old.example', root: ROOT };

	it('dry run prints every step and sends nothing', async () => {
		const { transport, calls } = recording();
		const ctx = testContext();
		await runPreviewCommand(ctx, {
			...base,
			transport,
			globals: testGlobals({ dryRun: true }, ctx)
		});
		expect(calls).toEqual([]);
		expect(ctx.io.text()).toContain('nothing was executed');
		expect(ctx.io.text()).toContain('tar -cf - -C /var/www/html/sites/default files');
	});

	it('dry run prints the name and folder a real run uses, with the source id as a placeholder', async () => {
		const ctx = testContext();
		await runPreviewCommand(ctx, {
			...base,
			deploy: true,
			transport: recording().transport,
			globals: testGlobals({ dryRun: true, json: true }, ctx)
		});
		const report = ctx.io.json<{ out: string; local: string[] }>();
		expect(report.local.at(-1)).toBe(
			'bunx wrangler deploy --name drupflare-preview-old-example-<source-id>'
		);
		expect(report.out.endsWith('/.drangler/preview/old.example-<source-id>')).toBe(true);
		expect(report.local.join('\n')).toContain('old.example-<source-id>/files.tar');
	});

	it('dry run keeps a stated --out as it is', async () => {
		const ctx = testContext();
		await runPreviewCommand(ctx, {
			...base,
			out: '/tmp/mine',
			transport: recording().transport,
			globals: testGlobals({ dryRun: true, json: true }, ctx)
		});
		expect(ctx.io.json<{ out: string }>().out).toBe('/tmp/mine');
	});

	it('dry run names every fixed command the real run can send', async () => {
		const ctx = testContext();
		await runPreviewCommand(ctx, {
			...base,
			transport: recording().transport,
			globals: testGlobals({ dryRun: true, json: true }, ctx)
		});
		const listed = ctx.io.json<{ remote: string[] }>().remote.join('\n');
		// the private-files and root-file streams name paths only a live run discovers
		const fixed = previewCommands(ROOT).filter(
			(c) =>
				!c.startsWith('tar -cf - -C /var/www -- private') &&
				!c.startsWith('tar -cf - -C /var -- private-files') &&
				!c.includes('google0123abcd.html') &&
				c !== `cd ${ROOT} && drush sql:dump`
		);
		for (const command of fixed) expect(listed).toContain(command);
	});

	it('refuses with no terminal, per step and with --full, before any command', async () => {
		for (const full of [false, true]) {
			const { transport, calls } = recording();
			const ctx = testContext();
			await expect(
				runPreviewCommand(ctx, { ...base, full, transport, globals: testGlobals({}, ctx) })
			).rejects.toThrow(/no terminal/);
			expect(calls).toEqual([]);
		}
	});

	it('ignores --yes; it still asks', async () => {
		const { transport, calls } = recording();
		const ctx = testContext();
		await expect(
			runPreviewCommand(ctx, { ...base, transport, globals: testGlobals({ yes: true }, ctx) })
		).rejects.toThrow(/no terminal/);
		expect(calls).toEqual([]);
	});

	it('--full runs nothing unless the host name is typed back exactly', async () => {
		const { transport, calls } = recording();
		const ctx = testContext({ ask: async () => 'old.exampel' });
		await expect(
			runPreviewCommand(ctx, {
				...base,
				full: true,
				transport,
				globals: testGlobals({}, ctx)
			})
		).rejects.toThrow(/nothing ran/);
		expect(calls).toEqual([]);
	});

	it('--confirm names the host in place of typing it, and a wrong name runs nothing', async () => {
		const wrong = recording();
		const ctx = testContext();
		await expect(
			runPreviewCommand(ctx, {
				...base,
				confirm: 'old.exampel',
				transport: wrong.transport,
				globals: testGlobals({}, ctx)
			})
		).rejects.toThrow(/does not name old\.example; nothing ran/);
		expect(wrong.calls).toEqual([]);

		const right = recording();
		const second = testContext();
		await expect(
			runPreviewCommand(second, {
				...base,
				confirm: 'old.example',
				transport: right.transport,
				globals: testGlobals({}, second)
			})
		).rejects.not.toThrow(/no terminal|nothing ran/);
		expect(right.calls.length).toBeGreaterThan(0);
	});

	it('stops at the first step answered no and reports what did not run', async () => {
		const { transport, calls } = recording();
		const ctx = testContext({ ask: async () => 'n' });
		await runPreviewCommand(ctx, { ...base, transport, globals: testGlobals({}, ctx) });
		expect(calls).toEqual([]);
		expect(ctx.io.text()).toContain('stopped before discover');
	});
});

describe('previewPlan', () => {
	const base = { host: 'h', globals: undefined as never };
	const subscriptions = (id: string) =>
		fakeFetch(
			() => new Response(JSON.stringify({ success: true, result: [{ rate_plan: { id } }] }))
		);
	const account = { CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acct' };

	it('takes a stated plan as given', async () => {
		expect(await previewPlan(testContext(), { ...base, plan: 'free', deploy: true })).toEqual({
			plan: 'free',
			source: 'stated'
		});
	});

	it('assumes paid for a local run, which has no bill, and says it assumed it', async () => {
		expect(await previewPlan(testContext(), base)).toEqual({ plan: 'paid', source: 'assumed' });
	});

	it('reads the account subscription for a deploy', async () => {
		for (const [id, plan] of [
			['workers_paid', 'paid'],
			['workers_free', 'free']
		] as const) {
			const ctx = testContext({ env: account, fetch: subscriptions(id) });
			expect(await previewPlan(ctx, { ...base, deploy: true })).toEqual({
				plan,
				source: 'detected'
			});
		}
	});

	it('falls back to free, marked assumed, when the subscription names no Workers product', async () => {
		const ctx = testContext({ env: account, fetch: subscriptions('something_else') });
		expect(await previewPlan(ctx, { ...base, deploy: true })).toEqual({
			plan: 'free',
			source: 'assumed'
		});
	});
});

describe('root files', () => {
	it('copies root files into the assets and un-ignores each, since the list denies by default', () => {
		const files = memoryFiles({
			'/o/root/google0123abcd.html': 'google-site-verification',
			'/o/root/.well-known/security.txt': 'Contact: x',
			'/ws/assets/.assetsignore': '/*\n\n!/robots.txt\n'
		});
		const ctx = testContext({ files });
		publishRootFiles(ctx, '/o/root', '/ws', ['google0123abcd.html'], true);
		expect(files.readText('/ws/assets/google0123abcd.html')).toBe('google-site-verification');
		expect(files.readText('/ws/assets/.well-known/security.txt')).toBe('Contact: x');
		const ignore = files.readText('/ws/assets/.assetsignore').split('\n');
		expect(ignore).toEqual(
			expect.arrayContaining([
				'/*',
				'!/robots.txt',
				'!/google0123abcd.html',
				'!/.well-known/'
			])
		);
	});
});

describe('ownDuplicate', () => {
	const updbServer = (phases: string[]) => {
		let at = 0;
		return fakeFetch((url, init) => {
			if (url.includes('/firstrun')) return Response.json({ ok: true, ownerToken: 'tok' });
			if (url.includes('/updb')) {
				if (init?.method === 'POST') at = Math.min(at + 1, phases.length - 1);
				return Response.json({ run: { phase: phases[at], cursorSeq: at, maxSeq: 2 } });
			}
			return new Response('', { status: 404 });
		});
	};

	it('claims the migrated way, keeps the token owner-only, and runs updates to the end', async () => {
		const fetch = updbServer(['running', 'running', 'complete']);
		const files = memoryFiles();
		const ctx = testContext({ fetch, files });
		const summary = await ownDuplicate(ctx, 'http://localhost:8787', '/o', {
			globals: testGlobals({}, ctx)
		});
		expect(summary).toContain('updates complete after 2 beat(s)');
		expect(files.secrets.has('/o/owner-token')).toBe(true);
		expect(fetch.urls.filter((u) => u.includes('/updb')).length).toBe(3);
	});

	it('fails the run on a halted chain', async () => {
		const ctx = testContext({ fetch: updbServer(['running', 'halted']) });
		await expect(
			ownDuplicate(ctx, 'http://localhost:8787', '/o', { globals: testGlobals({}, ctx) })
		).rejects.toThrow(FindingError);
	});

	it('reuses a token already on disk instead of claiming a claimed site again', async () => {
		const fetch = updbServer(['complete']);
		const files = memoryFiles({ '/o/owner-token': 'saved\n' });
		const ctx = testContext({ fetch, files });
		await ownDuplicate(ctx, 'http://localhost:8787', '/o', { globals: testGlobals({}, ctx) });
		expect(fetch.urls.some((u) => u.includes('/firstrun'))).toBe(false);
	});

	it('names the recovery when the site is claimed and no token is on disk', async () => {
		const ctx = testContext({
			fetch: fakeFetch(() =>
				Response.json({ ok: false, error: 'already configured' }, { status: 409 })
			)
		});
		const err = await ownDuplicate(ctx, 'https://x.workers.dev', '/o', {
			globals: testGlobals({}, ctx)
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DranglerError);
		expect((err as DranglerError).message).toContain('already claimed');
		expect((err as DranglerError).next).toContain(
			'drangler recover-token https://x.workers.dev --access-guard /o/access-guard.json --write /o/owner-token'
		);
	});

	// the site keeps a hash after a claim, so an ok with no token is a site that cannot show it
	it('names the recovery when the claim answers ok and returns no token', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => Response.json({ ok: true })) });
		const err = await ownDuplicate(ctx, 'https://x.workers.dev', '/o', {
			globals: testGlobals({}, ctx)
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DranglerError);
		expect((err as DranglerError).message).toContain('returned no owner token');
		expect((err as DranglerError).next).toContain(
			'drangler recover-token https://x.workers.dev --access-guard /o/access-guard.json --write /o/owner-token'
		);
	});

	it('says the token may be lost when the claim itself times out', async () => {
		const ctx = testContext({
			fetch: fakeFetch(() => {
				throw new Error('The operation timed out.');
			})
		});
		const err = await ownDuplicate(ctx, 'https://x.workers.dev', '/o', {
			globals: testGlobals({}, ctx)
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DranglerError);
		expect((err as DranglerError).message).toContain(
			'may have been claimed with its token lost'
		);
		expect((err as DranglerError).next).toContain('recover-token');
	});

	it('says the updates were not run when the worker has no migrated claim', async () => {
		const ctx = testContext({
			fetch: fakeFetch(() =>
				Response.json({ ok: false, error: 'adminPass required' }, { status: 400 })
			)
		});
		const err = await ownDuplicate(ctx, 'http://localhost:8787', '/o', {
			globals: testGlobals({}, ctx)
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DranglerError);
		expect((err as DranglerError).exitCode).not.toBe(0);
		expect((err as DranglerError).message).toContain('not claimed');
	});
});

describe('verify', () => {
	const survey = { nodes: 2, fileRows: 1 } as Parameters<typeof verify>[2];
	const db = {
		tables: 3,
		nodes: 2,
		fileRows: 1,
		filesStored: 1,
		fileBytes: 1,
		codeFiles: 0,
		redisKeys: 0
	};

	it('passes when the counts agree and the pages and a file answer', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => new Response('', { status: 200 })) });
		const got = await verify(ctx, 'http://localhost:8787', survey, db, ['a.png']);
		expect(got.failed).toBeNull();
		expect(got.summary).toBe('5 of 5 checks passed');
	});

	it('with a source, a page the source also fails is a match, and a new failure is not', async () => {
		const fetch = fakeFetch((url) => {
			const source = url.startsWith('http://old.example');
			if (url.endsWith('/node/1')) return new Response('', { status: 500 });
			if (url.endsWith('/user/login'))
				return new Response('', { status: source ? 200 : 500 });
			return new Response('', { status: 200 });
		});
		const ctx = testContext({ fetch });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			survey,
			db,
			['a.png'],
			'http://old.example'
		);
		expect(got.failed?.message).toContain('/user/login');
		expect(got.failed?.message).not.toContain('/node/1');
		expect(fetch.urls).toContain('http://old.example/node/1');
	});

	it('does not compare a path the source answers from Cloudflare Access, and says so', async () => {
		const gate = 'https://team.cloudflareaccess.com/cdn-cgi/access/login/old.example?kid=1';
		const fetch = fakeFetch((url) => {
			const source = url.startsWith('http://old.example');
			if (source && url.endsWith('/user/login')) {
				return new Response('', { status: 302, headers: { location: gate } });
			}
			if (source && url.endsWith('/node/1')) {
				return new Response('', {
					status: 401,
					headers: { 'www-authenticate': 'Cloudflare-Access resource_metadata="x"' }
				});
			}
			return new Response('', { status: 200 });
		});
		const ctx = testContext({ fetch });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			survey,
			db,
			['a.png'],
			'http://old.example'
		);
		expect(got.failed).toBeNull();
		expect(got.summary).toContain('4 of 4 checks passed');
		expect(got.summary).toContain('2 not compared (/user/login, /node/1 sit behind');
		expect(ctx.io.stderr.join('\n')).toContain(
			'/user/login  not compared: the source is behind Cloudflare Access on this path'
		);
	});

	it('still fails a path whose redirect leaves for somewhere other than Access', async () => {
		const fetch = fakeFetch((url) => {
			const source = url.startsWith('http://old.example');
			if (source && url.endsWith('/user/login')) {
				return new Response('', {
					status: 302,
					headers: { location: 'https://sso.example.edu/login' }
				});
			}
			return new Response('', { status: 200 });
		});
		const ctx = testContext({ fetch });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			survey,
			db,
			['a.png'],
			'http://old.example'
		);
		expect(got.failed?.message).toContain('/user/login');
	});

	// a 503 is a site warming or refusing writes, so two matching 503s say nothing about the page
	it('fails when the source and the duplicate both answer 503', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => new Response('', { status: 503 })) });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			survey,
			db,
			[],
			'http://old.example'
		);
		expect(got.failed).toBeInstanceOf(FindingError);
		expect(got.failed?.message).toContain('/user/login');
	});

	// every page is behind Access on the source and nothing else can be compared: no check ran
	it('fails when every page sits behind Access and the survey has no counts', async () => {
		const gate = () =>
			new Response('', {
				status: 401,
				headers: { 'www-authenticate': 'Cloudflare-Access resource_metadata="x"' }
			});
		const fetch = fakeFetch((url) =>
			url.startsWith('http://old.example') ? gate() : new Response('', { status: 200 })
		);
		const ctx = testContext({ fetch });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			{ nodes: null, fileRows: null } as Parameters<typeof verify>[2],
			db,
			[],
			'http://old.example'
		);
		expect(got.summary).toContain('0 of 0 checks passed');
		expect(got.failed).toBeInstanceOf(FindingError);
		expect(got.failed?.message).toContain('Cloudflare Access');
		expect(got.failed?.message).toContain('--source-url');
	});

	// no source and no counts: the duplicate's own 200s are the only thing the check compares
	it('fails when there is no source and the survey has no counts, and names --source-url', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => new Response('', { status: 200 })) });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			{ nodes: null, fileRows: null } as Parameters<typeof verify>[2],
			db,
			[]
		);
		expect(got.failed).toBeInstanceOf(FindingError);
		expect(got.failed?.message).toContain('--source-url');
	});

	it('still passes when one page is checked and the rest sit behind Access', async () => {
		const fetch = fakeFetch((url) => {
			if (!url.startsWith('http://old.example')) return new Response('', { status: 200 });
			if (url.endsWith('/')) return new Response('', { status: 200 });
			return new Response('', {
				status: 401,
				headers: { 'www-authenticate': 'Cloudflare-Access resource_metadata="x"' }
			});
		});
		const ctx = testContext({ fetch });
		const got = await verify(
			ctx,
			'http://localhost:8787',
			{ nodes: null, fileRows: null } as Parameters<typeof verify>[2],
			db,
			[],
			'http://old.example'
		);
		expect(got.failed).toBeNull();
		expect(got.summary).toContain('1 of 1 checks passed');
	});

	it('reports every mismatch before failing', async () => {
		const fetch = fakeFetch(
			(url) => new Response('', { status: url.endsWith('/a.png') ? 404 : 200 })
		);
		const ctx = testContext({ fetch });
		const got = await verify(ctx, 'http://localhost:8787', survey, { ...db, nodes: 1 }, [
			'a.png'
		]);
		expect(got.failed).toBeInstanceOf(FindingError);
		expect(got.failed?.message).toContain('nodes');
		expect(got.failed?.message).toContain('/sites/default/files/a.png');
		expect(ctx.io.stderr.join('\n')).toContain('MISMATCH');
	});
});

describe('the flow through install', () => {
	const failUnpack =
		(archive: string) =>
		(runner: CommandRunner): CommandRunner => ({
			...runner,
			run: (file, args, opts) =>
				file === 'tar' && args[0] === '-xf' && args[1]?.endsWith(`/${archive}`)
					? Promise.resolve({ code: 2, stdout: '', stderr: 'tar: unexpected EOF' })
					: runner.run(file, args, opts)
		});

	const startFlow = (
		wrap: (runner: CommandRunner) => CommandRunner = (r) => r,
		options: { bringUp?: boolean; fetch?: ReturnType<typeof fakeFetch> } = {}
	) => {
		const out = tmp();
		const workspace = join(out, 'worker');
		mkdirSync(workspace, { recursive: true });
		writeFileSync(
			join(workspace, 'package.json'),
			JSON.stringify({ name: '@drupflare/worker', version: PREVIEW_MIN_WORKER })
		);

		// a real tar of a real files tree, so the stream is bytes and not a fixture string
		const src = tmp();
		mkdirSync(join(src, 'files', 'inline'), { recursive: true });
		mkdirSync(join(src, 'files', 'styles'), { recursive: true });
		writeFileSync(
			join(src, 'files', 'inline', 'logo.png'),
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1])
		);
		writeFileSync(join(src, 'files', 'styles', 'derived.png'), 'regenerated');
		execFileSync('tar', ['-cf', join(src, 'files.tar'), '-C', src, 'files']);
		// a custom module with a binary asset and a test tree, neither of which the mount carries
		const mod = join(src, 'modules', 'custom', 'agency');
		mkdirSync(join(mod, 'tests'), { recursive: true });
		mkdirSync(join(mod, 'images'), { recursive: true });
		writeFileSync(
			join(mod, 'agency.info.yml'),
			'name: Agency\ntype: module\ncore_version_requirement: ^11\n'
		);
		writeFileSync(join(mod, 'agency.module'), '<?php\nfunction agency_help() {}\n');
		writeFileSync(join(mod, 'tests', 'AgencyTest.php'), '<?php\n');
		writeFileSync(
			join(mod, 'images', 'logo.png'),
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])
		);
		execFileSync('tar', ['-cf', join(src, 'modules.tar'), '-C', src, 'modules']);
		mkdirSync(join(src, 'private'), { recursive: true });
		writeFileSync(join(src, 'private', 'invoice.pdf'), '%PDF-1.4 private');
		execFileSync('tar', ['-cf', join(src, 'private.tar'), '-C', src, 'private']);
		writeFileSync(join(src, 'robots.txt'), 'User-agent: *\n');
		mkdirSync(join(src, '.well-known'), { recursive: true });
		writeFileSync(join(src, '.well-known', 'security.txt'), 'Contact: x');
		execFileSync('tar', ['-cf', join(src, 'root.tar'), '-C', src, 'robots.txt']);
		execFileSync('tar', ['-cf', join(src, 'well-known.tar'), '-C', src, '.well-known']);

		const dump = [
			'CREATE TABLE `node` (`nid` int(10) unsigned NOT NULL, PRIMARY KEY (`nid`));',
			'INSERT INTO `node` VALUES (1),(2);',
			'CREATE TABLE `file_managed` (`fid` int(10) unsigned NOT NULL, `uri` varchar(255) NOT NULL);',
			"INSERT INTO `file_managed` VALUES (1,'public://inline/logo.png');",
			// wider than the Durable Object statement ceiling; a preview must keep it
			'CREATE TABLE `node__body` (`entity_id` int(10) unsigned NOT NULL, `body_value` longtext);',
			`INSERT INTO \`node__body\` VALUES (1,'${'x'.repeat(150_000)}');`
		].join('\n');
		const answers: Record<string, CommandResult> = {
			'php -v': ok('PHP 8.3.6 (cli)'),
			'php -m': ok('[PHP Modules]\npdo_mysql\n'),
			[`cd ${ROOT} && drush status --format=json`]: ok(
				JSON.stringify({
					'drupal-version': '11.2.0',
					'db-driver': 'mysql',
					root: ROOT,
					private: '../private'
				})
			),
			[`cd ${ROOT} && drush pm:list --status=enabled --type=module --format=json`]: ok(
				JSON.stringify({ node: {}, file: {} })
			),
			[`cd ${ROOT} && drush sql:query "SELECT COUNT(*) FROM node"`]: ok('2'),
			[`cd ${ROOT} && drush sql:query "SELECT COUNT(*) FROM file_managed"`]: ok('1'),
			[`cat ${ROOT}/sites/default/settings.php`]: ok(
				"<?php\n$settings['redis.connection']['host'] = 'cache.example.com';\n"
			),
			[`cat ${ROOT}/.htaccess`]: ok(
				`${STOCK_HTACCESS}\nRedirect 301 /about-us /about\nHeader always set X-Frame-Options "SAMEORIGIN"\n`
			),
			[`cat ${ROOT}/core/assets/scaffold/files/htaccess`]: ok(STOCK_HTACCESS),
			[`find ${ROOT} -maxdepth 1 -type f`]: ok(`${ROOT}/robots.txt`)
		};
		const { transport, calls } = recording(answers, {
			[`cd ${ROOT} && drush sql:dump --extra-dump=--hex-blob`]: new TextEncoder().encode(
				dump
			),
			[`tar -cf - -C ${ROOT}/sites/default files`]: new Uint8Array(
				readFileSync(join(src, 'files.tar'))
			),
			[`tar -cf - -C ${ROOT} modules`]: new Uint8Array(
				readFileSync(join(src, 'modules.tar'))
			),
			['tar -cf - -C /var/www -- private']: new Uint8Array(
				readFileSync(join(src, 'private.tar'))
			),
			[`tar -cf - -C ${ROOT} -- robots.txt`]: new Uint8Array(
				readFileSync(join(src, 'root.tar'))
			),
			[`tar -cf - -C ${ROOT} .well-known`]: new Uint8Array(
				readFileSync(join(src, 'well-known.tar'))
			)
		});

		const spawned: string[] = [];
		const real = nodeRunner();
		const runner = wrap({
			run: (file, args, opts) => real.run(file, args, opts),
			runToFile: (file, args, o, opts) => real.runToFile(file, args, o, opts),
			spawn: async (file, args) => {
				spawned.push([file, ...args].join(' '));
				return 0;
			}
		});
		// yes to every step up to and including install; no to bringing it up unless asked
		const ctx = testContext({
			files: nodeFiles(),
			runner,
			...(options.fetch === undefined ? {} : { fetch: options.fetch }),
			ask: async (question) =>
				question.startsWith('Bring Up') ? (options.bringUp === true ? 'y' : 'n') : 'y'
		});
		const run = runPreviewCommand(ctx, {
			host: 'deploy@old.example',
			root: ROOT,
			out,
			transport,
			globals: testGlobals({}, ctx)
		});
		return { ctx, out, workspace, calls, spawned, run };
	};

	const runFlow = async (wrap?: (runner: CommandRunner) => CommandRunner) => {
		const flow = startFlow(wrap);
		await flow.run;
		return flow;
	};

	it('surveys, dumps, streams files and lands a database that carries both', async () => {
		const { ctx, out, workspace, calls, spawned } = await runFlow();

		expect(calls.every((c) => refuseRemote(c) === null)).toBe(true);
		expect(ctx.io.text()).toContain('stopped before up');
		expect(spawned).toEqual(['bun run assets:sql']);

		const installed = new DatabaseSync(join(workspace, 'assets/drupal/site.sqlite'));
		expect(installed.prepare('SELECT COUNT(*) AS n FROM node').get()).toEqual({ n: 2 });
		expect(installed.prepare('SELECT length(body_value) AS n FROM node__body').get()).toEqual({
			n: 150_000
		});
		expect(
			installed.prepare('SELECT path, package FROM cfw_module_file ORDER BY path').all()
		).toEqual([
			{ path: 'modules/custom/agency/agency.info.yml', package: 'migrated/agency' },
			{ path: 'modules/custom/agency/agency.module', package: 'migrated/agency' }
		]);
		const devVars = readFileSync(join(workspace, '.dev.vars'), 'utf8');
		expect(devVars).toContain("REDIS_URL='redis://cache.example.com:6379'\n");
		expect(JSON.parse(wranglerDotenv(devVars)['REDIRECTS']!)).toEqual([
			{ from: '/about-us', to: '/about', status: 301 },
			{ from: '/about-us/*', to: '/about/*', status: 301 }
		]);
		expect(readFileSync(join(workspace, 'assets/_headers'), 'utf8')).toBe(
			'/*\n  X-Frame-Options: SAMEORIGIN\n'
		);
		expect(readFileSync(join(workspace, 'assets/.assetsignore'), 'utf8')).toContain(
			'!/_headers\n'
		);
		expect(readFileSync(join(out, 'code-skipped.txt'), 'utf8')).toContain('logo.png');
		expect(
			installed.prepare("SELECT uri, size FROM cfw_file WHERE uri LIKE 'private://%'").all()
		).toEqual([{ uri: 'private://invoice.pdf', size: 16 }]);
		const stored = installed
			.prepare("SELECT uri FROM cfw_file WHERE uri LIKE 'public://%' ORDER BY uri")
			.all();
		expect(stored).toEqual([{ uri: 'public://inline/logo.png' }]);
		installed.close();
	});

	it('names the source site in source-site.json and in the survey line', async () => {
		const { ctx, out } = await runFlow();
		expect(ctx.io.text()).toContain(`site ${SITE_UUID}`);
		const written = JSON.parse(readFileSync(join(out, 'source-site.json'), 'utf8')) as {
			id: { siteUuid: string; hostFingerprint: string };
			digest: string;
		};
		expect(written.id.siteUuid).toBe(SITE_UUID);
		// the host is hashed, so the file names no address
		expect(JSON.stringify(written)).not.toContain('old.example');
		expect(written.digest).toMatch(/^[0-9a-f]{64}$/);
	});

	it('fails the preview when the private files archive does not unpack', async () => {
		await expect(runFlow(failUnpack('private.tar'))).rejects.toThrow('tar could not unpack');
	});

	it('fails the preview when the root files archive does not unpack', async () => {
		await expect(runFlow(failUnpack('root.tar'))).rejects.toThrow('tar could not unpack');
	});

	it('fails the preview when the .well-known archive does not unpack', async () => {
		await expect(runFlow(failUnpack('well-known.tar'))).rejects.toThrow('tar could not unpack');
	});

	it('fails the preview when the public files archive does not unpack', async () => {
		await expect(runFlow(failUnpack('files.tar'))).rejects.toThrow('tar could not unpack');
	});

	it('fails the preview when a code archive does not unpack', async () => {
		await expect(runFlow(failUnpack('modules.tar'))).rejects.toThrow('tar could not unpack');
	});

	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { 'content-type': 'application/json' }
		});
	const upFetch = (claim: () => Response, updb: () => Response = () => json({})) =>
		fakeFetch((url) => {
			if (url.endsWith('/firstrun')) return claim();
			if (url.endsWith('/updb')) return updb();
			return new Response('', { status: 200 });
		});
	const halted = () =>
		json({
			status: {
				run: { phase: 'halted', cursorSeq: 0, maxSeq: 1, haltReason: 'a table is missing' },
				remaining: 1
			}
		});

	// the duplicate is up when its claim fails, so the run must stop it before it exits
	it.each([
		['a refused claim', upFetch(() => json({ ok: false }, 400)), 'not claimed'],
		['a worker already claimed', upFetch(() => json({}, 409)), 'is already claimed'],
		[
			'an update chain that halts',
			upFetch(() => json({ ok: true, ownerToken: 'owner-token' }), halted),
			'a table is missing'
		]
	])('stops the duplicate and exits on %s', async (_name, fetch, message) => {
		// nothing releases the dev server here: the run must abort it, or the terminal stays held
		const flow = startFlow(undefined, { bringUp: true, fetch });
		const outcome = await flow.run.then(
			() => ({ error: undefined }),
			(error: unknown) => ({ error })
		);
		expect(dev.aborted).toBe(true);
		expect(dev.stopped).toBe(true);
		expect(outcome.error).toBeInstanceOf(DranglerError);
		expect((outcome.error as DranglerError).message).toContain(message);
		expect(flow.ctx.io.stderr.join('\n')).not.toContain('stop it with Ctrl-C');
		expect(flow.ctx.io.text()).toContain('http://localhost:8787');
	});

	it('holds the run open until Ctrl-C on a preview that passes', async () => {
		const flow = startFlow(undefined, {
			bringUp: true,
			fetch: upFetch(() => json({ ok: true, ownerToken: 'owner-token' }))
		});
		let settled = false;
		let failure: unknown;
		const run = flow.run.then(
			() => {
				settled = true;
			},
			(error: unknown) => {
				settled = true;
				failure = error;
			}
		);
		await vi.waitFor(
			() => expect(flow.ctx.io.stderr.join('\n')).toContain('stop it with Ctrl-C'),
			{ timeout: 10_000 }
		);
		expect(failure).toBeUndefined();
		expect(settled).toBe(false);
		expect(dev.aborted).toBe(false);
		dev.release();
		await run;
		expect(failure).toBeUndefined();
		expect(dev.aborted).toBe(false);
	});
});

describe('the settings step', () => {
	const runSettings = async (carryKey: string[]) => {
		const out = tmp();
		const workspace = join(out, 'worker');
		mkdirSync(workspace, { recursive: true });
		writeFileSync(
			join(workspace, 'package.json'),
			JSON.stringify({ name: '@drupflare/worker' })
		);
		const src = tmp();
		mkdirSync(join(src, 'files'), { recursive: true });
		writeFileSync(join(src, 'files', 'a.txt'), 'a');
		execFileSync('tar', ['-cf', join(src, 'files.tar'), '-C', src, 'files']);
		const mod = join(src, 'modules', 'contrib', 'legacy');
		mkdirSync(mod, { recursive: true });
		writeFileSync(
			join(mod, 'legacy.info.yml'),
			'name: Legacy\ncore_version_requirement: ^10\n'
		);
		writeFileSync(join(mod, 'legacy.module'), '<?php\n$x = bcadd(1, 2);\n');
		execFileSync('tar', ['-cf', join(src, 'modules.tar'), '-C', src, 'modules']);

		const answers: Record<string, CommandResult> = {
			'php -v': ok('PHP 8.3.6 (cli)'),
			'php -m': ok('[PHP Modules]\npdo_mysql\n'),
			[`cd ${ROOT} && drush status --format=json`]: ok(
				JSON.stringify({ 'drupal-version': '10.4.0', 'db-driver': 'mysql', root: ROOT })
			),
			[`cd ${ROOT} && drush pm:list --status=enabled --type=module --format=json`]: ok(
				JSON.stringify({ node: {}, legacy: {} })
			),
			[`cat ${ROOT}/sites/default/settings.php`]: ok(
				[
					'<?php',
					"$settings['redis.connection']['interface'] = 'PhpRedis';",
					"$settings['redis.connection']['host'] = 'cache.example.com';",
					"$settings['redis.connection']['password'] = 'hunter2';",
					"$settings['mantle2.api_key'] = 'live-key-value';",
					"$settings['mantle2.cloud_endpoint'] = 'https://cloud.example';",
					"$settings['x.y']['password'] = 'nested-secret';",
					"$settings['memcache']['servers'] = [];",
					"$config['system.site']['name'] = 'Old';",
					"$settings['trusted_host_patterns'] = [",
					"  '^www\\.old\\.example$',",
					"  '^.+\\.old\\.example$',",
					'];'
				].join('\n')
			)
		};
		const { transport } = recording(answers, {
			[`cd ${ROOT} && drush sql:dump --extra-dump=--hex-blob`]: new TextEncoder().encode(
				'CREATE TABLE `node` (`nid` int(10) unsigned NOT NULL);'
			),
			[`tar -cf - -C ${ROOT}/sites/default files`]: new Uint8Array(
				readFileSync(join(src, 'files.tar'))
			),
			[`tar -cf - -C ${ROOT} modules`]: new Uint8Array(readFileSync(join(src, 'modules.tar')))
		});
		const real = nodeRunner();
		const runner: CommandRunner = {
			run: (file, args, opts) => real.run(file, args, opts),
			runToFile: (file, args, o, opts) => real.runToFile(file, args, o, opts),
			spawn: async () => 0
		};
		const ctx = testContext({
			files: nodeFiles(),
			runner,
			ask: async (question) => (question.startsWith('Build the SQLite') ? 'n' : 'y')
		});
		await runPreviewCommand(ctx, {
			host: 'deploy@old.example',
			root: ROOT,
			out,
			transport,
			globals: testGlobals({}, ctx),
			carryKey
		});
		return { ctx, out };
	};

	// a redis password and a credential-named module setting stay out of secrets.json without --carry-key
	it('holds a redis password and a credential-named module setting unless carried', async () => {
		const { ctx, out } = await runSettings([]);
		const onDisk = readFileSync(join(out, 'secrets.json'), 'utf8');
		const secrets = JSON.parse(onDisk) as Record<string, string>;
		expect(secrets['REDIS_URL']).toBeUndefined();
		expect(JSON.parse(secrets['DRUPAL_SETTINGS']!)).toEqual({
			'mantle2.cloud_endpoint': 'https://cloud.example'
		});
		expect(JSON.parse(secrets['DRUPAL_CONFIG']!)).toEqual({
			'system.site': { name: 'Old' },
			'system.performance': { css: { preprocess: false }, js: { preprocess: false } }
		});
		expect(onDisk).not.toMatch(/hunter2|live-key-value|nested-secret/);
		const text = ctx.io.text();
		expect(text).not.toMatch(/hunter2|live-key-value|nested-secret/);
		expect(text).toContain('legacy (core_version_requirement ^10)');
		expect(text).toContain('modules/contrib/legacy/legacy.module:2');
		expect(text).toContain('settings-memcache');
		expect(text).toContain('redis.connection password held, so REDIS_URL is not written');
		expect(text).toContain('mantle2.api_key');
	});

	it('writes the redis password and the named setting once they are carried by name', async () => {
		const { out } = await runSettings(['redis.connection:password', 'mantle2.api_key']);
		const secrets = JSON.parse(readFileSync(join(out, 'secrets.json'), 'utf8')) as Record<
			string,
			string
		>;
		expect(secrets['REDIS_URL']).toBe('redis://:hunter2@cache.example.com:6379');
		expect(JSON.parse(secrets['DRUPAL_SETTINGS']!)).toEqual({
			'mantle2.api_key': 'live-key-value',
			'mantle2.cloud_endpoint': 'https://cloud.example'
		});
		expect(JSON.parse(secrets['DRUPAL_SETTINGS']!)).not.toHaveProperty('x.y');
	});

	it('reports the source files without printing a credential', async () => {
		const { ctx, out } = await runSettings([]);
		const text = ctx.io.text();
		expect(text).not.toContain('hunter2');
		expect(text).toContain('1 hostname(s) from trusted_host_patterns (domains.txt)');
		expect(readFileSync(join(out, 'domains.txt'), 'utf8')).toBe(
			'drangler domain add www.old.example\nnot one host, choose one by hand: ^.+\\.old\\.example$\n'
		);
	});

	it('blanks every credential the database holds, lists them by name, and carries one on request', async () => {
		const hex = (v: unknown) => Buffer.from(phpSerialize(v), 'latin1').toString('hex');
		const dump = [
			'CREATE TABLE `node` (`nid` int(10) unsigned NOT NULL);',
			'CREATE TABLE `config` (`collection` varchar(255) NOT NULL, `name` varchar(255) NOT NULL, `data` longblob, PRIMARY KEY (`collection`, `name`));',
			`INSERT INTO \`config\` VALUES ('', 'key.key.cloud_admin', 0x${hex({ key_provider: 'config', key_provider_settings: { key_value: 'live-admin-key' } })});`,
			`INSERT INTO \`config\` VALUES ('', 'smtp.settings', 0x${hex({ smtp_username: 'mailer', smtp_password: 'hunter2' })});`,
			`INSERT INTO \`config\` VALUES ('', 'mailsystem.settings', 0x${hex({ defaults: { sender: 'SMTPMailSystem', formatter: 'mime_mail' } })});`
		].join('\n');
		const run = async (extra: { carryKey?: string[]; confirm?: string }, into?: string) => {
			const out = into ?? tmp();
			const workspace = join(out, 'worker');
			mkdirSync(workspace, { recursive: true });
			writeFileSync(
				join(workspace, 'package.json'),
				JSON.stringify({ name: '@drupflare/worker' })
			);
			const src = tmp();
			mkdirSync(join(src, 'files'), { recursive: true });
			writeFileSync(join(src, 'files', 'a.txt'), 'a');
			execFileSync('tar', ['-cf', join(src, 'files.tar'), '-C', src, 'files']);
			mkdirSync(join(src, 'modules'), { recursive: true });
			execFileSync('tar', ['-cf', join(src, 'modules.tar'), '-C', src, 'modules']);
			const { transport } = recording(
				{
					'php -v': ok('PHP 8.3.6 (cli)'),
					'php -m': ok('[PHP Modules]\npdo_mysql\n'),
					[`cd ${ROOT} && drush status --format=json`]: ok(
						JSON.stringify({
							'drupal-version': '10.4.0',
							'db-driver': 'mysql',
							root: ROOT
						})
					),
					[`cd ${ROOT} && drush pm:list --status=enabled --type=module --format=json`]:
						ok(JSON.stringify({ node: {} })),
					[`cat ${ROOT}/sites/default/settings.php`]: ok('<?php\n')
				},
				{
					[`cd ${ROOT} && drush sql:dump --extra-dump=--hex-blob`]:
						new TextEncoder().encode(dump),
					[`tar -cf - -C ${ROOT}/sites/default files`]: new Uint8Array(
						readFileSync(join(src, 'files.tar'))
					),
					[`tar -cf - -C ${ROOT} modules`]: new Uint8Array(
						readFileSync(join(src, 'modules.tar'))
					)
				}
			);
			const real = nodeRunner();
			const runner: CommandRunner = {
				run: (file, args, opts) => real.run(file, args, opts),
				runToFile: (file, args, o, opts) => real.runToFile(file, args, o, opts),
				spawn: async () => 0
			};
			const ctx = testContext({
				files: nodeFiles(),
				runner,
				ask: async (question) => (question.startsWith('Install Into') ? 'n' : 'y')
			});
			await runPreviewCommand(ctx, {
				host: 'deploy@old.example',
				root: ROOT,
				out,
				transport,
				globals: testGlobals({}, ctx),
				...extra
			});
			return {
				out,
				text: ctx.io.stderr.join('\n'),
				config: JSON.parse(
					(
						JSON.parse(readFileSync(join(out, 'secrets.json'), 'utf8')) as Record<
							string,
							string
						>
					)['DRUPAL_CONFIG'] ?? '{}'
				) as Record<string, unknown>
			};
		};

		const blanked = await run({ carryKey: [] });
		expect(blanked.config).toEqual({
			'system.performance': { css: { preprocess: false }, js: { preprocess: false } },
			'key.key.cloud_admin': { key_provider_settings: { key_value: '' } },
			'smtp.settings': { smtp_username: '', smtp_password: '' },
			'mailsystem.settings': { defaults: { sender: 'cfw_mail' } }
		});
		expect(blanked.text).toContain('Mail System sender SMTPMailSystem opens its own socket');
		expect(blanked.text).toContain('3 blanked in the duplicate');
		expect(blanked.text).toContain('cloud_admin, smtp.settings:smtp_username');
		expect(blanked.text).not.toContain('live-admin-key');
		expect(blanked.text).not.toContain('hunter2');

		const carried = await run({ carryKey: ['cloud_admin', 'smtp.settings'] });
		expect(carried.config).toEqual({
			'system.performance': { css: { preprocess: false }, js: { preprocess: false } },
			'mailsystem.settings': { defaults: { sender: 'cfw_mail' } }
		});
		expect(carried.text).toContain('3 carried by request');

		// a second run into the same folder would replay into a filled database, so it is refused
		await expect(run({ carryKey: [] }, carried.out)).rejects.toThrow(
			/already holds a preview database/
		);
	});
});

describe('previewEnv', () => {
	const base = { host: 'root@old.example', globals: testGlobals({}, testContext()) };

	it('answers each open decision from DRANGLER_PREVIEW_*, with lists split on commas', () => {
		const got = previewEnv(base, {
			DRANGLER_PREVIEW_CONFIRM: 'old.example',
			DRANGLER_PREVIEW_PLAN: 'paid',
			DRANGLER_PREVIEW_FOLLOW: 'mantle2=earth-app/mantle2, bright=o/bright',
			DRANGLER_PREVIEW_CARRY_KEYS: 'mantle2_api_key,smtp.settings',
			DRANGLER_PREVIEW_CHECK: '/v2/info',
			DRANGLER_PREVIEW_DEPLOY: '1',
			DRANGLER_PREVIEW_HOLD_MAIL: '1',
			DRANGLER_PREVIEW_FOLLOW_INTERVAL: '10'
		});
		expect(got.confirm).toBe('old.example');
		expect(got.plan).toBe('paid');
		expect(got.follow).toEqual(['mantle2=earth-app/mantle2', 'bright=o/bright']);
		expect(got.carryKey).toEqual(['mantle2_api_key', 'smtp.settings']);
		expect(got.check).toEqual(['/v2/info']);
		expect(got.deploy).toBe(true);
		expect(got.holdMail).toBe(true);
		expect(got.followInterval).toBe('10');
	});

	it('lets a flag win and leaves an unset variable open', () => {
		const got = previewEnv(
			{ ...base, confirm: 'flag.example', plan: 'free', carryKey: [] },
			{
				DRANGLER_PREVIEW_CONFIRM: 'env.example',
				DRANGLER_PREVIEW_PLAN: 'paid',
				DRANGLER_PREVIEW_CARRY_KEYS: 'x',
				DRANGLER_PREVIEW_SITE: ''
			}
		);
		expect(got.confirm).toBe('flag.example');
		expect(got.plan).toBe('free');
		expect(got.carryKey).toEqual([]);
		expect(got.site).toBeUndefined();
		expect(got.deploy).toBeUndefined();
	});

	it('refuses a plan that is neither free nor paid, naming the variable', () => {
		expect(() => previewEnv(base, { DRANGLER_PREVIEW_PLAN: 'gold' })).toThrow(
			/DRANGLER_PREVIEW_PLAN is gold/
		);
	});

	it('takes the worker from a branch tip when DRANGLER_PREVIEW_EDGE or --edge says so', () => {
		expect(previewEnv(base, {}).edge).toBeUndefined();
		expect(previewEnv(base, { DRANGLER_PREVIEW_EDGE: '1' }).edge).toBe('master');
		expect(previewEnv(base, { DRANGLER_PREVIEW_EDGE: 'next' }).edge).toBe('next');
		expect(previewEnv(base, { DRANGLER_WORKER_EDGE: 'next' }).edge).toBe('next');
		expect(previewEnv({ ...base, edge: true }, { DRANGLER_PREVIEW_EDGE: 'next' }).edge).toBe(
			'master'
		);
		expect(previewEnv({ ...base, edge: 'feat/x' }, {}).edge).toBe('feat/x');
	});

	it('names the edge build in the dry run, so a prerelease is never a surprise', async () => {
		const ctx = testContext();
		await runPreviewCommand(ctx, {
			...base,
			edge: 'master',
			globals: testGlobals({ dryRun: true }, ctx)
		});
		expect(ctx.io.text()).toMatch(/drangler build --workspace .* --edge master/);
	});

	it('refuses to hold mail on a deployed duplicate, which would queue without limit', async () => {
		const ctx = testContext();
		await expect(
			runPreviewCommand(ctx, {
				...base,
				holdMail: true,
				deploy: true,
				globals: testGlobals({}, ctx)
			})
		).rejects.toThrow(/--hold-mail is for a local duplicate/);
	});
});

describe('bootDuplicate', () => {
	const ORIGIN = 'http://localhost:8787';
	const up = fakeFetch(() => new Response('', { status: 200 }));
	const forever = () => new Promise<void>(() => {});
	const ended = () => Promise.reject(new DranglerError('wrangler', 'wrangler dev exited 1'));

	it('starts wrangler again when it ends before the site answers, and says so', async () => {
		const ctx = testContext({ fetch: up });
		let starts = 0;
		const { running } = await bootDuplicate(
			ctx,
			ORIGIN,
			() => (++starts === 1 ? ended() : forever()),
			0
		);
		expect(starts).toBe(2);
		expect(running).toBeInstanceOf(Promise);
		expect(ctx.io.stderr.join('\n')).toContain(
			'wrangler dev exited 1 during the first boot; starting it again'
		);
		expect(ctx.io.stderr.join('\n')).toContain('boot 2 of 5');
		expect(ctx.io.stderr.join('\n')).toContain(`wrangler before ${WRANGLER_DEV_FIXED} ends`);
	});

	it('gives up after five boots and raises wrangler own exit', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => new Response('', { status: 503 })) });
		let starts = 0;
		await expect(
			bootDuplicate(ctx, ORIGIN, () => (starts++, ended()), 0)
		).rejects.toMatchObject({
			code: 'wrangler',
			message: 'wrangler dev exited 1'
		});
		expect(starts).toBe(5);
	});

	it('does not retry a refusal that would repeat, such as the workspace gate', async () => {
		const ctx = testContext({ fetch: up });
		let starts = 0;
		await expect(
			bootDuplicate(
				ctx,
				ORIGIN,
				() => (starts++, Promise.reject(new UsageError('no workspace'))),
				0
			)
		).rejects.toBeInstanceOf(UsageError);
		expect(starts).toBe(1);
	});

	it('counts the site up only after two answers in a row, so a first render that kills it is seen', async () => {
		const answers = [200, 500, 200, 200];
		const fetch = fakeFetch(() => new Response('', { status: answers.shift() ?? 200 }));
		const ctx = testContext({ fetch });
		await bootDuplicate(ctx, ORIGIN, forever, 0);
		expect(fetch.urls).toHaveLength(4);
	});
});

describe('refuseOldWorker', () => {
	const at = (version: unknown) => {
		const ctx = testContext({ files: memoryFiles() });
		ctx.files.writeText('/ws/package.json', JSON.stringify({ version }));
		return () => refuseOldWorker(ctx, '/ws');
	};

	it('refuses a checkout older than the first release preview runs on, naming the move', () => {
		expect(at('1.0.3')).toThrow(UsageError);
		expect(at('1.0.3')).toThrow(`drangler update --to v${PREVIEW_MIN_WORKER}`);
		expect(at('0.9.0')).toThrow(UsageError);
	});

	it('compares numerically, so 1.0.10 is newer than 1.0.4', () => {
		expect(at('1.0.4')).not.toThrow();
		expect(at('1.0.10')).not.toThrow();
		expect(at('1.1.0')).not.toThrow();
	});

	it('refuses a checkout whose package.json has no version field', () => {
		expect(at(undefined)).toThrow(UsageError);
		expect(at(undefined)).toThrow(`drangler update --to v${PREVIEW_MIN_WORKER}`);
	});

	it('refuses a version it cannot read as a release', () => {
		expect(at('banana')).toThrow(UsageError);
		expect(at(7)).toThrow(UsageError);
	});

	it('does nothing without a package.json to read', () => {
		expect(() => refuseOldWorker(testContext({ files: memoryFiles() }), '/none')).not.toThrow();
	});
});

describe('refusing a source before anything is carried', () => {
	const survey: Record<string, CommandResult> = {
		'php -v': ok('PHP 8.3.6 (cli)'),
		'php -m': ok('[PHP Modules]\npdo_mysql\n'),
		[`cd ${ROOT} && drush status --format=json`]: ok(
			JSON.stringify({ 'drupal-version': '11.2.0', 'db-driver': 'mysql', root: ROOT })
		),
		[`cd ${ROOT} && drush pm:list --status=enabled --type=module --format=json`]: ok(
			JSON.stringify({ node: {} })
		),
		[`cat ${ROOT}/sites/default/settings.php`]: ok('<?php\n')
	};
	const attempt = async (answers: Record<string, CommandResult>, extra = {}) => {
		const { transport, calls } = recording({ ...survey, ...answers });
		const ctx = testContext({ ask: async () => 'y' });
		const failure = await runPreviewCommand(ctx, {
			host: 'deploy@old.example',
			root: ROOT,
			out: mkdtempSync(join(tmpdir(), 'drangler-refuse-')),
			transport,
			globals: testGlobals({}, ctx),
			...extra
		}).catch(fromBuildsmith);
		return { failure, calls };
	};

	it('stops on a site whose uuid is not the one expected', async () => {
		const { failure, calls } = await attempt(
			{},
			{ expectUuid: '00000000-0000-4000-8000-000000000000' }
		);
		expect(failure).toMatchObject({ code: 'wrong-site' });
		expect((failure as Error).message).toContain(SITE_UUID);
		expect(calls.some((c) => c.includes('sql:dump'))).toBe(false);
	});

	it('lets the site through when its uuid is the one expected', async () => {
		const { failure } = await attempt({}, { expectUuid: SITE_UUID });
		expect(failure).not.toMatchObject({ code: 'wrong-site' });
	});

	it('stops on a database with no site configuration in it', async () => {
		const { failure, calls } = await attempt({
			[`cd ${ROOT} && drush sql:query "SELECT data FROM config WHERE name = 'system.site'"`]:
				{ code: 1, stdout: '', stderr: "Table 'x.config' doesn't exist" }
		});
		expect(failure).toMatchObject({ code: 'empty-source' });
		expect(calls.some((c) => c.includes('sql:dump'))).toBe(false);
	});

	it('reaches run() with the exit code and next step of a buildsmith refusal', async () => {
		const ctx = testContext({ ask: async () => 'y' });
		const args = ['preview', '--host', 'deploy@old.example', '--json'];
		expect(await run(ctx, args)).toBe(EXIT.USAGE);
		expect(ctx.io.json<{ error: { code: string; next: string } }>().error).toMatchObject({
			code: 'usage',
			next: 'drangler preview --host deploy@old.example --root /path/to/docroot'
		});
	});

	it('asks for the password in the environment, never on the command line', async () => {
		const { failure, calls } = await attempt({}, { login: 'admin' });
		expect(failure).toBeInstanceOf(UsageError);
		expect((failure as Error).message).toContain('DRANGLER_PREVIEW_PASSWORD');
		expect(calls).toEqual([]);
	});
});
