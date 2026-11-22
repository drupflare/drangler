import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLogin } from '../src/commands/dashboard-auth';
import { DashboardError } from '../src/dashboard/errors';
import {
	authorizeUrl,
	challengeOf,
	deviceName,
	discover,
	exchangeCode,
	newState,
	parseScopes,
	pkcePair,
	readCallback,
	redirectUri,
	type OAuthMetadata
} from '../src/dashboard/oauth';
import type { CommandRunner } from '../src/host/exec';
import { memoryFiles } from '../src/host/files';
import { memoryKeychain } from '../src/host/keychain';
import {
	nodeLoopback,
	type CallbackRequest,
	type LoopbackHost,
	type LoopbackListener,
	type ServerLike
} from '../src/host/loopback';
import { VERSION } from '../src/version';
import { fakeFetch, testContext, testGlobals } from './helpers';

const ORIGIN = 'https://app.example.test';
const META: OAuthMetadata = {
	authorization: `${ORIGIN}/auth/cli`,
	token: `${ORIGIN}/api/v1/auth/cli/token`,
	revocation: `${ORIGIN}/api/v1/auth/cli/revoke`
};
const KEY = 'dfk_0123456789abcdefghijklmnopqrstuvwxyz';
const CODE = 'c'.repeat(43);

const metadataBody = {
	issuer: ORIGIN,
	authorization_endpoint: META.authorization,
	token_endpoint: META.token,
	revocation_endpoint: META.revocation,
	code_challenge_methods_supported: ['S256']
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});

function request(query: Record<string, string>) {
	const replies: string[] = [];
	const req: CallbackRequest = {
		query: new URLSearchParams(query),
		reply: (outcome) => void replies.push(outcome)
	};
	return { req, replies };
}

describe('PKCE', () => {
	// RFC 7636 appendix B
	it('matches the RFC 7636 test vector', () => {
		expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
			'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		);
	});

	it('makes a 43 character verifier from 32 bytes and a challenge that matches it', () => {
		const { verifier, challenge } = pkcePair();
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(challenge).toBe(challengeOf(verifier));
	});

	it('makes a state of 32 random bytes as base64url, different each time', () => {
		const a = newState();
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(newState()).not.toBe(a);
		expect(newState(() => new Uint8Array(32))).toBe('A'.repeat(43));
	});
});

describe('the authorize URL', () => {
	it('carries every field the dashboard reads, and the redirect on 127.0.0.1', () => {
		const redirect = redirectUri(4321);
		const url = new URL(
			authorizeUrl(META, {
				redirectUri: redirect,
				state: 's',
				challenge: 'x'.repeat(43),
				scopes: ['site.read', 'org.read'],
				name: 'laptop (drangler 1.0.0)',
				organization: 'org_1'
			})
		);
		expect(`${url.origin}${url.pathname}`).toBe(META.authorization);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: 'drangler',
			response_type: 'code',
			redirect_uri: 'http://127.0.0.1:4321/callback',
			state: 's',
			code_challenge: 'x'.repeat(43),
			code_challenge_method: 'S256',
			scope: 'site.read org.read',
			name: 'laptop (drangler 1.0.0)',
			organization: 'org_1'
		});
	});

	it('leaves out the scope and organization hints when there are none', () => {
		const url = new URL(
			authorizeUrl(META, {
				redirectUri: redirectUri(1),
				state: 's',
				challenge: 'x',
				scopes: [],
				name: 'n'
			})
		);
		expect(url.searchParams.has('scope')).toBe(false);
		expect(url.searchParams.has('organization')).toBe(false);
	});

	it('names the device and cuts it to 60 characters', () => {
		expect(deviceName('laptop', '1.2.3')).toBe('laptop (drangler 1.2.3)');
		const long = deviceName('h'.repeat(200), '1.2.3');
		expect(long.length).toBe(60);
		expect(long.endsWith(' (drangler 1.2.3)')).toBe(true);
	});

	it('reads scopes from repeated flags, commas and spaces', () => {
		expect(parseScopes(['a,b', 'c d', 'a'])).toEqual(['a', 'b', 'c', 'd']);
		expect(parseScopes(undefined)).toEqual([]);
	});
});

