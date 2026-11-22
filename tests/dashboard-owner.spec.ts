import { describe, expect, it } from 'vitest';
import { DashboardClient } from '../src/dashboard/client';
import { DashboardError, DashboardRefusal } from '../src/dashboard/errors';
import { BROWSER_ONLY, handoff, knownRefusal, pageFor } from '../src/dashboard/handoff';
import { EXIT } from '../src/errors';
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
	operation,
	ORG,
	orgSite,
	ORIGIN,
	problem,
	site,
	SITE,
	SITE2,
	type Route
} from './dashboard-helpers';
import { fakeFetch } from './helpers';

const link = { site: SITE, organization: ORG };

/** runs one command in a linked project against a dashboard that answers the given routes */
async function go(args: string[], ...routes: Route[]) {
	const d = dashboard(
		on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))),
		on('GET', `/api/v1/sites/${SITE2}`, json(site(SITE2, 'docs'))),
		...routes
	);
	const ctx = context(d.fetch, {}, { link });
	const code = await run(ctx, args);
	expect(everything(ctx)).not.toContain(KEY);
	return { d, ctx, code, last: d.seen.at(-1), writes: d.seen.filter((s) => s.method !== 'GET') };
}

const started = (type: string, id = OP) =>
	json(operation('planned', [['Start', 'pending']], id, { type }), 202);

// #region backups and restore points

describe('backups', () => {
	const backup = {
		id: 'backup_abc',
		siteId: SITE,
		operationId: OP,
		bytes: 5_000_000,
		sha256: 'a'.repeat(64),
		parts: 2,
		restorable: false,
		notRestorableReason: 'too large for a restore',
		verified: true,
		label: 'before upgrade',
		createdAt: '2026-08-01T00:00:00.000Z'
	};

	it('lists the backups of the linked site, with why one cannot be restored', async () => {
		const { ctx, last } = await go(
			['backups', 'list'],
			on('GET', `${orgSite()}/backups`, json({ items: [backup], nextCursor: null }))
		);
		expect(last?.query.get('limit')).toBe('100');
		expect(ctx.io.text()).toContain('before upgrade');
		expect(ctx.io.text()).toContain('no: too large for a restore');
	});

	it('prints one JSON object under --json', async () => {
		const { ctx } = await go(
			['backups', 'list', '--json'],
			on('GET', `${orgSite()}/backups`, json({ items: [backup], nextCursor: null }))
		);
		expect(ctx.io.json<{ backups: { id: string }[] }>().backups[0]?.id).toBe('backup_abc');
	});

	it('creates a backup with a label and an idempotency key, and names the next command', async () => {
		const { ctx, last } = await go(
			['backups', 'create', '--label', 'nightly', '--yes'],
			on('POST', `${orgSite()}/backups`, started('site.backup'))
		);
		expect(last?.body).toEqual({ label: 'nightly' });
		expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
		expect(ctx.io.text()).toContain(`drangler ops watch ${OP}`);
	});

	it('refuses a write without --yes and sends nothing', async () => {
		const { d, code } = await go(['backups', 'create']);
		expect(code).toBe(EXIT.USAGE);
		expect(d.seen).toHaveLength(0);
	});

	it('prints the request under --dry-run and sends nothing', async () => {
		const { d, ctx } = await go(['backups', 'create', '--dry-run', '--json']);
		expect(d.seen).toHaveLength(0);
		const report = ctx.io.json<{ request: { method: string; url: string; body: unknown } }>();
		expect(report.request.method).toBe('POST');
		expect(report.request.url).toBe(`${ORIGIN}${orgSite()}/backups`);
		expect(report.request.body).toEqual({});
	});

	it('tests a restore into a scratch copy', async () => {
		const { last } = await go(
			['backups', 'verify', 'backup_abc', '--yes'],
			on('POST', `${orgSite()}/backups/backup_abc/verify`, started('backup.verify'))
		);
		expect(last?.path).toBe(`${orgSite()}/backups/backup_abc/verify`);
		expect(last?.body).toBeUndefined();
	});

	it('restores into a named target, found first, and needs --yes', async () => {
		const route = on(
			'POST',
			`${orgSite()}/backups/backup_abc/restore`,
			started('site.restore')
		);
		const refused = await go(['backups', 'restore', 'backup_abc', '--target', SITE2], route);
		expect(refused.code).toBe(EXIT.USAGE);
		expect(refused.writes).toHaveLength(0);
		const done = await go(
			['backups', 'restore', 'backup_abc', '--target', SITE2, '--yes'],
			route
		);
		expect(done.last?.body).toEqual({ targetSiteId: SITE2 });
		expect(calls(done.d.seen)).toContain(`GET /api/v1/sites/${SITE2}`);
	});

	it('hands a download to the browser without a request', async () => {
		const { d, code, ctx } = await go(['backups', 'export', 'backup_abc']);
		expect(code).toBe(EXIT.FINDING);
		expect(d.seen).toHaveLength(0);
		expect(ctx.io.stderr.join('\n')).toBe(
			`drangler: downloading a backup is not available to a key; do it in the dashboard: ${ORIGIN}/sites/${SITE}/restore-points`
		);
	});
});

