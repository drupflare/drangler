import { describe, expect, it } from 'vitest';
import {
	browserUrlFor,
	CONTRACT,
	DashboardClient,
	newIdempotencyKey
} from '../src/dashboard/client';
import { DashboardError, DashboardRefusal } from '../src/dashboard/errors';
import {
	isTerminal,
	parseOperation,
	waitForOperation,
	type OperationView
} from '../src/dashboard/routes';
import { fakeFetch } from './helpers';

const ORIGIN = 'https://app.example.test';
const KEY = 'dfk_0123456789abcdefghijklmnopqrstuvwxyz';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});

const failure = (code: string, message: string, details: unknown = {}) => ({
	code,
	message,
	details,
	requestId: 'req_1'
});

function client(
	fetch: ReturnType<typeof fakeFetch>,
	over: { now?: () => Date } = {}
): { client: DashboardClient; slept: number[] } {
	const slept: number[] = [];
	return {
		slept,
		client: new DashboardClient({
			fetch,
			origin: ORIGIN,
			key: KEY,
			keyFrom: 'the system keychain',
			timeoutMs: 1000,
			now: over.now ?? (() => new Date('2026-08-14T00:00:00.000Z')),
			sleep: async (ms) => void slept.push(ms)
		})
	};
}

const caught = async (promise: Promise<unknown>): Promise<DashboardError> => {
	try {
		await promise;
	} catch (e) {
		return e as DashboardError;
	}
	throw new Error('expected a failure');
};

describe('the request', () => {
	it('sends the key as a bearer token, the contract header and JSON, and only the origin', async () => {
		let seen: RequestInit | undefined;
		const fetch = fakeFetch((_url, init) => {
			seen = init;
			return json({ ok: true });
		});
		await client(fetch).client.request('/api/v1/x', {
			method: 'POST',
			body: { a: 1 },
			query: { limit: 5 },
			idempotencyKey: 'abcdefgh'
		});
		const headers = seen?.headers as Record<string, string>;
		expect(fetch.urls).toEqual([`${ORIGIN}/api/v1/x?limit=5`]);
		expect(headers['authorization']).toBe(`Bearer ${KEY}`);
		expect(headers['drupflare-contract']).toBe(CONTRACT);
		expect(headers['content-type']).toBe('application/json');
		expect(headers['idempotency-key']).toBe('abcdefgh');
		expect(seen?.body).toBe('{"a":1}');
		expect(seen?.redirect).toBe('error');
	});

	it('puts the key in a header and never in the URL', async () => {
		const fetch = fakeFetch(() => json({}));
		await client(fetch).client.get('/api/v1/me');
		expect(fetch.urls.join('')).not.toContain(KEY);
	});

	it('makes idempotency keys that the dashboard accepts', () => {
		const a = newIdempotencyKey();
		expect(a).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
		expect(newIdempotencyKey()).not.toBe(a);
	});

	it('returns null for a 204 and refuses a 200 that is not JSON', async () => {
		expect(
			await client(fakeFetch(() => new Response(null, { status: 204 }))).client.get('/x')
		).toBeNull();
		const bad = client(fakeFetch(() => new Response('<html>', { status: 200 })));
		expect((await caught(bad.client.get('/x'))).code).toBe('dashboard-protocol');
	});
});

