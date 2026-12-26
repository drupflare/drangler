import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { planPush } from '../src/commands/push';
import { resolveConfig } from '../src/config/file';
import {
	buildArchive,
	checkPackageLimits,
	checkWorkerLimits,
	editPackages,
	LIMITS,
	planWorker,
	requestBytes,
	type EditPackage,
	type WorkerPlan
} from '../src/dashboard/push';
import { EXIT } from '../src/errors';
import { memoryFiles, type MemoryFiles } from '../src/host/files';
import { run } from '../src/run';
import {
	calls,
	context,
	dashboard,
	everything,
	json,
	KEY,
	on,
	OP,
	OP2,
	operation,
	ORG,
	orgSite,
	ORIGIN,
	PROJECT,
	site,
	SITE,
	SITE2
} from './dashboard-helpers';
import { testContext } from './helpers';

const P = PROJECT;

const WORKER_FILES = {
	[`${P}/wrangler.jsonc`]: `{
		// the built entry
		"name": "w", "main": "dist/index.js", "compatibility_date": "2026-08-01",
		"assets": { "directory": "public" }
	}`,
	[`${P}/dist/index.js`]: 'export default {};',
	[`${P}/dist/chunk.js`]: 'export const a = 1;',
	[`${P}/dist/node_modules/dep.js`]: 'skipped',
	[`${P}/public/index.html`]: '<p>hi</p>',
	[`${P}/public/.env`]: 'SECRET=1',
	[`${P}/src/index.ts`]: 'source, never uploaded'
};

const DRUPAL_FILES = {
	[`${P}/modules/custom/alpha/alpha.info.yml`]: 'name: alpha',
	[`${P}/modules/custom/alpha/src/A.php`]: '<?php class A {}',
	[`${P}/themes/custom/beta/beta.info.yml`]: 'name: beta\ntype: theme',
	[`${P}/themes/custom/beta/beta.theme`]: '<?php // beta',
	[`${P}/modules/custom/alpha/node_modules/x.js`]: 'skipped'
};