describe('restore points', () => {
	it('lists saved copies and the recovery window, and says restoring is browser-only', async () => {
		const { ctx, last } = await go(
			['restore-points', 'list'],
			on(
				'GET',
				`${orgSite()}/restore-points`,
				json({
					items: [
						{
							id: 'rp_1',
							layer: 'export',
							createdAt: '2026-08-01T00:00:00.000Z',
							label: 'weekly',
							verified: false,
							moves: ['database'],
							doesNotMove: ['code']
						}
					],
					nextCursor: null,
					layers: [
						{ layer: 'pitr', windowDays: 30, moves: ['everything'], doesNotMove: [] }
					]
				})
			)
		);
		expect(last?.path).toBe(`${orgSite()}/restore-points`);
		const text = ctx.io.text();
		expect(text).toContain('weekly');
		expect(text).toContain('any moment in the last 30 days');
		expect(text).toContain('needs a fresh sign-in');
	});

	it('hands a point-in-time restore to the browser as a step-up', async () => {
		const { d, code, ctx } = await go(['restore-points', 'restore']);
		expect(code).toBe(EXIT.FINDING);
		expect(d.seen).toHaveLength(0);
		expect(ctx.io.stderr.join('\n')).toContain(
			`a point-in-time restore needs a fresh sign-in, which a key cannot give; do it in the dashboard: ${ORIGIN}/sites/${SITE}/restore-points`
		);
	});

	it('prints the handoff as one error object under --json', async () => {
		const { ctx } = await go(['restore-points', 'restore', '--json']);
		const error = ctx.io.json<{ ok: boolean; error: { code: string; message: string } }>();
		expect(error.ok).toBe(false);
		expect(error.error.code).toBe('dashboard-browser-only');
	});
});

// #endregion

// #region modules

describe('modules', () => {
	it('searches with the filters as query parameters', async () => {
		const { ctx, last } = await go(
			['modules', 'search', 'path', '--state', 'verified', '--kind', 'module'],
			on(
				'GET',
				`${orgSite()}/modules`,
				json({
					items: [
						{
							name: 'drupal/pathauto',
							label: 'Pathauto',
							kind: 'module',
							state: 'untested',
							shipping: false,
							needs: [],
							installed: null
						}
					]
				})
			)
		);
		expect(Object.fromEntries(last?.query ?? [])).toEqual({
			q: 'path',
			state: 'verified',
			kind: 'module'
		});
		expect(ctx.io.text()).toContain('drupal/pathauto');
		expect(ctx.io.text()).toContain('unknown');
	});

	it('checks a module with a POST that carries no idempotency key', async () => {
		const { last, code } = await go(
			['modules', 'check', 'drupal/pathauto'],
			on(
				'POST',
				`${orgSite()}/modules/check`,
				json({ ok: true, conflicts: [], message: 'It can be installed.' })
			)
		);
		expect(code).toBe(EXIT.OK);
		expect(last?.body).toEqual({ name: 'drupal/pathauto' });
		expect(last?.headers['idempotency-key']).toBeUndefined();
	});

	it('exits 3 and lists the conflicts when a module cannot be installed', async () => {
		const { code, ctx } = await go(
			['modules', 'check', 'drupal/pathauto'],
			on(
				'POST',
				`${orgSite()}/modules/check`,
				json({
					ok: false,
					conflicts: [
						{
							requires: 'drupal/token',
							constraint: '^1',
							installed: null,
							reason: 'missing'
						}
					],
					message: 'drupal/token is missing.'
				})
			)
		);
		expect(code).toBe(EXIT.FINDING);
		expect(ctx.io.stdout.join('\n')).toContain('drupal/token');
	});

	it.each(['install', 'enable', 'remove'] as const)(
		'%s sends the name and a key, with --yes',
		async (action) => {
			const { last } = await go(
				['modules', action, 'drupal/pathauto', '--confirm', '--yes'],
				on('POST', `${orgSite()}/modules/${action}`, started(`site.module.${action}`))
			);
			expect(last?.body).toEqual({ name: 'drupal/pathauto', confirm: true });
			expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
		}
	);

	it('leaves confirm out unless it was asked for, and refuses without --yes', async () => {
		const route = on('POST', `${orgSite()}/modules/install`, started('site.module.install'));
		expect((await go(['modules', 'install', 'drupal/x', '--yes'], route)).last?.body).toEqual({
			name: 'drupal/x'
		});
		expect((await go(['modules', 'install', 'drupal/x'], route)).code).toBe(EXIT.USAGE);
	});

	it('sets the default or admin theme and refuses another target', async () => {
		const { last } = await go(
			['modules', 'theme-default', 'drupal/olivero', '--target', 'admin', '--yes'],
			on('POST', `${orgSite()}/modules/theme-default`, started('site.theme'))
		);
		expect(last?.body).toEqual({ name: 'drupal/olivero', target: 'admin' });
		const bad = await go(['modules', 'theme-default', 'x', '--target', 'both', '--yes']);
		expect(bad.code).toBe(EXIT.USAGE);
	});

	it('shows a module dry run', async () => {
		const { d, ctx } = await go(['modules', 'remove', 'drupal/x', '--dry-run']);
		expect(d.seen).toHaveLength(0);
		expect(ctx.io.text()).toContain(`${orgSite()}/modules/remove`);
	});
});