describe('discovery', () => {
	it('reads the three endpoints', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => json(metadataBody)) });
		expect(await discover(ctx, ORIGIN, 1000)).toEqual(META);
		expect((ctx.fetch as ReturnType<typeof fakeFetch>).urls).toEqual([
			`${ORIGIN}/.well-known/oauth-authorization-server`
		]);
	});

	it('refuses an endpoint on another origin', async () => {
		const bad = { ...metadataBody, token_endpoint: 'https://evil.test/token' };
		const ctx = testContext({ fetch: fakeFetch(() => json(bad)) });
		await expect(discover(ctx, ORIGIN, 1000)).rejects.toThrow(/another origin/);
	});

	it('refuses a dashboard that does not offer S256', async () => {
		const bad = { ...metadataBody, code_challenge_methods_supported: ['plain'] };
		const ctx = testContext({ fetch: fakeFetch(() => json(bad)) });
		await expect(discover(ctx, ORIGIN, 1000)).rejects.toThrow(/S256/);
	});

	it('says so when the address is not a dashboard', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => new Response('', { status: 404 })) });
		await expect(discover(ctx, ORIGIN, 1000)).rejects.toThrow(/no sign-in metadata/);
	});
});

describe('the callback', () => {
	it('returns the code when the state matches', () => {
		const { req } = request({ code: CODE, state: 'abc' });
		expect(readCallback(req, 'abc')).toBe(CODE);
	});

	it('refuses a state mismatch and answers the browser with a failure', () => {
		const { req, replies } = request({ code: CODE, state: 'other' });
		expect(() => readCallback(req, 'abc')).toThrow(/wrong check value/);
		expect(replies).toEqual(['failed']);
	});

	it('refuses a request with no state at all', () => {
		const { req } = request({ code: CODE });
		expect(() => readCallback(req, 'abc')).toThrow(DashboardError);
	});

	it('reports access_denied as a cancelled sign-in', () => {
		const { req, replies } = request({ error: 'access_denied', state: 'abc' });
		expect(() => readCallback(req, 'abc')).toThrow(/cancelled/);
		expect(replies).toEqual(['failed']);
	});

	it('does not repeat an error value it does not recognise', () => {
		const { req } = request({ error: '<script>x</script>', state: 'abc' });
		expect(() => readCallback(req, 'abc')).toThrow(/unknown_error/);
	});

	it('checks the state before it believes an error', () => {
		const { req } = request({ error: 'access_denied', state: 'nope' });
		expect(() => readCallback(req, 'abc')).toThrow(/wrong check value/);
	});

	it('refuses a code of the wrong shape', () => {
		const { req } = request({ code: 'short', state: 'abc' });
		expect(() => readCallback(req, 'abc')).toThrow(/usable code/);
	});
});

