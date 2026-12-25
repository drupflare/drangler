import { describe, expect, it } from 'vitest';
import { EXIT } from '../src/errors';
import { memoryKeychain } from '../src/host/keychain';
import { run } from '../src/run';
import { fakeFetch, testContext, type TestContext } from './helpers';

const ORIGIN = 'https://app.example.test';
const KEY = 'dfk_0123456789abcdefghijklmnopqrstuvwxyz';
const ORG = 'org_acme1234';
const SITE = 'site_aaaa1111';
const SITE2 = 'site_bbbb2222';
const OP = 'op_cccc3333';
const OP2 = 'op_dddd4444';

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problem = (code: string, message: string, status: number, details: unknown = {}) =>
	json({ code, message, details, requestId: 'req_9' }, status);

const site = (id: string, name: string, over: Record<string, unknown> = {}) => ({
	id,
	orgId: ORG,
	name,
	kind: 'drupal',
	plane: 'managed',
	state: 'active',
	primaryHostname: `${name}.example.test`,
	hostnames: [`${name}.example.test`],
	release: { current: '2026.10.3', available: '2026.11.1' },
	createdAt: '2026-08-01T00:00:00.000Z',
	updatedAt: '2026-08-02T00:00:00.000Z',
	...over
});

const operation = (status: string, steps: [string, string][] = [], id = OP, over = {}) => ({
	id,
	orgId: ORG,
	type: 'site.upgrade',
	status,
	targetIds: [SITE],
	steps: steps.map(([name, state], i) => ({
		id: `s${i}`,
		name,
		state,
		error: state === 'failed' ? 'the check failed' : null
	})),
	finalObservation:
		status === 'succeeded' ? { at: 'x', summary: 'The site is on 2026.11.1.' } : null,
	createdAt: '2026-08-14T00:00:00.000Z',
	updatedAt: '2026-08-14T00:00:01.000Z',
	...over
});