// #endregion

// #region settings

const field = (key: string, group: string, value: unknown, over: Record<string, unknown> = {}) => ({
	key,
	label: key,
	description: null,
	group,
	widget: 'text',
	bounds: null,
	schema: { type: 'string' },
	value,
	provenance: 'default',
	danger: false,
	editable: true,
	readOnlyReason: null,
	...over
});

const settings = (etag: string | null = 'etag-1') => ({
	state: 'ready',
	source: 'live',
	stale: false,
	observedAt: '2026-08-01T00:00:00.000Z',
	reason: null,
	etag,
	groups: [
		{
			id: 'runtime',
			label: 'Runtime',
			fields: [
				field('RENDER_BUDGET_MS', 'runtime', 400, { schema: { type: 'integer' } }),
				field('SITE_WARM', 'runtime', '1'),
				field('MIRROR_LIMIT', 'runtime', 5, {
					editable: false,
					readOnlyReason: 'set at deploy'
				})
			]
		},
		{ id: 'security', label: 'Security', fields: [field('CSP_MODE', 'security', '0')] }
	],
	redirects: []
});

describe('config get and set', () => {
	const read = (etag: string | null = 'etag-1') =>
		on('GET', `${orgSite()}/settings`, json(settings(etag)));

	it('lists what the key can read and where each setting is changed', async () => {
		const { ctx, last } = await go(['config', 'get'], read());
		expect(last?.query.get('fresh')).toBeNull();
		const text = ctx.io.text();
		expect(text).toContain('RENDER_BUDGET_MS');
		expect(text).toMatch(/CSP_MODE\s+0\s+security\s+default\s+dashboard/);
		expect(text).toMatch(/SITE_WARM\s+1\s+runtime\s+default\s+here/);
	});

	it('asks the site with --fresh, and reads one setting by key', async () => {
		const { last, ctx } = await go(['config', 'get', 'SITE_WARM', '--fresh', '--json'], read());
		expect(last?.query.get('fresh')).toBe('1');
		expect(ctx.io.json<{ settings: { key: string }[] }>().settings.map((s) => s.key)).toEqual([
			'SITE_WARM'
		]);
		expect((await go(['config', 'get', 'NOPE'], read())).code).toBe(EXIT.USAGE);
	});

	it('reads fresh, then sends the etag and the values as numbers where the setting is one', async () => {
		const { d, last } = await go(
			['config', 'set', 'RENDER_BUDGET_MS=500', 'SITE_WARM=0', '--yes'],
			read(),
			on('PUT', `${orgSite()}/settings`, started('site.config'))
		);
		expect(d.seen.find((s) => s.path.endsWith('/settings'))?.query.get('fresh')).toBe('1');
		expect(last?.body).toEqual({
			etag: 'etag-1',
			changes: [
				{ key: 'RENDER_BUDGET_MS', value: 500 },
				{ key: 'SITE_WARM', value: '0' }
			]
		});
		expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
	});

	it('refuses a setting outside the runtime group with the dashboard link, and sends nothing', async () => {
		const { code, ctx, writes } = await go(
			['config', 'set', 'CSP_MODE=1', '--yes'],
			read(),
			on('PUT', `${orgSite()}/settings`, started('site.config'))
		);
		expect(code).toBe(EXIT.FINDING);
		expect(writes).toHaveLength(0);
		expect(ctx.io.stderr.join('\n')).toContain(
			`changing CSP_MODE (a security setting) is not available to a key; do it in the dashboard: ${ORIGIN}/sites/${SITE}/config`
		);
	});

	it.each([
		['MIRROR_LIMIT=9', /set at deploy/],
		['NOPE=1', /reports no setting NOPE/],
		['RENDER_BUDGET_MS=fast', /takes a number/],
		['RENDER_BUDGET_MS', /not KEY=VALUE/]
	])('refuses %s', async (pair, message) => {
		const { code, ctx, writes } = await go(['config', 'set', pair, '--yes'], read());
		expect(code).toBe(EXIT.USAGE);
		expect(everything(ctx)).toMatch(message);
		expect(writes).toHaveLength(0);
	});

	it('stops when the site has not reported an etag', async () => {
		const { code, writes } = await go(
			['config', 'set', 'SITE_WARM=0', '--yes'],
			read(null),
			on('PUT', `${orgSite()}/settings`, started('site.config'))
		);
		expect(code).toBe(EXIT.FAILED);
		expect(writes).toHaveLength(0);
	});

	it('needs --yes and shows the request under --dry-run without reading the site', async () => {
		expect((await go(['config', 'set', 'SITE_WARM=0'], read())).code).toBe(EXIT.USAGE);
		const { d } = await go(['config', 'set', 'SITE_WARM=0', '--dry-run'], read());
		expect(d.seen).toHaveLength(0);
	});
});