describe('the token exchange', () => {
	const input = {
		code: CODE,
		verifier: 'v'.repeat(43),
		redirectUri: redirectUri(9),
		timeoutMs: 1000
	};
	const grant = {
		access_token: KEY,
		token_type: 'Bearer',
		expires_in: 2592000,
		scope: 'site.read org.read',
		organization_id: 'org_1'
	};

	it('posts a form with the verifier and the same redirect, and reads the grant', async () => {
		let sent: { url: string; init?: RequestInit | undefined } | undefined;
		const ctx = testContext({
			fetch: fakeFetch((url, init) => {
				sent = { url, init };
				return json(grant);
			})
		});
		const got = await exchangeCode(ctx, META, input);
		expect(got).toEqual({
			accessToken: KEY,
			expiresIn: 2592000,
			scopes: ['site.read', 'org.read'],
			organizationId: 'org_1'
		});
		expect(sent?.url).toBe(META.token);
		const body = new URLSearchParams(String(sent?.init?.body));
		expect(Object.fromEntries(body)).toEqual({
			grant_type: 'authorization_code',
			code: CODE,
			code_verifier: input.verifier,
			redirect_uri: input.redirectUri,
			client_id: 'drangler'
		});
	});

	it.each([
		['invalid_grant', /code was already used/],
		['invalid_request', /malformed/],
		['invalid_client', /does not know/],
		['unsupported_grant_type', /does not accept/]
	])('turns %s into a plain failure', async (error, text) => {
		const ctx = testContext({ fetch: fakeFetch(() => json({ error }, 400)) });
		const failure = await exchangeCode(ctx, META, input).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(DashboardError);
		expect((failure as DashboardError).message).toMatch(text);
		expect((failure as DashboardError).code).toBe('dashboard-login-failed');
	});

	it('reports a rate limit as retryable', async () => {
		const ctx = testContext({ fetch: fakeFetch(() => json({ code: 'rate_limited' }, 429)) });
		const failure = (await exchangeCode(ctx, META, input).catch(
			(e: unknown) => e
		)) as DashboardError;
		expect(failure.code).toBe('dashboard-rate-limited');
		expect(failure.retryable).toBe(true);
	});

	it('refuses an answer that is not JSON, a token that is not a key, and a bad lifetime', async () => {
		const html = testContext({
			fetch: fakeFetch(() => new Response('<html>', { status: 200 }))
		});
		await expect(exchangeCode(html, META, input)).rejects.toThrow(/not JSON/);
		const notKey = testContext({
			fetch: fakeFetch(() => json({ ...grant, access_token: 'abc' }))
		});
		await expect(exchangeCode(notKey, META, input)).rejects.toThrow(/not a key/);
		const life = testContext({ fetch: fakeFetch(() => json({ ...grant, expires_in: 0 })) });
		await expect(exchangeCode(life, META, input)).rejects.toThrow(/expires_in/);
	});

	it('does not put the key in the message when the answer is malformed', async () => {
		const ctx = testContext({
			fetch: fakeFetch(() => json({ ...grant, organization_id: 7 }))
		});
		const failure = (await exchangeCode(ctx, META, input).catch((e: unknown) => e)) as Error;
		expect(failure.message).not.toContain(KEY);
	});
});

// #region the loopback server, driven through a fake http server

function fakeServer() {
	let handler: Parameters<Parameters<typeof nodeLoopback>[0] & {}>[0] | undefined;
	const listened: [number, string][] = [];
	let closed = 0;
	const server: ServerLike = {
		once: () => server,
		off: () => server,
		listen: (port, host, ready) => {
			listened.push([port, host]);
			ready();
			return server;
		},
		address: () => ({ port: 5555 }),
		close: () => void closed++
	};
	const host = nodeLoopback((h) => {
		handler = h;
		return server;
	});
	const send = (url: string, over: { method?: string; host?: string } = {}) => {
		const out: { status: number; body: string; headers: Record<string, string> } = {
			status: 0,
			body: '',
			headers: {}
		};
		handler?.(
			{ method: over.method ?? 'GET', url, headers: { host: over.host ?? '127.0.0.1:5555' } },
			{
				writeHead: (status, headers) => {
					out.status = status;
					out.headers = headers;
				},
				end: (body) => void (out.body = body ?? '')
			}
		);
		return out;
	};
	return { host, send, listened, closed: () => closed };
}