/** the entries of a ustar archive, enough to read back what `buildArchive` wrote */
function untar(archive: Uint8Array): Map<string, string> {
	const tar = gunzipSync(archive);
	const out = new Map<string, string>();
	let at = 0;
	while (at + 512 <= tar.length && tar[at] !== 0) {
		const field = (from: number, len: number) =>
			tar
				.subarray(at + from, at + from + len)
				.toString('latin1')
				.replace(/\0.*$/s, '');
		const size = Number.parseInt(field(124, 12), 8);
		const prefix = field(345, 155);
		out.set(
			prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`,
			tar.subarray(at + 512, at + 512 + size).toString('utf8')
		);
		at += 512 + Math.ceil(size / 512) * 512;
	}
	return out;
}

// #region link

describe('sites link and unlink', () => {
	const lookup = on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news')));

	it('writes the site id and organization, and no key', async () => {
		const ctx = context(dashboard(lookup).fetch);
		expect(await run(ctx, ['sites', 'link', SITE])).toBe(EXIT.OK);
		const text = ctx.files.readText(`${P}/drangler.json`);
		expect(JSON.parse(text)).toEqual({
			dashboard: { site: SITE, organization: ORG, url: ORIGIN }
		});
		expect(text).not.toContain(KEY);
		expect(text).not.toContain('dfk_');
		expect(everything(ctx)).not.toContain(KEY);
		expect((ctx.files as ReturnType<typeof memoryFiles>).secrets.size).toBe(0);
	});

	it('leaves the dashboard address out when it is the default one', async () => {
		const { memoryKeychain } = await import('../src/host/keychain');
		const d = dashboard(lookup);
		const ctx = context(d.fetch, {}, { env: { DRUPFLARE_DASHBOARD_URL: '' } });
		ctx.dashboardKeychain = memoryKeychain({
			'https://app.drupflare.com': JSON.stringify({ key: KEY, organization: ORG })
		});
		await run(ctx, ['sites', 'link', SITE]);
		expect(JSON.parse(ctx.files.readText(`${P}/drangler.json`))).toEqual({
			dashboard: { site: SITE, organization: ORG }
		});
		expect(d.seen[0]?.url.startsWith('https://app.drupflare.com/')).toBe(true);
	});

	it('keeps every other key of an existing drangler.json', async () => {
		const ctx = context(dashboard(lookup).fetch, {
			[`${P}/drangler.json`]: JSON.stringify({ site: { origin: 'https://x.example' } })
		});
		await run(ctx, ['sites', 'link', SITE]);
		const written = JSON.parse(ctx.files.readText(`${P}/drangler.json`));
		expect(written.site).toEqual({ origin: 'https://x.example' });
		expect(written.dashboard.site).toBe(SITE);
	});

	it('refuses a drangler.json it cannot read instead of overwriting it', async () => {
		const ctx = context(dashboard(lookup).fetch, { [`${P}/drangler.json`]: '{ nope' });
		expect(await run(ctx, ['sites', 'link', SITE])).toBe(EXIT.USAGE);
		expect(ctx.files.readText(`${P}/drangler.json`)).toBe('{ nope');
	});

	it('writes nothing and sends nothing under --dry-run', async () => {
		const d = dashboard(lookup);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'link', SITE, '--dry-run'])).toBe(EXIT.OK);
		expect(d.seen).toHaveLength(0);
		expect(ctx.files.exists(`${P}/drangler.json`)).toBe(false);
		expect(ctx.io.text()).toContain('nothing was written');
	});

	it('removes only the link, and says so when there is none', async () => {
		const ctx = context(dashboard().fetch, {
			[`${P}/drangler.json`]: JSON.stringify({
				workspace: '/w',
				dashboard: { site: SITE, organization: ORG }
			})
		});
		expect(await run(ctx, ['sites', 'unlink', '--json'])).toBe(EXIT.OK);
		expect(ctx.io.json<{ unlinked: boolean }>().unlinked).toBe(true);
		expect(JSON.parse(ctx.files.readText(`${P}/drangler.json`))).toEqual({ workspace: '/w' });

		const bare = context(dashboard().fetch);
		await run(bare, ['sites', 'unlink', '--json']);
		expect(bare.io.json<{ unlinked: boolean }>().unlinked).toBe(false);
		expect(bare.files.exists(`${P}/drangler.json`)).toBe(false);
	});
});

describe('a linked project', () => {
	const link = { site: SITE, organization: ORG };

	it('gives its site to every command that is not told one', async () => {
		const d = dashboard(on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))));
		const ctx = context(d.fetch, {}, { link });
		expect(await run(ctx, ['sites', 'info'])).toBe(EXIT.OK);
		expect(d.seen[0]?.path).toBe(`/api/v1/sites/${SITE}`);
	});

	it('lets a named site win over the link', async () => {
		const d = dashboard(on('GET', `/api/v1/sites/${SITE2}`, json(site(SITE2, 'docs'))));
		const ctx = context(d.fetch, {}, { link });
		await run(ctx, ['sites', 'info', SITE2]);
		expect(d.seen[0]?.path).toBe(`/api/v1/sites/${SITE2}`);
	});

	it('asks for a site, naming the link command, when there is neither', async () => {
		const d = dashboard();
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'info'])).toBe(EXIT.USAGE);
		expect(everything(ctx)).toContain('drangler sites link');
		expect(d.seen).toHaveLength(0);
	});

	it('takes the organization from the link, and --org beats it', async () => {
		const d = dashboard(
			on('GET', /\/orgs\/[^/]+\/sites$/, json({ items: [], nextCursor: null }))
		);
		const ctx = context(d.fetch, {}, { link: { ...link, organization: 'org_linked1' } });
		await run(ctx, ['sites', 'list']);
		expect(d.seen[0]?.path).toBe('/api/v1/orgs/org_linked1/sites');
		await run(ctx, ['sites', 'list', '--org', 'org_flag1']);
		expect(d.seen[1]?.path).toBe('/api/v1/orgs/org_flag1/sites');
	});

	it('uses the dashboard address of the link under the flag and the environment', async () => {
		const d = dashboard(
			on('GET', /\/orgs\/[^/]+\/sites$/, json({ items: [], nextCursor: null }))
		);
		const { memoryKeychain } = await import('../src/host/keychain');
		const ctx = context(
			d.fetch,
			{},
			{
				link: { ...link, url: 'https://stage.example.test' },
				env: { DRUPFLARE_DASHBOARD_URL: '' }
			}
		);
		ctx.dashboardKeychain = memoryKeychain({
			'https://stage.example.test': JSON.stringify({ key: KEY, organization: ORG })
		});
		await run(ctx, ['sites', 'list']);
		expect(d.seen[0]?.url.startsWith('https://stage.example.test/')).toBe(true);
	});

	it('is read through the config resolver', () => {
		const ctx = context(dashboard().fetch, {}, { link });
		expect(resolveConfig(ctx).sources[0]?.config.dashboard).toEqual(link);
	});
});

// #endregion

// #region planning

/** the dashboard requests a folder turns into, planned the way `push` plans it */
async function requests(files: MemoryFiles, only?: string[]): Promise<EditPackage[]> {
	const plan = await planPush(testContext({ files, cwd: P }), P, only);
	return editPackages(files, plan.packages);
}

describe('planning a worker push', () => {
	it('takes the config, main, the folder main sits in, and the assets folder', () => {
		const plan = planWorker(memoryFiles(WORKER_FILES), P);
		expect(plan.files.map((f) => f.path)).toEqual([
			'dist/chunk.js',
			'dist/index.js',
			'public/index.html',
			'wrangler.jsonc'
		]);
		expect(plan.skipped).toEqual(['.env', 'node_modules']);
	});

	it('sends only main when main sits at the top, never the project root', () => {
		const plan = planWorker(
			memoryFiles({
				[`${P}/wrangler.json`]: '{"main":"worker.js"}',
				[`${P}/worker.js`]: 'x',
				[`${P}/.env`]: 'SECRET=1',
				[`${P}/other.js`]: 'y'
			}),
			P
		);
		expect(plan.files.map((f) => f.path)).toEqual(['worker.js', 'wrangler.json']);
	});

	it.each([
		['{"name":"w"}', /sets no main/],
		['{"main":"src/index.ts"}', /not built JavaScript/],
		['{"main":"dist/gone.js"}', /not in/],
		['{"main":"../up.js"}', /leaves the project/],
		['{"main":"dist/index.js","assets":{"directory":"nope"}}', /assets.directory names nope/]
	])('refuses %s', (config, message) => {
		const files = memoryFiles({
			[`${P}/wrangler.jsonc`]: config,
			[`${P}/dist/index.js`]: 'x'
		});
		expect(() => planWorker(files, P)).toThrow(message);
	});

	it('says what to do about wrangler.toml, which the dashboard does not read', () => {
		const files = memoryFiles({ [`${P}/wrangler.toml`]: 'main = "x.js"' });
		expect(() => planWorker(files, P)).toThrow(/not wrangler.toml/);
	});

	it('writes the same archive for the same tree, with the config at the top level', () => {
		const files = memoryFiles(WORKER_FILES);
		const plan = planWorker(files, P);
		const one = buildArchive(files, plan);
		expect(Buffer.from(one).equals(Buffer.from(buildArchive(files, plan)))).toBe(true);
		const entries = untar(one);
		expect([...entries.keys()]).toEqual([
			'dist/chunk.js',
			'dist/index.js',
			'public/index.html',
			'wrangler.jsonc'
		]);
		expect(entries.get('dist/index.js')).toBe('export default {};');
		expect(entries.get('wrangler.jsonc')).toContain('"main": "dist/index.js"');
		expect([...entries.values()].join('')).not.toContain('SECRET');
	});

	it('splits a long path across the ustar prefix and name fields', () => {
		const deep = `${'d'.repeat(60)}/${'e'.repeat(60)}/file.js`;
		const files = memoryFiles({
			[`${P}/wrangler.json`]: `{"main":"${deep}"}`,
			[`${P}/${deep}`]: 'deep'
		});
		const entries = untar(buildArchive(files, planWorker(files, P)));
		expect(entries.get(deep)).toBe('deep');
	});
});

describe('worker size limits', () => {
	const plan = (over: Partial<WorkerPlan> = {}): WorkerPlan => ({
		kind: 'worker',
		root: P,
		config: 'wrangler.jsonc',
		main: 'a.js',
		files: [],
		skipped: [],
		expandedBytes: 0,
		...over
	});

	it('takes an archive of exactly 16 MiB and refuses one byte more', () => {
		expect(() => checkWorkerLimits(plan(), LIMITS.archiveBytes)).not.toThrow();
		expect(() => checkWorkerLimits(plan(), LIMITS.archiveBytes + 1)).toThrow(
			/at most 16.00 MiB/
		);
	});

	it('takes exactly 40 MiB unpacked and 20000 entries, and refuses one more of either', () => {
		const entries = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ path: `f${i}`, bytes: 1 }));
		expect(() =>
			checkWorkerLimits(plan({ files: entries(LIMITS.entries) }), null)
		).not.toThrow();
		expect(() => checkWorkerLimits(plan({ files: entries(LIMITS.entries + 1) }), null)).toThrow(
			/20000/
		);
		expect(() =>
			checkWorkerLimits(plan({ expandedBytes: LIMITS.expandedBytes }), null)
		).not.toThrow();
		expect(() =>
			checkWorkerLimits(plan({ expandedBytes: LIMITS.expandedBytes + 1 }), null)
		).toThrow(/unpacked/);
	});
});

describe('planning a Drupal push', () => {
	it('makes one package per module, theme or profile, without tests, dotfiles or node_modules', async () => {
		const files = memoryFiles({
			...DRUPAL_FILES,
			[`${P}/modules/custom/alpha/tests/src/ATest.php`]: '<?php',
			[`${P}/modules/custom/alpha/.env`]: 'SECRET=1'
		});
		const packages = await requests(files);
		expect(packages.map((p) => `${p.tree}/${p.name}`).sort()).toEqual([
			'modules/alpha',
			'themes/beta'
		]);
		expect(
			packages
				.find((p) => p.name === 'alpha')
				?.files.map((f) => f.path)
				.sort()
		).toEqual(['modules/custom/alpha/alpha.info.yml', 'modules/custom/alpha/src/A.php']);
	});

	it('finds the custom folders under the web folder of a composer tree', async () => {
		const files = memoryFiles({
			[`${P}/web/core/lib/Drupal.php`]: '<?php',
			[`${P}/web/themes/custom/beta/beta.info.yml`]: 'name: beta\ntype: theme\n'
		});
		expect((await requests(files))[0]?.files[0]?.path).toBe('themes/custom/beta/beta.info.yml');
	});

	it('narrows to the named packages and names one that is not there', async () => {
		const files = memoryFiles(DRUPAL_FILES);
		expect((await requests(files, ['beta'])).map((p) => p.name)).toEqual(['beta']);
		await expect(requests(files, ['gamma'])).rejects.toThrow(/no package named `gamma`/);
	});

	it('refuses a file that is not UTF-8 text, since leaving it out would delete it on the site', async () => {
		const files = memoryFiles(DRUPAL_FILES);
		files.writeBytes(`${P}/modules/custom/alpha/src/Bad.php`, new Uint8Array([0xff, 0xfe]));
		await expect(requests(files)).rejects.toThrow(/Bad.php is not UTF-8 text/);
	});

	it('refuses a path the dashboard would not take', async () => {
		const files = memoryFiles({
			[`${P}/modules/custom/ok/ok.info.yml`]: 'name: ok\ntype: module\n',
			[`${P}/modules/custom/ok/a b.php`]: 'x'
		});
		await expect(requests(files)).rejects.toThrow(/characters the dashboard does not accept/);
	});

	/** `count` files, the info file among them */
	const many = (count: number) =>
		memoryFiles({
			[`${P}/modules/custom/big/big.info.yml`]: 'name: big\ntype: module\n',
			...Object.fromEntries(
				Array.from({ length: count - 1 }, (_, i) => [
					`${P}/modules/custom/big/f${i}.php`,
					'x'
				])
			)
		});

	it('takes a package of exactly 500 files and refuses 501, without splitting it', async () => {
		expect((await requests(many(LIMITS.editFiles)))[0]?.files).toHaveLength(500);
		await expect(requests(many(LIMITS.editFiles + 1))).rejects.toThrow(
			/501 files.*cannot be split.*replaces the whole module/
		);
	});

	it('takes a request of exactly 1 MiB of JSON and refuses one byte more', async () => {
		const note = 'Pushed with drangler: big';
		const info = { path: 'modules/custom/big/big.info.yml', content: 'name: big\n' };
		const path = 'modules/custom/big/big.module';
		const overhead = requestBytes([info, { path, content: '' }], note);
		const at = (extra: number) =>
			memoryFiles({
				[`${P}/${info.path}`]: info.content,
				[`${P}/${path}`]: 'a'.repeat(LIMITS.editRequestBytes - overhead + extra)
			});
		expect((await requests(at(0)))[0]?.requestBytes).toBe(LIMITS.editRequestBytes);
		await expect(requests(at(1))).rejects.toThrow(/1.00 MiB.*cannot be split/);
	});

	it('checks the limits on any package list', () => {
		const pkg = (files: number, bytes: number): EditPackage => ({
			name: 'm',
			tree: 'modules',
			files: Array.from({ length: files }, (_, i) => ({ path: `p${i}`, content: '' })),
			bytes,
			requestBytes: bytes
		});
		expect(() => checkPackageLimits([pkg(500, LIMITS.editRequestBytes)])).not.toThrow();
		expect(() => checkPackageLimits([pkg(501, 1)])).toThrow(/501 files/);
		expect(() => checkPackageLimits([pkg(1, LIMITS.editRequestBytes + 1)])).toThrow(/MiB/);
	});
});

// #endregion

// #region the push command

describe('a dry run through the dashboard', () => {
	it('lists the files and routes for a worker project, and sends nothing, not even a read', async () => {
		const d = dashboard();
		const ctx = context(d.fetch, WORKER_FILES, { link: { site: SITE, organization: ORG } });
		expect(await run(ctx, ['deploy', '--dry-run', '--json'])).toBe(EXIT.OK);
		expect(d.seen).toHaveLength(0);
		const report = ctx.io.json<{
			kind: string;
			requests: number;
			routes: { method: string; path: string }[];
			files: { path: string; bytes: number }[];
			notes: string[];
		}>();
		expect(report.kind).toBe('worker');
		expect(report.requests).toBe(2);
		expect(report.routes.map((r) => r.path)).toEqual([
			`/api/v1/orgs/${ORG}/custom-bundles`,
			`/api/v1/orgs/${ORG}/sites/${SITE}/bundle`
		]);
		expect(report.files.map((f) => f.path)).toContain('dist/index.js');
		expect(report.notes.join(' ')).toContain('replaces the one the site runs');
		expect(ctx.io.stderr.join('\n')).toContain('deploy: POST');
	});

	it('names the route before it sends, and says what a Drupal push removes', async () => {
		const d = dashboard();
		const ctx = context(d.fetch, DRUPAL_FILES, { link: { site: SITE, organization: ORG } });
		await run(ctx, ['sites', 'push', '--dry-run']);
		expect(d.seen).toHaveLength(0);
		const text = ctx.io.text();
		expect(text).toContain('2 request(s)');
		expect(text).toContain('modules/custom/alpha: 2 file(s)');
		expect(text).toContain('a file of it that the local folder lacks is removed from the site');
		expect(text).toContain('left alone');
	});

	it('keeps a site name as a placeholder because it would need a read', async () => {
		const ctx = context(dashboard().fetch, WORKER_FILES);
		await run(ctx, ['deploy', '--to', 'news', '--dry-run', '--json']);
		const report = ctx.io.json<{ routes: { path: string }[]; notes: string[] }>();
		expect(report.routes[1]?.path).toBe(`/api/v1/orgs/${ORG}/sites/{site}/bundle`);
		expect(report.notes.join(' ')).toContain('looked up first');
	});

	it('still refuses a project that cannot be pushed', async () => {
		const ctx = context(dashboard().fetch, { [`${P}/readme.md`]: 'x' });
		expect(await run(ctx, ['sites', 'push', '--dry-run', '--to', SITE])).toBe(EXIT.USAGE);
	});
});

describe('deploy to a custom site', () => {
	const bundleId = 'bundle_abc';
	const intake = (over: Record<string, unknown> = {}) => ({
		bundleId,
		sha256: 'a'.repeat(64),
		fileName: 'proj.tar.gz',
		deployable: true,
		findings: [],
		recipe: {},
		...over
	});
	const routes = (answer = intake()) => [
		on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'edge', { kind: 'custom' }))),
		on('GET', `${orgSite()}/remotes`, json({ items: [] })),
		on(
			'GET',
			`${orgSite()}/revisions`,
			json({
				items: [
					{
						id: 'rev_1',
						kind: 'release',
						release: 'cust-1',
						version: null,
						note: 'old.tar.gz',
						createdAt: 1,
						current: true,
						bundle: false
					}
				]
			})
		),
		on('POST', `/api/v1/orgs/${ORG}/custom-bundles`, json(answer)),
		on(
			'POST',
			`${orgSite()}/bundle`,
			json(operation('planned', [['Upload', 'pending']], OP, { type: 'site.upgrade' }), 202)
		)
	];

	it('uploads the build as gzip with no idempotency key, then updates with one', async () => {
		const d = dashboard(...routes());
		const ctx = context(d.fetch, WORKER_FILES);
		expect(await run(ctx, ['deploy', '--yes', '--to', SITE])).toBe(EXIT.OK);
		expect(calls(d.seen)).toEqual([
			`GET /api/v1/sites/${SITE}`,
			`GET ${orgSite()}/remotes`,
			`GET ${orgSite()}/revisions`,
			`POST /api/v1/orgs/${ORG}/custom-bundles`,
			`POST ${orgSite()}/bundle`
		]);
		const upload = d.seen[3];
		expect(upload?.headers['content-type']).toBe('application/gzip');
		expect(upload?.headers['idempotency-key']).toBeUndefined();
		expect(upload?.query.get('fileName')).toBe('proj.tar.gz');
		expect(untar(upload?.body as Uint8Array).get('dist/index.js')).toBe('export default {};');
		const update = d.seen[4];
		expect(update?.body).toEqual({ bundleId });
		expect(update?.headers['idempotency-key']).toMatch(/^drangler-/);
		expect(ctx.io.text()).toContain(`drangler ops watch ${OP}`);
		expect(ctx.io.stderr.join('\n')).toContain('the site runs release cust-1');
		expect(everything(ctx)).not.toContain(KEY);
	});

	it('refuses without --yes before it sends anything', async () => {
		const d = dashboard(...routes());
		const ctx = context(d.fetch, WORKER_FILES);
		expect(await run(ctx, ['deploy', '--to', SITE])).toBe(EXIT.USAGE);
		expect(d.seen).toHaveLength(0);
	});

	it('stops on a blocking finding, names it, and never starts the update', async () => {
		const blocked = intake({
			bundleId: null,
			deployable: false,
			findings: [
				{
					severity: 'blocking',
					code: 'main-not-built',
					subject: 'main',
					reason: 'main is not built.',
					provenance: {}
				}
			]
		});
		const d = dashboard(...routes(blocked));
		const ctx = context(d.fetch, WORKER_FILES);
		expect(await run(ctx, ['deploy', '--yes', '--to', SITE])).toBe(EXIT.FAILED);
		expect(everything(ctx)).toContain('main-not-built');
		expect(d.seen.some((s) => s.path.endsWith('/bundle'))).toBe(false);
	});

	it('shows a plan refusal in plain words', async () => {
		const d = dashboard(
			on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'edge', { kind: 'custom' }))),
			on('GET', `${orgSite()}/remotes`, json({ items: [] })),
			on('GET', `${orgSite()}/revisions`, json({ items: [] })),
			on(
				'POST',
				`/api/v1/orgs/${ORG}/custom-bundles`,
				json(
					{
						code: 'forbidden',
						message: 'Your plan does not include your own code',
						details: { requires: 'entitlement', feature: 'customCode' }
					},
					403
				)
			)
		);
		const ctx = context(d.fetch, WORKER_FILES);
		expect(await run(ctx, ['deploy', '--yes', '--to', SITE])).toBe(EXIT.FAILED);
		expect(everything(ctx)).toContain('the plan does not include it');
	});

	it('refuses a build over the unpacked cap before compressing or uploading it', async () => {
		const files = memoryFiles(WORKER_FILES);
		files.writeBytes(`${P}/public/blob.bin`, new Uint8Array(LIMITS.expandedBytes + 1));
		const d = dashboard(...routes());
		const ctx = context(d.fetch);
		ctx.files = files;
		expect(await run(ctx, ['deploy', '--yes', '--to', SITE])).toBe(EXIT.USAGE);
		expect(everything(ctx)).toContain('unpacked; the dashboard takes at most 40.00 MiB');
		expect(d.seen).toHaveLength(0);
	});

	it('refuses a worker project aimed at a Drupal site', async () => {
		const d = dashboard(
			on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news', { kind: 'drupal' })))
		);
		const ctx = context(d.fetch, WORKER_FILES);
		expect(await run(ctx, ['deploy', '--yes', '--to', SITE])).toBe(EXIT.USAGE);
		expect(everything(ctx)).toContain('is a drupal site, and this is a worker project');
		expect(d.seen).toHaveLength(1);
	});
});

describe('sites push to a Drupal site', () => {
	const head = [
		on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))),
		on('GET', `${orgSite()}/remotes`, json({ items: [] })),
		on('GET', `${orgSite()}/revisions`, json({ items: [] }))
	];
	const edit = (statusFor: (pkg: string) => string = () => 'succeeded') =>
		on('POST', `${orgSite()}/modify`, (s) => {
			const body = s.body as { files: { path: string }[] };
			const second = body.files[0]?.path.startsWith('themes/') === true;
			return json(
				operation(statusFor(second ? 'beta' : 'alpha'), [], second ? OP2 : OP, {
					type: 'site.modify'
				}),
				202
			);
		});
	const read = (id: string, status: string) =>
		on(
			'GET',
			`/api/v1/orgs/${ORG}/operations/${id}`,
			json(operation(status, status === 'failed' ? [['Boot', 'failed']] : [], id))
		);

	it('sends one request per package with its own key, waiting for each before the next', async () => {
		const d = dashboard(...head, edit(), read(OP, 'succeeded'), read(OP2, 'succeeded'));
		const ctx = context(d.fetch, DRUPAL_FILES);
		expect(await run(ctx, ['sites', 'push', '--yes', '--to', SITE, '--note', 'Fix it'])).toBe(
			EXIT.OK
		);
		const sent = d.seen.filter((s) => s.path.endsWith('/modify'));
		expect(sent).toHaveLength(2);
		// a module goes before a theme, which may depend on it
		expect(sent[0]?.body).toEqual({
			files: [
				{ path: 'modules/custom/alpha/alpha.info.yml', content: 'name: alpha' },
				{ path: 'modules/custom/alpha/src/A.php', content: '<?php class A {}' }
			],
			note: 'Fix it'
		});
		expect(sent[0]?.headers['idempotency-key']).not.toBe(sent[1]?.headers['idempotency-key']);
		expect(calls(d.seen).indexOf(`GET /api/v1/orgs/${ORG}/operations/${OP}`)).toBeLessThan(
			calls(d.seen).lastIndexOf(`POST ${orgSite()}/modify`)
		);
		expect(ctx.io.text()).toContain('2 request(s) sent');
	});

	it('stops at the first package that fails and says how many were not sent', async () => {
		const d = dashboard(
			...head,
			edit(() => 'failed'),
			read(OP, 'failed'),
			read(OP2, 'succeeded')
		);
		const ctx = context(d.fetch, DRUPAL_FILES);
		expect(await run(ctx, ['sites', 'push', '--yes', '--to', SITE])).toBe(EXIT.FAILED);
		expect(d.seen.filter((s) => s.path.endsWith('/modify'))).toHaveLength(1);
		expect(everything(ctx)).toContain('1 package(s) were not sent');
	});

	it('takes a single package straight to its operation, and follows it with --wait', async () => {
		const files = {
			[`${P}/modules/custom/alpha/alpha.info.yml`]: 'name: alpha',
			[`${P}/modules/custom/alpha/a.php`]: '<?php'
		};
		const d = dashboard(...head, edit(), read(OP, 'succeeded'));
		const ctx = context(d.fetch, files);
		await run(ctx, ['sites', 'push', '--yes', '--to', SITE]);
		expect(ctx.io.text()).toContain(`drangler ops watch ${OP}`);
		expect(d.seen.some((s) => s.path.includes('/operations/'))).toBe(false);

		const waited = context(dashboard(...head, edit(), read(OP, 'succeeded')).fetch, files);
		expect(await run(waited, ['sites', 'push', '--yes', '--to', SITE, '--wait'])).toBe(EXIT.OK);
	});

	it('refuses a package over the limit before sending, saying it cannot be split', async () => {
		const files = {
			[`${P}/modules/custom/big/big.info.yml`]: 'name: big',
			...Object.fromEntries(
				Array.from({ length: 500 }, (_, i) => [`${P}/modules/custom/big/f${i}.php`, 'x'])
			)
		};
		const d = dashboard(...head, edit());
		const ctx = context(d.fetch, files);
		expect(await run(ctx, ['sites', 'push', '--yes', '--to', SITE])).toBe(EXIT.USAGE);
		expect(everything(ctx)).toContain('cannot be split');
		expect(d.seen).toHaveLength(0);
	});
});

// #endregion

// #region code history

describe('sites revisions and revert', () => {
	const history = {
		items: [
			{
				id: 'rev_edit',
				kind: 'edit',
				release: null,
				version: null,
				note: 'Fix the footer',
				createdAt: 1_700_000_000_000,
				current: true,
				bundle: true
			},
			{
				id: 'rev_bare',
				kind: 'edit',
				release: null,
				version: null,
				note: 'old',
				createdAt: 1_600_000_000_000,
				current: false,
				bundle: false
			},
			{
				id: 'rev_rel',
				kind: 'release',
				release: '2026.10.3',
				version: '2026.10.3',
				note: null,
				createdAt: 1_500_000_000_000,
				current: false,
				bundle: false
			}
		]
	};
	const base = [
		on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))),
		on('GET', `${orgSite()}/revisions`, json(history))
	];
	const link = { site: SITE, organization: ORG };

	it('lists the code history of the linked site', async () => {
		const ctx = context(dashboard(...base).fetch, {}, { link });
		expect(await run(ctx, ['sites', 'revisions'])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('Fix the footer');
		const json = context(dashboard(...base).fetch, {}, { link });
		await run(json, ['sites', 'revisions', '--json']);
		expect(json.io.json<{ revisions: unknown[] }>().revisions).toHaveLength(3);
	});

	it('puts an edit back through the edit rollback route, with an idempotency key', async () => {
		const d = dashboard(
			...base,
			on('POST', `${orgSite()}/modify/rollback`, json(operation('planned', [], OP), 202))
		);
		const ctx = context(d.fetch, {}, { link });
		expect(await run(ctx, ['sites', 'revert', 'rev_edit', '--yes'])).toBe(EXIT.OK);
		const sent = d.seen.at(-1);
		expect(sent?.path).toBe(`${orgSite()}/modify/rollback`);
		expect(sent?.body).toEqual({ revision: 'rev_edit' });
		expect(sent?.headers['idempotency-key']).toMatch(/^drangler-/);
	});

	it('puts a release back through the release rollback, after its check', async () => {
		const d = dashboard(
			...base,
			on(
				'GET',
				`${orgSite()}/rollback-check`,
				json({ allowed: true, reason: null, offers: [] })
			),
			on('POST', `${orgSite()}/rollback`, json(operation('planned', [], OP), 202))
		);
		const ctx = context(d.fetch, {}, { link });
		expect(await run(ctx, ['sites', 'revert', 'rev_rel', '--yes'])).toBe(EXIT.OK);
		expect(d.seen.at(-1)?.body).toEqual({ release: '2026.10.3' });
		expect(d.seen.some((s) => s.path.endsWith('/rollback-check'))).toBe(true);
	});

	it('refuses an edit that kept no files and an id that is not in the history', async () => {
		const ctx = context(dashboard(...base).fetch, {}, { link });
		expect(await run(ctx, ['sites', 'revert', 'rev_bare', '--yes'])).toBe(EXIT.USAGE);
		expect(everything(ctx)).toContain('did not keep its files');
		expect(await run(ctx, ['sites', 'revert', 'rev_nope', '--yes'])).toBe(EXIT.USAGE);
	});

	it('needs --yes and prints the request under --dry-run without a read', async () => {
		const d = dashboard(...base);
		const ctx = context(d.fetch, {}, { link });
		expect(await run(ctx, ['sites', 'revert', 'rev_edit'])).toBe(EXIT.USAGE);
		expect(await run(ctx, ['sites', 'revert', 'rev_edit', '--dry-run'])).toBe(EXIT.OK);
		expect(d.seen.filter((s) => s.method === 'POST')).toHaveLength(0);
		expect(ctx.io.text()).toContain('/modify/rollback');
	});
});

// #endregion