interface Seen {
	method: string;
	url: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

type Route = (seen: Seen) => Response | undefined;

/** a dashboard that answers by method and path, recording every request */
function dashboard(...routes: Route[]) {
	const seen: Seen[] = [];
	const fetch = fakeFetch((url, init) => {
		const parsed = new URL(url);
		const entry: Seen = {
			method: init?.method ?? 'GET',
			url,
			path: parsed.pathname,
			headers: init?.headers as Record<string, string>,
			body: init?.body === undefined ? undefined : JSON.parse(String(init.body))
		};
		seen.push(entry);
		for (const route of routes) {
			const answer = route(entry);
			if (answer !== undefined) return answer;
		}
		return problem('not_found', 'Not found', 404);
	});
	return { fetch, seen };
}

const on =
	(method: string, path: string | RegExp, answer: Response | ((s: Seen) => Response)): Route =>
	(s) =>
		s.method === method && (typeof path === 'string' ? s.path === path : path.test(s.path))
			? typeof answer === 'function'
				? answer(s)
				: answer.clone()
			: undefined;

function context(fetch: ReturnType<typeof fakeFetch>): TestContext {
	return testContext({
		dashboardKeychain: memoryKeychain({
			[ORIGIN]: JSON.stringify({
				key: KEY,
				organization: ORG,
				scopes: ['site.read'],
				expiresAt: '2026-12-01T00:00:00.000Z',
				name: 'drangler: laptop'
			})
		}),
		env: { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN },
		fetch
	});
}

const everything = (ctx: TestContext) => [...ctx.io.stdout, ...ctx.io.stderr].join('\n');

describe('sites list and info', () => {
	const list = on('GET', `/api/v1/orgs/${ORG}/sites`, (s) =>
		new URL(s.url).searchParams.get('cursor') === null
			? json({ items: [site(SITE, 'news')], nextCursor: 'next' })
			: json({ items: [site(SITE2, 'docs', { state: 'suspended' })], nextCursor: null })
	);

	it('follows every page and prints a table', async () => {
		const d = dashboard(list);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'list'])).toBe(EXIT.OK);
		expect(d.seen).toHaveLength(2);
		const text = ctx.io.text();
		expect(text).toContain(SITE);
		expect(text).toContain(SITE2);
		expect(text).toContain('suspended');
	});

	it('prints the organization and the sites as one JSON object, and honours --limit', async () => {
		const ctx = context(dashboard(list).fetch);
		await run(ctx, ['sites', 'list', '--json', '--limit', '1']);
		const report = ctx.io.json<{ organization: string; sites: { id: string }[] }>();
		expect(report.organization).toBe(ORG);
		expect(report.sites.map((s) => s.id)).toEqual([SITE]);
	});

	it('shows a site by id from the site route', async () => {
		const d = dashboard(on('GET', `/api/v1/sites/${SITE}`, json(site(SITE, 'news'))));
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'info', SITE])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('news.example.test');
		expect(ctx.io.text()).toContain(`${ORIGIN}/sites/${SITE}`);
	});

	it('finds a site by name through the list, without a second read', async () => {
		const d = dashboard(list);
		const ctx = context(d.fetch);
		await run(ctx, ['sites', 'info', 'docs', '--json']);
		expect(ctx.io.json<{ site: { id: string } }>().site.id).toBe(SITE2);
		expect(d.seen.every((s) => s.path.endsWith('/sites'))).toBe(true);
	});

	it('stops on a name that two sites share and lists the ids', async () => {
		const d = dashboard(
			on(
				'GET',
				`/api/v1/orgs/${ORG}/sites`,
				json({ items: [site(SITE, 'news'), site(SITE2, 'news')], nextCursor: null })
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'info', 'news'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain(SITE2);
	});

	it('reports an unknown name as bad input', async () => {
		const ctx = context(dashboard(list).fetch);
		expect(await run(ctx, ['sites', 'info', 'nothing'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain('no site named nothing');
	});

	it('names the field when the dashboard answers in a shape drangler does not know', async () => {
		const bad = { ...site(SITE, 'news'), release: undefined };
		const ctx = context(dashboard(on('GET', `/api/v1/sites/${SITE}`, json(bad))).fetch);
		expect(await run(ctx, ['sites', 'info', SITE])).toBe(EXIT.FAILED);
		expect(ctx.io.stderr.join('\n')).toContain('site.release');
	});
});

describe('sites create', () => {
	const created = on(
		'POST',
		`/api/v1/orgs/${ORG}/sites`,
		json(operation('planned', [['Create', 'pending']], OP, { type: 'site.create' }), 202)
	);

	it('posts the body with an idempotency key and names the command that follows it', async () => {
		const d = dashboard(created);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, [
				'sites',
				'create',
				'--name',
				'news',
				'--template',
				'campus',
				'--hostname-label',
				'news'
			])
		).toBe(EXIT.OK);
		const post = d.seen[0];
		expect(post?.body).toEqual({
			kind: 'drupal',
			name: 'news',
			templateEntryId: 'campus',
			hostnameLabel: 'news'
		});
		expect(post?.headers['idempotency-key']).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
		expect(ctx.io.text()).toContain(`drangler ops watch ${OP}`);
	});

	it('sends the custom host and zone as one object, and refuses one without the other', async () => {
		const d = dashboard(created);
		const ctx = context(d.fetch);
		const zone = 'a'.repeat(32);
		await run(ctx, [
			'sites',
			'create',
			'--name',
			'n',
			'--plane',
			'self-managed',
			'--connection',
			'con_1',
			'--custom-host',
			'www.example.test',
			'--zone',
			zone
		]);
		expect(d.seen[0]?.body).toMatchObject({
			plane: 'self-managed',
			connectionId: 'con_1',
			customHost: { hostname: 'www.example.test', zoneId: zone }
		});
		const lone = context(dashboard(created).fetch);
		expect(await run(lone, ['sites', 'create', '--name', 'n', '--zone', zone])).toBe(
			EXIT.USAGE
		);
	});

	it('follows the operation to the end under --wait and exits 0 on success', async () => {
		let reads = 0;
		const d = dashboard(
			created,
			on('GET', `/api/v1/orgs/${ORG}/operations/${OP}`, () =>
				json(
					++reads < 3
						? operation('running', [['Create', 'running']])
						: operation('succeeded', [['Create', 'succeeded']])
				)
			)
		);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'create', '--name', 'n', '--wait', '--interval', '0'])
		).toBe(EXIT.OK);
		expect(reads).toBe(3);
		expect(ctx.io.text()).toContain('succeeded');
		expect(ctx.io.stderr.join('\n')).toContain(`${OP}: running, Create`);
	});

	it('exits 1 on a failed operation, names the step, and offers the retry', async () => {
		const d = dashboard(
			created,
			on(
				'GET',
				`/api/v1/orgs/${ORG}/operations/${OP}`,
				json(operation('failed', [['Create', 'failed']]))
			)
		);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'create', '--name', 'n', '--wait', '--interval', '0'])
		).toBe(EXIT.FAILED);
		const err = ctx.io.stderr.join('\n');
		expect(err).toContain('failed at Create: the check failed');
		expect(err).toContain(`next: drangler ops retry ${OP}`);
	});

	it('exits 3 when --wait-timeout runs out, and the operation keeps running', async () => {
		const d = dashboard(
			created,
			on(
				'GET',
				`/api/v1/orgs/${ORG}/operations/${OP}`,
				json(operation('running', [['Create', 'running']]))
			)
		);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'create', '--name', 'n', '--wait', '--wait-timeout', '0'])
		).toBe(EXIT.FINDING);
		expect(ctx.io.stderr.join('\n')).toContain(`next: drangler ops watch ${OP}`);
	});

	it('keeps stdout to one JSON object on a failed operation, with the operation inside the error', async () => {
		const d = dashboard(
			created,
			on(
				'GET',
				`/api/v1/orgs/${ORG}/operations/${OP}`,
				json(operation('rolled-back', [['Create', 'failed']]))
			)
		);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, [
				'sites',
				'create',
				'--name',
				'n',
				'--wait',
				'--interval',
				'0',
				'--json'
			])
		).toBe(EXIT.FAILED);
		const out = ctx.io.json<{
			ok: boolean;
			error: { code: string; report: { operation: { status: string } } };
		}>();
		expect(out.ok).toBe(false);
		expect(out.error.code).toBe('dashboard-operation-failed');
		expect(out.error.report.operation.status).toBe('rolled-back');
	});

	it('sends nothing under --dry-run and prints the request', async () => {
		const d = dashboard(created);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'create', '--name', 'news', '--dry-run', '--json'])).toBe(
			EXIT.OK
		);
		expect(d.seen).toEqual([]);
		const out = ctx.io.json<{
			dryRun: boolean;
			request: { method: string; url: string; body: unknown };
		}>();
		expect(out.dryRun).toBe(true);
		expect(out.request).toMatchObject({
			method: 'POST',
			url: `${ORIGIN}/api/v1/orgs/${ORG}/sites`,
			body: { kind: 'drupal', name: 'news' }
		});
		expect(JSON.stringify(out)).not.toContain(KEY);
	});

	it('discovers the organization of a key that carries none', async () => {
		const d = dashboard(
			on(
				'GET',
				'/api/v1/me/organizations',
				json({
					items: [{ id: ORG, name: 'Acme', personal: false, role: 'developer' }],
					nextCursor: null
				})
			),
			created
		);
		const ctx = testContext({
			env: { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN, DRUPFLARE_API_KEY: KEY },
			fetch: d.fetch
		});
		expect(await run(ctx, ['sites', 'create', '--name', 'n'])).toBe(EXIT.OK);
		expect(d.seen.map((s) => s.path)).toEqual([
			'/api/v1/me/organizations',
			`/api/v1/orgs/${ORG}/sites`
		]);
	});

	it('asks for --org when a key reaches several organizations', async () => {
		const items = [ORG, 'org_other123'].map((id) => ({
			id,
			name: id,
			personal: false,
			role: 'developer'
		}));
		const ctx = testContext({
			env: { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN, DRUPFLARE_API_KEY: KEY },
			fetch: dashboard(
				on('GET', '/api/v1/me/organizations', json({ items, nextCursor: null }))
			).fetch
		});
		expect(await run(ctx, ['sites', 'create', '--name', 'n'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain('--org');
	});
});

describe('sites upgrade and rollback', () => {
	const siteByName = on(
		'GET',
		`/api/v1/orgs/${ORG}/sites`,
		json({ items: [site(SITE, 'news')], nextCursor: null })
	);
	const upgrade = on(
		'POST',
		`/api/v1/orgs/${ORG}/sites/${SITE}/upgrade`,
		json(operation('planned'), 202)
	);

	it('needs --yes, and sends nothing without it', async () => {
		const d = dashboard(siteByName, upgrade);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'upgrade', 'news'])).toBe(EXIT.USAGE);
		expect(ctx.io.stderr.join('\n')).toContain('--yes');
		expect(d.seen).toEqual([]);
	});

	it('resolves the name, posts with no body and an idempotency key under --yes', async () => {
		const d = dashboard(siteByName, upgrade);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'upgrade', 'news', '--yes'])).toBe(EXIT.OK);
		const post = d.seen.find((s) => s.method === 'POST');
		expect(post?.path).toBe(`/api/v1/orgs/${ORG}/sites/${SITE}/upgrade`);
		expect(post?.body).toBeUndefined();
		expect(post?.headers['idempotency-key']).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
	});

	it('prints the request under --dry-run without a read, and a placeholder for a name', async () => {
		const d = dashboard(siteByName, upgrade);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'upgrade', 'news', '--dry-run'])).toBe(EXIT.OK);
		expect(d.seen).toEqual([]);
		expect(ctx.io.text()).toContain(`POST ${ORIGIN}/api/v1/orgs/${ORG}/sites/{site}/upgrade`);
		const byId = context(d.fetch);
		await run(byId, ['sites', 'upgrade', SITE, '--dry-run']);
		expect(byId.io.text()).toContain(`/sites/${SITE}/upgrade`);
	});

	it('reports a site that already runs the current release as a conflict', async () => {
		const d = dashboard(
			siteByName,
			on(
				'POST',
				`/api/v1/orgs/${ORG}/sites/${SITE}/upgrade`,
				problem('conflict', 'The site already runs the current release', 409)
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'upgrade', 'news', '--yes'])).toBe(EXIT.FAILED);
		expect(ctx.io.stderr.join('\n')).toContain('already runs the current release');
		expect(d.seen.filter((s) => s.method === 'POST')).toHaveLength(1);
	});

	const check = (allowed: boolean) =>
		on('GET', `/api/v1/orgs/${ORG}/sites/${SITE}/rollback-check`, (s) => {
			expect(new URL(s.url).searchParams.get('release')).toBe('2026.9.1');
			return json({
				siteId: SITE,
				release: '2026.9.1',
				allowed,
				reason: allowed ? null : 'the current release changed how the site stores data',
				offers: allowed ? [] : ['restore-data-with-code', 'fix-forward']
			});
		});
	const rollback = on(
		'POST',
		`/api/v1/orgs/${ORG}/sites/${SITE}/rollback`,
		json(operation('planned', [], OP, { type: 'site.rollback' }), 202)
	);

	it('stops with exit 3 and the options when the check says the code cannot go back alone', async () => {
		const d = dashboard(siteByName, check(false), rollback);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'rollback', 'news', '--release', '2026.9.1', '--yes'])
		).toBe(EXIT.FINDING);
		const err = ctx.io.stderr.join('\n');
		expect(err).toContain('changed how the site stores data');
		expect(err).toContain('restore-data-with-code');
		expect(d.seen.some((s) => s.method === 'POST')).toBe(false);
	});

	it('needs --yes even after the check passes', async () => {
		const d = dashboard(siteByName, check(true), rollback);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'rollback', 'news', '--release', '2026.9.1'])).toBe(
			EXIT.USAGE
		);
		expect(d.seen.some((s) => s.method === 'POST')).toBe(false);
	});

	it('posts the release under --yes', async () => {
		const d = dashboard(siteByName, check(true), rollback);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'rollback', 'news', '--release', '2026.9.1', '--yes'])
		).toBe(EXIT.OK);
		expect(d.seen.find((s) => s.method === 'POST')?.body).toEqual({ release: '2026.9.1' });
	});

	it('requires --release, and prints the request under --dry-run with no network', async () => {
		const d = dashboard(siteByName, check(true), rollback);
		expect(await run(context(d.fetch), ['sites', 'rollback', 'news'])).toBe(EXIT.USAGE);
		const ctx = context(d.fetch);
		expect(
			await run(ctx, ['sites', 'rollback', SITE, '--release', '2026.9.1', '--dry-run'])
		).toBe(EXIT.OK);
		expect(d.seen).toEqual([]);
		expect(ctx.io.text()).toContain('{"release":"2026.9.1"}');
	});
});