describe('config history and revert', () => {
	it('lists changes with whether each can be reverted', async () => {
		const { ctx, last } = await go(
			['config', 'history'],
			on(
				'GET',
				`${orgSite()}/settings/history`,
				json({
					items: [
						{
							id: 'chg_1',
							operationId: OP,
							key: 'SITE_WARM',
							label: 'Site warm',
							before: '1',
							after: '0',
							actor: 'a@example.test',
							status: 'applied',
							createdAt: '2026-08-01T00:00:00.000Z',
							reverted: false,
							revertable: true
						}
					],
					nextCursor: null
				})
			)
		);
		expect(last?.path).toBe(`${orgSite()}/settings/history`);
		expect(ctx.io.text()).toMatch(/chg_1\s+SITE_WARM\s+1\s+0\s+applied/);
	});

	it('reverts one change with a key', async () => {
		const { last } = await go(
			['config', 'revert', 'chg_1', '--yes'],
			on('POST', `${orgSite()}/settings/history/chg_1/revert`, started('site.config'))
		);
		expect(last?.path).toBe(`${orgSite()}/settings/history/chg_1/revert`);
		expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
	});
});

// #endregion

// #region environments, previews and remotes

const environment = (kind: string, id: string, ttlAt: number | null = null) => ({
	id,
	kind,
	name: id,
	host: `${id}.example.test`,
	status: 'ready',
	sourceBackupId: null,
	ttlAt,
	createdAt: 1_700_000_000_000
});