describe('the loopback server', () => {
	afterEach(() => vi.useRealTimers());

	it('binds to 127.0.0.1 on a port the system picks, and nothing else', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		expect(fake.listened).toEqual([[0, '127.0.0.1']]);
		expect(listener.port).toBe(5555);
	});

	it('hands over the first callback and answers the browser with a plain page', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		const waiting = listener.accept(1000);
		const res = fake.send('/callback?code=abc&state=s');
		const got = await waiting;
		expect(got?.query.get('code')).toBe('abc');
		got?.reply('done');
		expect(res.status).toBe(200);
		expect(res.body).toContain('Signed in');
		expect(res.headers['cache-control']).toBe('no-store');
		expect(res.body).not.toContain('abc');
	});

	it('keeps a request that arrived before anyone asked for it', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		fake.send('/callback?code=early&state=s');
		expect((await listener.accept(1000))?.query.get('code')).toBe('early');
	});

	it('ignores a second request to the callback', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		const waiting = listener.accept(1000);
		fake.send('/callback?code=first&state=s');
		const second = fake.send('/callback?code=second&state=s');
		expect(second.status).toBe(404);
		expect((await waiting)?.query.get('code')).toBe('first');
	});

	it('answers other paths and methods with a 404 and does not count them', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		const waiting = listener.accept(1000);
		expect(fake.send('/favicon.ico').status).toBe(404);
		expect(fake.send('/callback?code=a', { method: 'POST' }).status).toBe(404);
		fake.send('/callback?code=real&state=s');
		expect((await waiting)?.query.get('code')).toBe('real');
	});

	it('refuses a request that names another host', async () => {
		const fake = fakeServer();
		const listener = await fake.host.listen();
		const waiting = listener.accept(10);
		expect(fake.send('/callback?code=a', { host: 'evil.test:5555' }).status).toBe(400);
		await expect(waiting).resolves.toBeNull();
	});

	it('gives up with null when nothing arrives in time', async () => {
		vi.useFakeTimers();
		const fake = fakeServer();
		const listener = await fake.host.listen();
		const waiting = listener.accept(300_000);
		await vi.advanceTimersByTimeAsync(300_000);
		await expect(waiting).resolves.toBeNull();
		listener.close();
		expect(fake.closed()).toBe(1);
	});
});

// #endregion

// #region the login command

function login(
	respond: (state: string, redirect: string) => Record<string, string> | null,
	over: { fetch?: ReturnType<typeof fakeFetch> } = {}
) {
	const replies: string[] = [];
	let closed = false;
	const host: LoopbackHost = {
		listen: async (): Promise<LoopbackListener> => ({
			port: 7777,
			accept: async () => {
				const printed = [...ctx.io.stderr].reverse().find((l) => l.startsWith('https://'));
				const url = new URL(printed ?? '');
				const query = respond(
					url.searchParams.get('state') ?? '',
					url.searchParams.get('redirect_uri') ?? ''
				);
				return query === null
					? null
					: { query: new URLSearchParams(query), reply: (o) => void replies.push(o) };
			},
			close: () => void (closed = true)
		})
	};
	const keychain = memoryKeychain();
	const files = memoryFiles();
	const opened: string[][] = [];
	const runner = {
		run: async (file: string, args: readonly string[]) => {
			opened.push([file, ...args]);
			return { code: 0, stdout: '', stderr: '' };
		}
	} as unknown as CommandRunner;
	let exchanged: URLSearchParams | undefined;
	const fetch =
		over.fetch ??
		fakeFetch((url, init) => {
			if (url.endsWith('/.well-known/oauth-authorization-server')) return json(metadataBody);
			if (url === META.token) {
				exchanged = new URLSearchParams(String(init?.body));
				return json({
					access_token: KEY,
					token_type: 'Bearer',
					expires_in: 2592000,
					scope: 'site.read',
					organization_id: 'org_1'
				});
			}
			return new Response('', { status: 404 });
		});
	const ctx = testContext({
		loopback: host,
		runner,
		dashboardKeychain: keychain,
		files,
		fetch,
		env: { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN }
	});
	const run = (over: Partial<Parameters<typeof runLogin>[1]> = {}) =>
		runLogin(ctx, {
			hostname: 'laptop',
			platform: 'darwin',
			globals: testGlobals({}, ctx),
			...over
		});
	return {
		ctx,
		run,
		replies,
		keychain,
		files,
		opened,
		closed: () => closed,
		exchanged: () => exchanged
	};
}