describe('sites health', () => {
	const health = (status: string, reason: string | null = null) =>
		on(
			'GET',
			`/api/v1/orgs/${ORG}/sites/${SITE}/health`,
			json({
				status,
				level: 'live',
				reachable: status !== 'unreachable',
				reason,
				step: null,
				nodes: [
					{
						id: 'n',
						source: 'reconcile',
						level: 'live',
						state: 'ok',
						title: 'Database',
						detail: '',
						handle: null,
						history: [],
						guidance: null,
						children: []
					}
				],
				readiness: { level: 'live', missing: ['A backup'], checks: [] },
				observedAt: '2026-08-14T00:00:00.000Z'
			})
		);
	const byName = on(
		'GET',
		`/api/v1/orgs/${ORG}/sites`,
		json({ items: [site(SITE, 'news')], nextCursor: null })
	);

	it('exits 0 for a healthy site and shows what is missing for the next level', async () => {
		const ctx = context(dashboard(byName, health('healthy')).fetch);
		expect(await run(ctx, ['sites', 'health', 'news'])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('A backup');
		expect(ctx.io.text()).toContain('Database');
	});

	it('exits 3 for any other status, with the reason', async () => {
		const ctx = context(
			dashboard(byName, health('unreachable', 'the site did not answer')).fetch
		);
		expect(await run(ctx, ['sites', 'health', 'news'])).toBe(EXIT.FINDING);
		expect(ctx.io.stderr.join('\n')).toContain('the site did not answer');
	});

	it('keeps the health tree in the error under --json', async () => {
		const ctx = context(dashboard(byName, health('attention')).fetch);
		await run(ctx, ['sites', 'health', 'news', '--json']);
		expect(
			ctx.io.json<{ error: { report: { health: { status: string } } } }>().error.report.health
				.status
		).toBe('attention');
	});
});

describe('ops', () => {
	it('lists the operations of a site, resolved by name', async () => {
		const d = dashboard(
			on(
				'GET',
				`/api/v1/orgs/${ORG}/sites`,
				json({ items: [site(SITE, 'news')], nextCursor: null })
			),
			on(
				'GET',
				`/api/v1/sites/${SITE}/operations`,
				json({
					items: [
						{ ...operation('failed'), reason: 'The check failed' },
						operation('succeeded', [], OP2)
					],
					nextCursor: null
				})
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['ops', 'list', 'news'])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain('The check failed');
		expect(ctx.io.text()).toContain(OP2);
	});

	it('watches an operation that is already over, and exits by its state', async () => {
		const done = context(
			dashboard(
				on('GET', `/api/v1/orgs/${ORG}/operations/${OP}`, json(operation('succeeded')))
			).fetch
		);
		expect(await run(done, ['ops', 'watch', OP])).toBe(EXIT.OK);
		const rolled = context(
			dashboard(
				on('GET', `/api/v1/orgs/${ORG}/operations/${OP}`, json(operation('rolled-back')))
			).fetch
		);
		expect(await run(rolled, ['ops', 'watch', OP])).toBe(EXIT.FAILED);
		expect(rolled.io.stderr.join('\n')).toContain('was rolled back');
	});

	it('retries a failed operation as a new one with its own idempotency key', async () => {
		const d = dashboard(
			on(
				'POST',
				`/api/v1/orgs/${ORG}/operations/${OP}/retry`,
				json(operation('planned', [], OP2, { retryOf: OP }), 202)
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['ops', 'retry', OP, '--yes'])).toBe(EXIT.OK);
		expect(d.seen[0]?.headers['idempotency-key']).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
		expect(ctx.io.text()).toContain(OP2);
		expect(ctx.io.text()).toContain(`retry of`);
	});

	it('explains a retry the dashboard refuses', async () => {
		const ctx = context(
			dashboard(
				on(
					'POST',
					`/api/v1/orgs/${ORG}/operations/${OP}/retry`,
					problem('unprocessable', 'Only a failed operation can be retried', 422)
				)
			).fetch
		);
		expect(await run(ctx, ['ops', 'retry', OP, '--yes'])).toBe(EXIT.FAILED);
		expect(ctx.io.stderr.join('\n')).toContain('Only a failed operation can be retried');
	});

	it('does not retry under --dry-run', async () => {
		const d = dashboard();
		const ctx = context(d.fetch);
		expect(await run(ctx, ['ops', 'retry', OP, '--dry-run'])).toBe(EXIT.OK);
		expect(d.seen).toEqual([]);
	});
});

describe('what a key cannot do', () => {
	it('sends a person to the dashboard page and exits 3, with no retry', async () => {
		const d = dashboard(
			on(
				'GET',
				`/api/v1/sites/${SITE}`,
				problem('forbidden', 'Fresh authentication is required', 403, {
					requires: 'step-up'
				})
			)
		);
		const ctx = context(d.fetch);
		expect(await run(ctx, ['sites', 'info', SITE])).toBe(EXIT.FINDING);
		expect(ctx.io.stderr.join('\n')).toContain(`${ORIGIN}/sites/${SITE}`);
		expect(d.seen).toHaveLength(1);
	});

	it('sends the same link as JSON under --json', async () => {
		const ctx = context(
			dashboard(
				on(
					'GET',
					`/api/v1/sites/${SITE}`,
					problem('forbidden', 'x', 403, { requires: 'step-up' })
				)
			).fetch
		);
		await run(ctx, ['sites', 'info', SITE, '--json']);
		const out = ctx.io.json<{ error: { code: string; message: string } }>();
		expect(out.error.code).toBe('dashboard-browser-only');
		expect(out.error.message).toContain(`${ORIGIN}/sites/${SITE}`);
	});

	it('says to sign in again when the dashboard rejects the stored key', async () => {
		const ctx = context(
			dashboard(on('GET', `/api/v1/sites/${SITE}`, problem('unauthenticated', 'x', 401)))
				.fetch
		);
		expect(await run(ctx, ['sites', 'info', SITE])).toBe(EXIT.FAILED);
		expect(ctx.io.stderr.join('\n')).toContain('next: drangler login');
	});
});

describe('secrets', () => {
	it('never reach stdout or stderr, on success, failure or --verbose', async () => {
		const d = dashboard(
			on(
				'GET',
				`/api/v1/orgs/${ORG}/sites`,
				json({ items: [site(SITE, 'news')], nextCursor: null })
			),
			on(
				'POST',
				`/api/v1/orgs/${ORG}/sites/${SITE}/upgrade`,
				problem('conflict', 'nope', 409)
			)
		);
		for (const argv of [
			['sites', 'list', '--verbose'],
			['sites', 'upgrade', 'news', '--yes', '--verbose'],
			['sites', 'upgrade', 'news', '--yes', '--json'],
			['sites', 'info', 'missing', '--verbose']
		]) {
			const ctx = context(d.fetch);
			await run(ctx, argv);
			expect(everything(ctx)).not.toContain(KEY);
		}
	});

	it('are sent as a header and never in a URL', async () => {
		const d = dashboard(
			on('GET', `/api/v1/orgs/${ORG}/sites`, json({ items: [], nextCursor: null }))
		);
		await run(context(d.fetch), ['sites', 'list']);
		expect(d.seen[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);
		expect(d.seen.map((s) => s.url).join('')).not.toContain(KEY);
	});

	it('--dashboard-key outranks the stored key', async () => {
		const other = `dfk_${'z'.repeat(36)}`;
		const d = dashboard(
			on('GET', `/api/v1/orgs/${ORG}/sites`, json({ items: [], nextCursor: null }))
		);
		await run(context(d.fetch), ['sites', 'list', '--dashboard-key', other]);
		expect(d.seen[0]?.headers['authorization']).toBe(`Bearer ${other}`);
	});
});

describe('help', () => {
	it.each([
		['login'],
		['logout'],
		['whoami'],
		['sites'],
		['sites', 'list'],
		['sites', 'info'],
		['sites', 'create'],
		['sites', 'upgrade'],
		['sites', 'rollback'],
		['sites', 'health'],
		['ops'],
		['ops', 'list'],
		['ops', 'watch'],
		['ops', 'retry']
	])('renders `drangler %s --help`', async (...path: string[]) => {
		const ctx = testContext();
		expect(await run(ctx, [...path, '--help'])).toBe(EXIT.OK);
		expect(ctx.io.text()).toContain(`Usage: drangler ${path.join(' ')}`);
	});

	it('says which commands talk to the dashboard and which talk to the site', async () => {
		const ctx = testContext();
		await run(ctx, ['sites', 'upgrade', '--help']);
		expect(ctx.io.text()).toContain('drangler site upgrade');
		expect(ctx.io.text()).toContain('your own Cloudflare account');
	});
});