describe('environments and previews', () => {
	const listing = on(
		'GET',
		`${orgSite()}/environments`,
		json({
			items: [
				environment('staging', 'env_stage'),
				environment('preview', 'env_prev', 1_700_100_000_000)
			]
		})
	);

	it('lists every environment, and only the previews for previews list', async () => {
		const all = await go(['environments', 'list'], listing);
		expect(all.ctx.io.text()).toContain('env_stage');
		expect(all.ctx.io.text()).toContain('env_prev');
		const previews = await go(['previews', 'list', '--json'], listing);
		expect(
			previews.ctx.io.json<{ environments: { id: string }[] }>().environments.map((e) => e.id)
		).toEqual(['env_prev']);
	});

	it('creates a staging copy from a named backup and prints the environment id', async () => {
		const { ctx, last } = await go(
			[
				'environments',
				'create',
				'--kind',
				'staging',
				'--backup',
				'backup_abc',
				'--yes',
				'--json'
			],
			on(
				'POST',
				`${orgSite()}/environments`,
				json(
					{
						environmentId: 'env_new',
						operation: operation('planned', [], OP, { type: 'site.environment' })
					},
					202
				)
			)
		);
		expect(last?.body).toEqual({ kind: 'staging', backupId: 'backup_abc' });
		expect(ctx.io.json<{ environmentId: string }>().environmentId).toBe('env_new');
	});

	it('refuses a kind the route does not take', async () => {
		const { code } = await go(['environments', 'create', '--kind', 'preview', '--yes']);
		expect(code).toBe(EXIT.USAGE);
	});

	it('creates a preview with a time to live and bounds it', async () => {
		const route = on(
			'POST',
			`${orgSite()}/previews`,
			json(
				{
					environmentId: 'env_p',
					ttlAt: 1_700_100_000_000,
					operation: operation('planned')
				},
				202
			)
		);
		const ok = await go(['previews', 'create', '--ttl-hours', '24', '--yes'], route);
		expect(ok.last?.body).toEqual({ ttlHours: 24 });
		expect(ok.ctx.io.text()).toContain('env_p');
		expect((await go(['previews', 'create', '--ttl-hours', '337', '--yes'], route)).code).toBe(
			EXIT.USAGE
		);
		expect((await go(['previews', 'create', '--yes'], route)).last?.body).toEqual({});
	});

	it('deletes an environment or a preview through the environment route', async () => {
		const route = on(
			'DELETE',
			`${orgSite()}/environments/env_prev`,
			started('site.environment')
		);
		for (const args of [
			['previews', 'delete', 'env_prev', '--yes'],
			['environments', 'delete', 'env_prev', '--yes']
		]) {
			const { last } = await go(args, route);
			expect(last?.method).toBe('DELETE');
			expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
		}
		expect((await go(['previews', 'delete', 'env_prev'], route)).code).toBe(EXIT.USAGE);
	});
});

describe('remotes', () => {
	it('lists the attached repositories and the last pull', async () => {
		const { ctx } = await go(
			['remotes', 'list'],
			on(
				'GET',
				`${orgSite()}/remotes`,
				json({
					items: [
						{
							id: 'rem_1',
							siteId: SITE,
							connectionId: 'c',
							repo: 'acme/theme',
							branch: 'main',
							mountPath: 'themes/custom/acme',
							intervalMinutes: 60,
							lastPullStatus: 'failed',
							lastPullAt: 1_700_000_000_000,
							lastPullReason: 'conflict',
							createdAt: 1
						}
					]
				})
			)
		);
		expect(ctx.io.text()).toContain('acme/theme');
		expect(ctx.io.text()).toContain('failed 2023-11-14');
		expect(ctx.io.text()).toContain('conflict');
	});

	it('pulls a remote with a key and --yes', async () => {
		const { last } = await go(
			['remotes', 'pull', 'rem_1', '--yes'],
			on('POST', `${orgSite()}/remotes/rem_1/pull`, started('site.pull'))
		);
		expect(last?.path).toBe(`${orgSite()}/remotes/rem_1/pull`);
		expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
	});
});

// #endregion

// #region budget, usage, domains and keys

const budget = (over: Record<string, unknown> = {}) => ({
	status: 'ok',
	scope: 'site',
	siteId: SITE,
	percent: 50,
	enforcement: 'alert',
	ownerSet: true,
	allowanceViews: 1_000_000,
	dollars: null,
	viewsLowerBound: 1234,
	accounting: 'counted',
	state: 'ok',
	flags: [],
	alertsSent: [],
	enforcementFlag: 'shadow',
	overageBilled: false,
	appliesWithin: 'a few minutes',
	...over
});