describe('retries', () => {
	it('waits out a 429 by its Retry-After and then succeeds', async () => {
		let calls = 0;
		const fetch = fakeFetch(() =>
			++calls === 1
				? json(failure('rate_limited', 'slow down'), 429, { 'retry-after': '3' })
				: json({ ok: true })
		);
		const c = client(fetch);
		expect(await c.client.get('/x')).toEqual({ ok: true });
		expect(c.slept).toEqual([3000]);
	});

	it('reads a Retry-After that is an HTTP date', async () => {
		let calls = 0;
		const fetch = fakeFetch(() =>
			++calls === 1
				? json(failure('rate_limited', 'x'), 429, {
						'retry-after': 'Fri, 14 Aug 2026 00:00:07 GMT'
					})
				: json({})
		);
		const c = client(fetch);
		await c.client.get('/x');
		expect(c.slept).toEqual([7000]);
	});

	it('gives up after three retries with a retryable error', async () => {
		const fetch = fakeFetch(() =>
			json(failure('rate_limited', 'x'), 429, { 'retry-after': '1' })
		);
		const c = client(fetch);
		const error = await caught(c.client.get('/x'));
		expect(error.code).toBe('dashboard-rate-limited');
		expect(error.retryable).toBe(true);
		expect(fetch.urls).toHaveLength(4);
		expect(c.slept).toEqual([1000, 1000, 1000]);
	});

	it('does not wait a Retry-After longer than a minute', async () => {
		const fetch = fakeFetch(() =>
			json(failure('rate_limited', 'x'), 429, { 'retry-after': '600' })
		);
		const c = client(fetch);
		const error = await caught(c.client.get('/x'));
		expect(error.message).toContain('600 seconds');
		expect(fetch.urls).toHaveLength(1);
		expect(c.slept).toEqual([]);
	});

	it('reuses the idempotency key when a write is retried after a 429', async () => {
		const keys: (string | undefined)[] = [];
		let calls = 0;
		const fetch = fakeFetch((_url, init) => {
			keys.push((init?.headers as Record<string, string>)['idempotency-key']);
			return ++calls === 1 ? json(failure('rate_limited', 'x'), 429) : json({}, 202);
		});
		await client(fetch).client.post('/x', { a: 1 }, 'drangler-key-1');
		expect(keys).toEqual(['drangler-key-1', 'drangler-key-1']);
	});

	it.each([400, 401, 403, 404, 409, 422, 500])('does not retry a %i', async (status) => {
		const fetch = fakeFetch(() => json(failure('x', 'no'), status));
		await caught(client(fetch).client.get('/x'));
		expect(fetch.urls).toHaveLength(1);
	});

	it('retries a read that hit a network error, twice at most', async () => {
		let calls = 0;
		const fetch = fakeFetch(() => {
			if (++calls < 3) throw new TypeError('fetch failed');
			return json({ ok: true });
		});
		const c = client(fetch);
		expect(await c.client.get('/x')).toEqual({ ok: true });
		expect(c.slept).toEqual([250, 500]);
		const dead = fakeFetch(() => {
			throw new TypeError('fetch failed');
		});
		const error = await caught(client(dead).client.get('/x'));
		expect(error.code).toBe('dashboard-transport');
		expect(dead.urls).toHaveLength(3);
	});

	it('does not retry a write that hit a network error, and says it may have run', async () => {
		const fetch = fakeFetch(() => {
			throw new TypeError('socket hang up');
		});
		const error = await caught(client(fetch).client.post('/x', {}, 'drangler-key-1'));
		expect(fetch.urls).toHaveLength(1);
		expect(error.message).toContain('may or may not have run');
	});
});

describe('refusals and errors', () => {
	it('turns a step-up refusal into the browser link, with no retry', async () => {
		const fetch = fakeFetch(() =>
			json(
				failure('forbidden', 'Fresh authentication is required', { requires: 'step-up' }),
				403
			)
		);
		const error = await caught(
			client(fetch).client.post('/api/v1/orgs/org_1/sites/site_abcd1234/delete', {})
		);
		expect(error).toBeInstanceOf(DashboardRefusal);
		expect((error as DashboardRefusal).reason).toBe('step-up');
		expect(error.message).toContain(`${ORIGIN}/sites/site_abcd1234`);
		expect(error.exitCode).toBe(3);
		expect(error.retryable).toBe(false);
		expect(fetch.urls).toHaveLength(1);
	});

	it('knows a session-only refusal when the dashboard marks it', async () => {
		const fetch = fakeFetch(() => json(failure('session_only', 'no'), 403));
		const error = await caught(client(fetch).client.get('/api/v1/orgs/org_1/api-keys'));
		expect(error).toBeInstanceOf(DashboardRefusal);
		expect(error.message).toContain(`${ORIGIN}/org/api-keys`);
	});

	it('takes an unmarked 403 as a missing permission and still names the page', async () => {
		const fetch = fakeFetch(() => json(failure('forbidden', 'You do not have access'), 403));
		const error = await caught(client(fetch).client.get('/api/v1/sites/site_abcd1234'));
		expect(error).not.toBeInstanceOf(DashboardRefusal);
		expect(error.code).toBe('dashboard-forbidden');
		expect(error.message).toContain('scope');
		expect(error.message).toContain(`${ORIGIN}/sites/site_abcd1234`);
	});

	it('says to sign in again on a 401, naming where the key came from', async () => {
		const error = await caught(
			client(fakeFetch(() => json(failure('unauthenticated', 'x'), 401))).client.get('/x')
		);
		expect(error.code).toBe('dashboard-auth');
		expect(error.next).toBe('drangler login');
		expect(error.message).toContain('the system keychain');
		expect(error.message).not.toContain(KEY);
	});

	it('maps the other statuses to codes, and keeps the request id', async () => {
		const cases: [number, string][] = [
			[404, 'dashboard-not-found'],
			[400, 'dashboard-invalid'],
			[409, 'dashboard-conflict'],
			[422, 'dashboard-unprocessable'],
			[426, 'dashboard-contract'],
			[500, 'dashboard-server']
		];
		for (const [status, code] of cases) {
			const error = await caught(
				client(
					fakeFetch(() =>
						json(
							failure('x', 'because', {
								issues: [{ path: ['name'], message: 'bad' }]
							}),
							status
						)
					)
				).client.get('/x')
			);
			expect(error.code).toBe(code);
			expect(error.requestId).toBe('req_1');
		}
	});

	it('lists validation issues', async () => {
		const error = await caught(
			client(
				fakeFetch(() =>
					json(
						failure('validation', 'bad body', {
							issues: [{ path: ['name'], message: 'Required' }]
						}),
						400
					)
				)
			).client.get('/x')
		);
		expect(error.message).toContain('name: Required');
	});

	it('survives an error body that is not the envelope', async () => {
		const error = await caught(
			client(fakeFetch(() => new Response('upstream broke', { status: 502 }))).client.get(
				'/x'
			)
		);
		expect(error.code).toBe('dashboard-server');
		expect(error.retryable).toBe(true);
	});

	it('serialises for --json with the status and request id', async () => {
		const error = await caught(
			client(fakeFetch(() => json(failure('not_found', 'Not found'), 404))).client.get('/x')
		);
		expect(error.toJSON().error).toMatchObject({
			code: 'dashboard-not-found',
			status: 404,
			requestId: 'req_1'
		});
	});

	it('maps an API path to the page that owns it', () => {
		expect(browserUrlFor(ORIGIN, '/api/v1/orgs/org_1/sites/site_abcd1234/upgrade')).toBe(
			`${ORIGIN}/sites/site_abcd1234`
		);
		expect(browserUrlFor(ORIGIN, '/api/v1/orgs/org_1/sites/site_abcd1234/domain')).toBe(
			`${ORIGIN}/sites/site_abcd1234/domain`
		);
		expect(browserUrlFor(ORIGIN, '/api/v1/orgs/org_1/api-keys')).toBe(`${ORIGIN}/org/api-keys`);
		expect(browserUrlFor(ORIGIN, '/api/v1/me')).toBe(ORIGIN);
	});
});