describe('drangler login in the browser', () => {
	it('opens the browser, exchanges the code with the redirect it sent, and stores the key', async () => {
		const h = login((state) => ({ code: CODE, state }));
		await h.run();
		const stored = JSON.parse(h.keychain.entries.get(ORIGIN) ?? '{}');
		expect(stored).toMatchObject({
			key: KEY,
			organization: 'org_1',
			scopes: ['site.read'],
			name: `drangler: laptop (drangler ${VERSION})`
		});
		expect(h.opened).toHaveLength(1);
		expect(h.opened[0]?.[0]).toBe('open');
		expect(h.opened[0]?.[1]).toMatch(/^https:\/\/app\.example\.test\/auth\/cli\?/);
		expect(stored.expiresAt).toBe('2026-09-13T00:00:00.000Z');
		expect(h.exchanged()?.get('redirect_uri')).toBe('http://127.0.0.1:7777/callback');
		expect(h.exchanged()?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(h.replies).toEqual(['done']);
		expect(h.closed()).toBe(true);
		expect(h.ctx.io.text()).not.toContain(KEY);
		expect(h.ctx.io.stderr.join('\n')).not.toContain(KEY);
	});

	it('asks for the default scopes when none are named, and for the named ones when they are', async () => {
		const first = login((state) => ({ code: CODE, state }));
		await first.run();
		const asked = (h: typeof first) =>
			new URL(
				[...h.ctx.io.stderr].find((l) => l.startsWith('https://')) ?? ''
			).searchParams.get('scope');
		expect(asked(first)).toContain('site.read');
		const second = login((state) => ({ code: CODE, state }));
		await second.run({ scope: ['org.read,operation.read'] });
		expect(asked(second)).toBe('org.read operation.read');
	});

	it('prints the address and opens nothing under --no-browser', async () => {
		const h = login((state) => ({ code: CODE, state }));
		await h.run({ browser: false });
		expect(h.ctx.io.stderr[0]).toMatch(/Open this address/);
		expect(h.opened).toEqual([]);
	});

	it('refuses --no-browser with --quiet, since the address would never show', async () => {
		const h = login((state) => ({ code: CODE, state }));
		await expect(
			h.run({ browser: false, globals: testGlobals({ quiet: true }, h.ctx) })
		).rejects.toThrow(/--quiet/);
	});

	it('stores nothing and says so on a state mismatch', async () => {
		const h = login(() => ({ code: CODE, state: 'forged' }));
		await expect(h.run()).rejects.toThrow(/wrong check value/);
		expect(h.keychain.entries.size).toBe(0);
		expect(h.replies).toEqual(['failed']);
		expect(h.closed()).toBe(true);
	});

	it('stores nothing when the person cancels', async () => {
		const h = login((state) => ({ error: 'access_denied', state }));
		await expect(h.run()).rejects.toThrow(/cancelled/);
		expect(h.keychain.entries.size).toBe(0);
	});

	it('times out with a retryable error and nothing stored', async () => {
		const h = login(() => null);
		const failure = (await h
			.run({ loginTimeoutMs: 5 })
			.catch((e: unknown) => e)) as DashboardError;
		expect(failure.code).toBe('dashboard-login-timeout');
		expect(failure.retryable).toBe(true);
		expect(h.keychain.entries.size).toBe(0);
		expect(h.closed()).toBe(true);
	});

	it('answers the browser with a failure when the exchange is refused', async () => {
		const h = login((state) => ({ code: CODE, state }), {
			fetch: fakeFetch((url) =>
				url.endsWith('oauth-authorization-server')
					? json(metadataBody)
					: json({ error: 'invalid_grant' }, 400)
			)
		});
		await expect(h.run()).rejects.toThrow(/invalid_grant/);
		expect(h.replies).toEqual(['failed']);
		expect(h.keychain.entries.size).toBe(0);
	});
});

// #endregion