describe('budget', () => {
	it('reads the site budget, and the organization budget with --org-wide', async () => {
		const read = await go(['budget', 'get'], on('GET', `${orgSite()}/budget`, json(budget())));
		expect(read.ctx.io.text()).toContain('50%');
		expect(read.ctx.io.text()).toContain('shadow (logs and alerts only)');
		const org = await go(
			['budget', 'get', '--org-wide', '--json'],
			on('GET', `/api/v1/orgs/${ORG}/budget`, json(budget({ scope: 'org', siteId: null })))
		);
		expect(org.last?.path).toBe(`/api/v1/orgs/${ORG}/budget`);
		expect(org.ctx.io.json<{ scope: string }>().scope).toBe('organization');
	});

	it('says a free organization has none', async () => {
		const { ctx } = await go(
			['budget', 'get'],
			on('GET', `${orgSite()}/budget`, json({ status: 'not_applicable' }))
		);
		expect(ctx.io.text()).toContain('no budget applies');
	});

	it('sets a budget with a PUT that carries no idempotency key', async () => {
		const { last, ctx } = await go(
			['budget', 'set', '--percent', '40', '--enforcement', 'block', '--yes'],
			on(
				'PUT',
				`${orgSite()}/budget`,
				json({ ...budget({ percent: 40, enforcement: 'block' }), changed: true })
			)
		);
		expect(last?.body).toEqual({ percent: 40, enforcement: 'block' });
		expect(last?.headers['idempotency-key']).toBeUndefined();
		expect(ctx.io.text()).toContain('site budget is 40% (block)');
	});

	it('turns the fresh sign-in a raise needs into a handoff, for a site and for the organization', async () => {
		const stepUp = problem('forbidden', 'Fresh authentication is required', 403, {
			requires: 'step-up'
		});
		const site = await go(
			['budget', 'set', '--percent', '90', '--enforcement', 'alert', '--yes'],
			on('PUT', `${orgSite()}/budget`, stepUp)
		);
		expect(site.code).toBe(EXIT.FINDING);
		expect(site.ctx.io.stderr.join('\n')).toContain(
			`this needs a fresh sign-in, which a key cannot give; do it in the dashboard: ${ORIGIN}/sites/${SITE}`
		);
		const org = await go(
			['budget', 'set', '--org-wide', '--percent', '90', '--enforcement', 'alert', '--yes'],
			on('PUT', `/api/v1/orgs/${ORG}/budget`, stepUp)
		);
		expect(org.code).toBe(EXIT.FINDING);
		expect(org.ctx.io.stderr.join('\n')).toContain(`${ORIGIN}/org/budget`);
	});

	it('needs --yes, validates its flags, and promises no idempotency key in a dry run', async () => {
		expect(
			(await go(['budget', 'set', '--percent', '40', '--enforcement', 'block'])).code
		).toBe(EXIT.USAGE);
		expect(
			(await go(['budget', 'set', '--percent', 'lots', '--enforcement', 'block', '--yes']))
				.code
		).toBe(EXIT.USAGE);
		const dry = await go([
			'budget',
			'set',
			'--percent',
			'40',
			'--enforcement',
			'block',
			'--dry-run',
			'--json'
		]);
		expect(dry.d.seen).toHaveLength(0);
		const report = dry.ctx.io.json<{
			request: { method: string; headers: Record<string, string> };
		}>();
		expect(report.request.method).toBe('PUT');
		expect(report.request.headers['idempotency-key']).toBeUndefined();
	});
});

describe('usage', () => {
	const day = {
		day: '2026-08-01',
		views: 120,
		lowerBound: 100,
		state: 'estimated',
		unaccountedHours: 0
	};
	const month = {
		views: 120,
		lowerBound: 100,
		state: 'estimated',
		closed: false,
		expectedHours: 24,
		presentHours: 24
	};

	it('reads a site for a month, printing views and not the lower bound', async () => {
		const { last, ctx } = await go(
			['usage', '--month', '2026-08'],
			on('GET', `${orgSite()}/usage`, json({ siteId: SITE, ...month, days: [day] }))
		);
		expect(last?.query.get('month')).toBe('2026-08');
		expect(ctx.io.text()).toContain('120 (estimated)');
		expect(ctx.io.text()).not.toContain('100');
	});

	it('reads the organization with --org-wide, with its sites', async () => {
		const { ctx } = await go(
			['usage', '--org-wide'],
			on(
				'GET',
				`/api/v1/orgs/${ORG}/usage`,
				json({
					month: '2026-08',
					allowance: { views: 1_000_000, pooled: true },
					total: month,
					days: [day],
					sites: [{ siteId: SITE, name: 'news', ...month, days: [] }]
				})
			)
		);
		expect(ctx.io.text()).toMatch(/news\s+120\s+estimated/);
		expect(ctx.io.text()).toContain('allowance');
	});

	it('refuses a month that is not YYYY-MM', async () => {
		expect((await go(['usage', '--month', '08-2026'])).code).toBe(EXIT.USAGE);
	});
});