// #region polling

const op = (status: string, steps: string[] = []): unknown => ({
	id: 'op_bbbb2222',
	orgId: 'org_1',
	type: 'site.create',
	status,
	targetIds: ['site_abcd1234'],
	steps: steps.map((state, i) => ({
		id: `s${i}`,
		name: `step ${i}`,
		state,
		error: state === 'failed' ? 'boom' : null
	})),
	finalObservation: null,
	createdAt: '2026-08-14T00:00:00.000Z',
	updatedAt: '2026-08-14T00:00:00.000Z'
});

/** a clock the sleeps advance, so a timeout is exercised without waiting */
function clock() {
	let at = Date.parse('2026-08-14T00:00:00.000Z');
	return { now: () => new Date(at), advance: (ms: number) => void (at += ms) };
}

describe('operation polling', () => {
	it.each(['succeeded', 'failed', 'rolled-back', 'cancelled'])('stops at %s', async (status) => {
		const seq = ['planned', 'running', status];
		let i = 0;
		const fetch = fakeFetch(() => json(op(seq[Math.min(i++, 2)] ?? status)));
		const c = clock();
		const slept: number[] = [];
		const final = await waitForOperation(client(fetch).client, 'org_1', 'op_bbbb2222', {
			intervalMs: 1000,
			waitMs: 60_000,
			now: c.now,
			sleep: async (ms) => {
				slept.push(ms);
				c.advance(ms);
			}
		});
		expect(final.status).toBe(status);
		expect(isTerminal(status)).toBe(true);
		expect(fetch.urls[0]).toBe(`${ORIGIN}/api/v1/orgs/org_1/operations/op_bbbb2222`);
		expect(slept).toEqual([1000, 1500]);
	});

	it('backs off to a ceiling', async () => {
		let i = 0;
		const fetch = fakeFetch(() => json(op(i++ < 8 ? 'running' : 'succeeded')));
		const c = clock();
		const slept: number[] = [];
		await waitForOperation(client(fetch).client, 'org_1', 'op_bbbb2222', {
			intervalMs: 2000,
			waitMs: 600_000,
			now: c.now,
			sleep: async (ms) => {
				slept.push(ms);
				c.advance(ms);
			}
		});
		expect(Math.max(...slept)).toBe(10_000);
		expect(slept.slice(0, 3)).toEqual([2000, 3000, 4500]);
	});

	it('times out on a running operation, names the next command and keeps the operation', async () => {
		const fetch = fakeFetch(() => json(op('running', ['running'])));
		const c = clock();
		const error = await caught(
			waitForOperation(client(fetch).client, 'org_1', 'op_bbbb2222', {
				intervalMs: 1000,
				waitMs: 5000,
				now: c.now,
				sleep: async (ms) => c.advance(ms)
			})
		);
		expect(error.code).toBe('dashboard-operation-timeout');
		expect(error.next).toBe('drangler ops watch op_bbbb2222');
		expect(error.exitCode).toBe(3);
		expect((error.report as OperationView).status).toBe('running');
	});

	it('reports a change once, not on every read', async () => {
		let i = 0;
		const fetch = fakeFetch(() => json(op(i++ < 3 ? 'running' : 'succeeded')));
		const c = clock();
		const seen: string[] = [];
		await waitForOperation(client(fetch).client, 'org_1', 'op_bbbb2222', {
			intervalMs: 0,
			waitMs: 1000,
			now: c.now,
			sleep: async () => {},
			onChange: (o) => void seen.push(o.status)
		});
		expect(seen).toEqual(['running', 'succeeded']);
	});

	it('refuses an operation answer with no status', () => {
		expect(() => parseOperation({ id: 'op_x' })).toThrow(DashboardError);
	});
});

// #endregion