describe('domains', () => {
	it('lists the domains that serve the site, and says attaching is browser-only', async () => {
		const { ctx } = await go(
			['domains', 'list'],
			on(
				'GET',
				`${orgSite()}/domain`,
				json({
					ready: true,
					enabled: true,
					attached: [{ hostname: 'news.example.edu', since: 1_700_000_000_000 }],
					attach: null
				})
			)
		);
		expect(ctx.io.text()).toContain('news.example.edu');
		expect(ctx.io.text()).toContain('need a fresh sign-in');
	});

	it.each([
		['attach', 'attaching a domain'],
		['release', 'releasing a domain']
	])('hands %s to the browser without a request', async (verb, what) => {
		const { d, code, ctx } = await go(['domains', verb, 'news.example.edu']);
		expect(code).toBe(EXIT.FINDING);
		expect(d.seen).toHaveLength(0);
		expect(ctx.io.stderr.join('\n')).toContain(
			`${what} needs a fresh sign-in, which a key cannot give; do it in the dashboard: ${ORIGIN}/sites/${SITE}/domain`
		);
	});

	it('looks a site up by name first when the handoff has only a name', async () => {
		const d = dashboard(
			on(
				'GET',
				`/api/v1/orgs/${ORG}/sites`,
				json({ items: [site(SITE2, 'docs')], nextCursor: null })
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['domains', 'attach', 'x.example.edu', '--in', 'docs'])).toBe(
			EXIT.FINDING
		);
		expect(ctx.io.stderr.join('\n')).toContain(`${ORIGIN}/sites/${SITE2}/domain`);
	});
});

describe('keys, rename and cleanup', () => {
	it('lists the keys of the organization and never a secret', async () => {
		const { ctx, last } = await go(
			['keys', 'list'],
			on(
				'GET',
				`/api/v1/orgs/${ORG}/api-keys`,
				json({
					items: [
						{
							id: 'key_1',
							name: 'drangler: laptop',
							source: 'oauth',
							prefix: 'dfk_ab12',
							scopes: ['site.read', 'org.read'],
							createdAt: '2026-08-01T00:00:00.000Z',
							lastUsedAt: null,
							expiresAt: '2026-09-01T00:00:00.000Z',
							revokedAt: null,
							delegatedReach: false
						}
					],
					nextCursor: null
				})
			)
		);
		expect(last?.path).toBe(`/api/v1/orgs/${ORG}/api-keys`);
		expect(ctx.io.text()).toMatch(/key_1\s+drangler: laptop\s+oauth\s+dfk_ab12\s+2/);
	});

	it('hands key creation and revocation to the browser', async () => {
		const client = new DashboardClient({
			fetch: dashboard(
				on('POST', `/api/v1/orgs/${ORG}/api-keys`, problem('forbidden', 'x', 403))
			).fetch,
			origin: ORIGIN,
			key: KEY,
			keyFrom: 'test',
			timeoutMs: 1000,
			now: () => new Date()
		});
		await expect(
			client.post(`/api/v1/orgs/${ORG}/api-keys`, { name: 'x' })
		).rejects.toMatchObject({
			code: 'dashboard-browser-only',
			url: `${ORIGIN}/org/api-keys`
		});
	});

	it('renames with a POST that carries no idempotency key', async () => {
		const { last, ctx } = await go(
			['sites', 'rename', 'news-2'],
			on('POST', `${orgSite()}/rename`, json(site(SITE, 'news-2')))
		);
		expect(last?.body).toEqual({ name: 'news-2' });
		expect(last?.headers['idempotency-key']).toBeUndefined();
		expect(ctx.io.text()).toContain('news is now news-2');
	});

	it('cleans up a failed create with --yes and a key', async () => {
		const route = on('POST', `${orgSite()}/cleanup`, started('repair.run'));
		const { last } = await go(['sites', 'cleanup', '--yes'], route);
		expect(last?.headers['idempotency-key']).toMatch(/^drangler-/);
		expect((await go(['sites', 'cleanup'], route)).code).toBe(EXIT.USAGE);
	});
});

// #endregion

// #region refusals become handoffs

describe('an unmarked 403 on a route a key can never use', () => {
	const client = (status: number, body: unknown) =>
		new DashboardClient({
			fetch: fakeFetch(() => json(body, status)),
			origin: ORIGIN,
			key: KEY,
			keyFrom: 'test',
			timeoutMs: 1000,
			now: () => new Date()
		});
	const unmarked = { code: 'forbidden', message: 'You do not have access to this resource' };

	const SAMPLE: Record<string, string> = {
		'/backups/[^/]+/export': 'backups/backup_abc/export',
		'/restore-points/pitr': 'restore-points/pitr',
		'/domain': 'domain',
		'/domain/release': 'domain/release',
		'/domain/check': 'domain/check',
		'/delete': 'delete',
		'/adopt': 'adopt',
		'/owner-token': 'owner-token',
		'/cutover': 'cutover',
		'/cutover/approve': 'cutover/approve',
		'/cutover/choice': 'cutover/choice'
	};

	it('has a sample for every site route in the table', () => {
		const siteRoutes = BROWSER_ONLY.filter((r) => r.pattern.source.includes('site_'));
		expect(siteRoutes).toHaveLength(Object.keys(SAMPLE).length);
	});

	it.each(Object.values(SAMPLE))(
		'still says %s is for the browser, with the right page',
		async (tail) => {
			const method = tail.startsWith('backups/') ? 'GET' : 'POST';
			const path = `/api/v1/orgs/${ORG}/sites/${SITE}/${tail}`;
			const known = knownRefusal(method, path);
			expect(known).not.toBeNull();
			const error = await client(403, unmarked)
				.request(path, { method })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(DashboardRefusal);
			expect((error as DashboardRefusal).url).toBe(pageFor(ORIGIN, path));
			expect((error as DashboardRefusal).reason).toBe(known?.reason);
			expect((error as DashboardRefusal).message).toContain(known?.what);
			expect((error as DashboardRefusal).message).toContain(ORIGIN);
		}
	);

	it.each([
		['POST', `/api/v1/orgs/${ORG}/api-keys`, 'creating a key', `${ORIGIN}/org/api-keys`],
		[
			'DELETE',
			`/api/v1/orgs/${ORG}/api-keys/key_1`,
			'revoking a key',
			`${ORIGIN}/org/api-keys`
		],
		['POST', `/api/v1/orgs/${ORG}/imports`, 'importing a site', ORIGIN]
	])('knows the organization route %s %s', async (method, path, what, url) => {
		const error = await client(403, unmarked)
			.request(path, { method: method as 'POST' })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(DashboardRefusal);
		expect((error as DashboardRefusal).message).toContain(what);
		expect((error as DashboardRefusal).url).toBe(url);
	});

	it('stays a plain refusal on a route that a key can use', async () => {
		const error = await client(403, unmarked)
			.request(`${'/api/v1/orgs/' + ORG}/sites/${SITE}/backups`, { method: 'POST' })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(DashboardError);
		expect(error).not.toBeInstanceOf(DashboardRefusal);
		expect((error as DashboardError).code).toBe('dashboard-forbidden');
	});

	it('does not override a policy, entitlement or budget refusal on such a route', async () => {
		const error = await client(403, {
			...unmarked,
			details: { requires: 'policy' }
		})
			.request(`/api/v1/orgs/${ORG}/sites/${SITE}/domain`, { method: 'POST' })
			.catch((e: unknown) => e);
		expect((error as DashboardError).code).toBe('dashboard-forbidden');
		expect((error as DashboardError).message).toContain('a policy group blocks it');
	});

	it('lets a marked refusal choose the kind, and still names the action', async () => {
		const error = (await client(403, {
			...unmarked,
			details: { requires: 'session' }
		})
			.request(`/api/v1/orgs/${ORG}/sites/${SITE}/domain/check`, { method: 'POST' })
			.catch((e: unknown) => e)) as DashboardRefusal;
		expect(error.reason).toBe('session-only');
		expect(error.message).toContain('checking a domain');
	});

	it('maps each family of site routes to its own page', () => {
		const at = (tail: string) => pageFor(ORIGIN, `/api/v1/orgs/${ORG}/sites/${SITE}/${tail}`);
		expect(at('backups')).toBe(`${ORIGIN}/sites/${SITE}/restore-points`);
		expect(at('modules/install')).toBe(`${ORIGIN}/sites/${SITE}/modules`);
		expect(at('settings')).toBe(`${ORIGIN}/sites/${SITE}/config`);
		expect(at('previews')).toBe(`${ORIGIN}/sites/${SITE}/environments`);
		expect(at('modify/rollback')).toBe(`${ORIGIN}/sites/${SITE}/code-history`);
		expect(at('upgrade')).toBe(`${ORIGIN}/sites/${SITE}`);
		expect(pageFor(ORIGIN, `/api/v1/orgs/${ORG}/budget`)).toBe(`${ORIGIN}/org/budget`);
		expect(pageFor(ORIGIN, '/api/v1/me')).toBe(ORIGIN);
	});

	it('builds the handoff sentence from the topic table', () => {
		const error = handoff(ORIGIN, SITE, 'domain-attach');
		expect(error.message).toBe(
			`attaching a domain needs a fresh sign-in, which a key cannot give; do it in the dashboard: ${ORIGIN}/sites/${SITE}/domain`
		);
		expect(error.exitCode).toBe(EXIT.FINDING);
	});
});

// #endregion
