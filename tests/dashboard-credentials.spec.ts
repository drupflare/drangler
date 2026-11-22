import { describe, expect, it } from 'vitest';
import {
	DEFAULT_DASHBOARD_URL,
	dashboardOrigin,
	deleteStored,
	isExpired,
	normalizeDashboardUrl,
	readStored,
	redactKey,
	resolveCredential,
	saveStored,
	type StoredCredential
} from '../src/dashboard/credentials';
import { DashboardError } from '../src/dashboard/errors';
import { EXIT } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import {
	DASHBOARD_KEYCHAIN_SERVICE,
	memoryKeychain,
	nodeKeychain,
	unavailableKeychain
} from '../src/host/keychain';
import { run } from '../src/run';
import { fakeFetch, testContext } from './helpers';

const ORIGIN = 'https://app.example.test';
const GLOBAL = '/home/me/.config/drangler/config.json';
const key = (tag: string) => `dfk_${tag.padEnd(36, 'x')}`;

const stored = (tag: string, over: Partial<StoredCredential> = {}): StoredCredential => ({
	key: key(tag),
	organization: 'org_1',
	scopes: ['site.read'],
	expiresAt: '2026-12-01T00:00:00.000Z',
	name: 'drangler: laptop',
	...over
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ENV = { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN };

describe('the dashboard URL', () => {
	it('defaults to the hosted dashboard and keeps only the origin', () => {
		expect(dashboardOrigin({ env: {} }, undefined)).toBe(DEFAULT_DASHBOARD_URL);
		expect(normalizeDashboardUrl('https://app.example.test/some/path?x=1#y')).toBe(ORIGIN);
	});

	it('reads the flag, then the environment', () => {
		const env = { DRUPFLARE_DASHBOARD_URL: 'https://env.example.test' };
		expect(dashboardOrigin({ env }, 'https://flag.example.test')).toBe(
			'https://flag.example.test'
		);
		expect(dashboardOrigin({ env }, undefined)).toBe('https://env.example.test');
	});

	it('allows http only for a loopback dashboard', () => {
		expect(normalizeDashboardUrl('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
		expect(normalizeDashboardUrl('http://localhost:3000')).toBe('http://localhost:3000');
		expect(() => normalizeDashboardUrl('http://app.example.test')).toThrow(/https/);
	});

	it('refuses a user name, a password and a non-URL', () => {
		expect(() => normalizeDashboardUrl('https://me:secret@app.example.test')).toThrow(
			/user name/
		);
		expect(() => normalizeDashboardUrl('not a url')).toThrow(/not a URL/);
	});
});

describe('storage', () => {
	it('keeps the key and its metadata in the keychain, under the dashboard origin', async () => {
		const keychain = memoryKeychain();
		const ctx = testContext({ dashboardKeychain: keychain, files: memoryFiles(), env: ENV });
		expect(await saveStored(ctx, ORIGIN, stored('a'))).toBe('keychain');
		expect(JSON.parse(keychain.entries.get(ORIGIN) ?? '{}')).toEqual(stored('a'));
		expect(ctx.files.exists(GLOBAL)).toBe(false);
	});

	it('uses its own service name, apart from the owner token', async () => {
		const made: string[] = [];
		class AsyncEntry {
			constructor(service: string) {
				made.push(service);
			}
			async getPassword() {
				return undefined;
			}
			async setPassword() {}
			async deletePassword() {
				return false;
			}
		}
		await nodeKeychain(async () => ({ AsyncEntry }), DASHBOARD_KEYCHAIN_SERVICE).get(ORIGIN);
		expect(made).toEqual(['drupflare-dashboard']);
	});

	it('falls back to a 0600 file in the global config when there is no keychain', async () => {
		const files = memoryFiles();
		const ctx = testContext({
			dashboardKeychain: unavailableKeychain('no secret service'),
			files,
			env: ENV
		});
		expect(await saveStored(ctx, ORIGIN, stored('a'))).toBe('file');
		expect(files.secrets.has(GLOBAL)).toBe(true);
		expect(JSON.parse(files.readText(GLOBAL)).dashboards[ORIGIN]).toEqual(stored('a'));
		expect([...files.written.keys()]).toEqual([GLOBAL]);
		expect(ctx.io.stderr.join('\n')).toContain('no secret service');
		expect(ctx.io.stderr.join('\n')).not.toContain(key('a'));
	});

	it('keeps what else the global config holds', async () => {
		const files = memoryFiles({
			[GLOBAL]: JSON.stringify({ sites: { 'https://s.example': { ownerToken: 'tok' } } })
		});
		const ctx = testContext({ dashboardKeychain: unavailableKeychain('x'), files, env: ENV });
		await saveStored(ctx, ORIGIN, stored('a'));
		const config = JSON.parse(files.readText(GLOBAL));
		expect(config.sites['https://s.example'].ownerToken).toBe('tok');
		expect(config.dashboards[ORIGIN].key).toBe(key('a'));
	});

	it('drops a stale file copy once the keychain holds the new key', async () => {
		const files = memoryFiles({
			[GLOBAL]: JSON.stringify({ dashboards: { [ORIGIN]: stored('old') } })
		});
		const ctx = testContext({ dashboardKeychain: memoryKeychain(), files, env: ENV });
		await saveStored(ctx, ORIGIN, stored('new'));
		expect(JSON.parse(files.readText(GLOBAL)).dashboards).toEqual({});
		expect((await readStored(ctx, ORIGIN))?.credential.key).toBe(key('new'));
	});

	it('deletes both copies and reports where one was', async () => {
		const keychain = memoryKeychain({ [ORIGIN]: JSON.stringify(stored('a')) });
		const files = memoryFiles({
			[GLOBAL]: JSON.stringify({ dashboards: { [ORIGIN]: stored('b') } })
		});
		const ctx = testContext({ dashboardKeychain: keychain, files, env: ENV });
		expect(await deleteStored(ctx, ORIGIN)).toEqual(['keychain', 'file']);
		expect(await readStored(ctx, ORIGIN)).toBeNull();
		expect(await deleteStored(ctx, ORIGIN)).toEqual([]);
	});

	it('ignores an entry it cannot read rather than guessing at it', async () => {
		const ctx = testContext({
			dashboardKeychain: memoryKeychain({ [ORIGIN]: 'not json' }),
			files: memoryFiles(),
			env: ENV
		});
		expect(await readStored(ctx, ORIGIN)).toBeNull();
	});
});

describe('the credential chain', () => {
	const all = () =>
		testContext({
			dashboardKeychain: memoryKeychain({ [ORIGIN]: JSON.stringify(stored('keychain')) }),
			files: memoryFiles({
				[GLOBAL]: JSON.stringify({ dashboards: { [ORIGIN]: stored('file') } })
			}),
			env: { ...ENV, DRUPFLARE_API_KEY: key('env') }
		});

	it('takes the flag, then the environment, then the keychain, then the file', async () => {
		const ctx = all();
		expect(await resolveCredential(ctx, { dashboardKey: key('flag') })).toMatchObject({
			key: key('flag'),
			source: 'flag'
		});
		expect(await resolveCredential(ctx, {})).toMatchObject({ key: key('env'), source: 'env' });
		const noEnv = { ...ctx, env: ENV };
		expect(await resolveCredential(noEnv, {})).toMatchObject({
			key: key('keychain'),
			source: 'keychain',
			organization: 'org_1'
		});
		const noKeychain = { ...noEnv, dashboardKeychain: unavailableKeychain('x') };
		expect(await resolveCredential(noKeychain, {})).toMatchObject({
			key: key('file'),
			source: 'file'
		});
	});

	it('says to sign in when nothing holds a key', async () => {
		const ctx = testContext({ dashboardKeychain: memoryKeychain(), env: ENV });
		const error = (await resolveCredential(ctx, {}).catch((e: unknown) => e)) as DashboardError;
		expect(error.code).toBe('dashboard-no-credential');
		expect(error.exitCode).toBe(EXIT.USAGE);
		expect(error.next).toBe('drangler login');
	});

	it('refuses a key that is not a dashboard key without echoing it', async () => {
		const ctx = testContext({ env: ENV });
		const error = (await resolveCredential(ctx, { dashboardKey: 'abc-secret' }).catch(
			(e: unknown) => e
		)) as Error;
		expect(error.message).toContain('dfk_');
		expect(error.message).not.toContain('abc-secret');
	});

	it('stops on an expired stored key with a plain instruction, not a stack', async () => {
		const ctx = testContext({
			dashboardKeychain: memoryKeychain({
				[ORIGIN]: JSON.stringify(stored('old', { expiresAt: '2026-08-01T00:00:00.000Z' }))
			}),
			env: ENV
		});
		const error = (await resolveCredential(ctx, {}).catch((e: unknown) => e)) as DashboardError;
		expect(error.code).toBe('dashboard-expired');
		expect(error.next).toBe('drangler login');
		expect(error.exitCode).toBe(EXIT.FAILED);
		const out = testContext({
			dashboardKeychain: ctx.dashboardKeychain,
			env: ENV,
			fetch: fakeFetch(() => json({}))
		});
		expect(await run(out, ['whoami'])).toBe(EXIT.FAILED);
		expect(out.io.stderr.join('\n')).toContain('sign in again');
		expect(out.io.stderr.join('\n')).not.toContain('at ');
	});

	it('lets a key from the environment past an expired stored one', async () => {
		const ctx = testContext({
			dashboardKeychain: memoryKeychain({
				[ORIGIN]: JSON.stringify(stored('old', { expiresAt: '2026-08-01T00:00:00.000Z' }))
			}),
			env: { ...ENV, DRUPFLARE_API_KEY: key('env') }
		});
		expect((await resolveCredential(ctx, {})).source).toBe('env');
	});

	it('tells an expired key from a live one and from one with no known expiry', () => {
		const now = new Date('2026-08-14T00:00:00.000Z');
		expect(isExpired(stored('a', { expiresAt: '2026-08-13T00:00:00.000Z' }), now)).toBe(true);
		expect(isExpired(stored('a'), now)).toBe(false);
		expect(isExpired(stored('a', { expiresAt: null }), now)).toBe(false);
	});

	it('redacts a key to its prefix', () => {
		expect(redactKey(key('abcd'))).toBe('dfk_abcd...');
		expect(redactKey('dfk_short')).toBe('dfk_...');
	});
});

describe('drangler whoami', () => {
	const account = { id: 'usr_1', email: 'me@example.test', displayName: 'Me', via: 'key' };
	const signedIn = (over = {}) =>
		testContext({
			dashboardKeychain: memoryKeychain({ [ORIGIN]: JSON.stringify(stored('abcdef')) }),
			env: ENV,
			fetch: fakeFetch(() => json(account)),
			...over
		});

	it('shows the account, organization, key name, scopes and expiry, with the key redacted', async () => {
		const ctx = signedIn();
		expect(await run(ctx, ['whoami'])).toBe(EXIT.OK);
		const text = ctx.io.text();
		expect(text).toContain('me@example.test');
		expect(text).toContain('org_1');
		expect(text).toContain('drangler: laptop');
		expect(text).toContain('site.read');
		expect(text).toContain('2026-12-01');
		expect(text).toContain('dfk_abcd');
		expect(text).not.toContain(key('abcdef'));
	});

	it('prints one JSON object', async () => {
		const ctx = signedIn();
		await run(ctx, ['whoami', '--json']);
		expect(ctx.io.json()).toEqual({
			dashboard: ORIGIN,
			account,
			organization: 'org_1',
			key: {
				prefix: 'dfk_abcd...',
				name: 'drangler: laptop',
				scopes: ['site.read'],
				expiresAt: '2026-12-01T00:00:00.000Z',
				from: 'the system keychain'
			}
		});
	});

	it('never puts the key in verbose output, which logs the method and URL only', async () => {
		const ctx = signedIn();
		await run(ctx, ['whoami', '--verbose']);
		const everything = [...ctx.io.stdout, ...ctx.io.stderr].join('\n');
		expect(everything).toContain('> GET https://app.example.test/api/v1/me');
		expect(everything).not.toContain(key('abcdef'));
	});
});

describe('drangler login --api-key', () => {
	const meBody = { id: 'usr_1', email: 'me@example.test', displayName: null, via: 'key' };
	const handler = (orgs: { id: string; name: string; role: string }[]) =>
		fakeFetch((url) =>
			url.endsWith('/api/v1/me') ? json(meBody) : json({ items: orgs, nextCursor: null })
		);

	it('checks the key with /api/v1/me, learns the organization, and stores it', async () => {
		const keychain = memoryKeychain();
		const fetch = handler([{ id: 'org_9', name: 'Acme', role: 'developer' }]);
		const ctx = testContext({ dashboardKeychain: keychain, env: ENV, fetch });
		expect(await run(ctx, ['login', '--api-key', key('pasted'), '--json'])).toBe(EXIT.OK);
		expect(fetch.urls[0]).toBe(`${ORIGIN}/api/v1/me`);
		expect(JSON.parse(keychain.entries.get(ORIGIN) ?? '{}')).toMatchObject({
			key: key('pasted'),
			organization: 'org_9',
			scopes: null,
			expiresAt: null
		});
		expect(ctx.io.json()).toMatchObject({
			via: 'api-key',
			storedIn: 'keychain',
			organization: 'org_9'
		});
		expect(ctx.io.text()).not.toContain(key('pasted'));
	});

	it('reads the key from DRUPFLARE_API_KEY too, and honours --org over discovery', async () => {
		const keychain = memoryKeychain();
		const ctx = testContext({
			dashboardKeychain: keychain,
			env: { ...ENV, DRUPFLARE_API_KEY: key('fromenv') },
			fetch: handler([])
		});
		await run(ctx, ['login', '--org', 'org_5']);
		expect(JSON.parse(keychain.entries.get(ORIGIN) ?? '{}').organization).toBe('org_5');
	});

	it('stores nothing when the dashboard rejects the key', async () => {
		const keychain = memoryKeychain();
		const ctx = testContext({
			dashboardKeychain: keychain,
			env: ENV,
			fetch: fakeFetch(() =>
				json({ code: 'unauthenticated', message: 'no', details: {}, requestId: 'r' }, 401)
			)
		});
		expect(await run(ctx, ['login', '--api-key', key('bad')])).toBe(EXIT.FAILED);
		expect(keychain.entries.size).toBe(0);
		expect(ctx.io.stderr.join('\n')).not.toContain(key('bad'));
	});

	it('refuses something that is not a dashboard key before sending it anywhere', async () => {
		const fetch = handler([]);
		const ctx = testContext({ dashboardKeychain: memoryKeychain(), env: ENV, fetch });
		expect(await run(ctx, ['login', '--api-key', 'nope'])).toBe(EXIT.USAGE);
		expect(fetch.urls).toEqual([]);
	});
});

describe('drangler logout', () => {
	const metadata = {
		authorization_endpoint: `${ORIGIN}/auth/cli`,
		token_endpoint: `${ORIGIN}/api/v1/auth/cli/token`,
		revocation_endpoint: `${ORIGIN}/api/v1/auth/cli/revoke`,
		code_challenge_methods_supported: ['S256']
	};

	function held() {
		const keychain = memoryKeychain({ [ORIGIN]: JSON.stringify(stored('abcdef')) });
		const files = memoryFiles({
			[GLOBAL]: JSON.stringify({ dashboards: { [ORIGIN]: stored('abcdef') } })
		});
		return { keychain, files };
	}

	it('revokes the key at the dashboard, then deletes both local copies', async () => {
		const { keychain, files } = held();
		let revoked: URLSearchParams | undefined;
		const ctx = testContext({
			dashboardKeychain: keychain,
			files,
			env: ENV,
			fetch: fakeFetch((url, init) => {
				if (url.endsWith('oauth-authorization-server')) return json(metadata);
				revoked = new URLSearchParams(String(init?.body));
				return json({});
			})
		});
		expect(await run(ctx, ['logout', '--json'])).toBe(EXIT.OK);
		expect(revoked?.get('token')).toBe(key('abcdef'));
		expect(ctx.io.json()).toMatchObject({
			loggedIn: true,
			revoked: true,
			removed: ['keychain', 'file']
		});
		expect(keychain.entries.size).toBe(0);
		expect(JSON.parse(files.readText(GLOBAL)).dashboards).toEqual({});
		expect(ctx.io.text()).not.toContain(key('abcdef'));
	});

	it('deletes the local copies even when the network call fails, and says so', async () => {
		const { keychain, files } = held();
		const ctx = testContext({
			dashboardKeychain: keychain,
			files,
			env: ENV,
			fetch: fakeFetch(() => {
				throw new TypeError('fetch failed');
			})
		});
		expect(await run(ctx, ['logout', '--json'])).toBe(EXIT.OK);
		const report = ctx.io.json<{ revoked: boolean; removed: string[]; notes: string[] }>();
		expect(report.revoked).toBe(false);
		expect(report.removed).toEqual(['keychain', 'file']);
		expect(report.notes.join(' ')).toContain('could not reach');
		expect(keychain.entries.size).toBe(0);
	});

	it('is a no-op that says so when nothing is stored', async () => {
		const ctx = testContext({
			dashboardKeychain: memoryKeychain(),
			env: ENV,
			fetch: fakeFetch(() => json({}))
		});
		expect(await run(ctx, ['logout', '--json'])).toBe(EXIT.OK);
		expect(ctx.io.json()).toMatchObject({ loggedIn: false, revoked: false });
		expect((ctx.fetch as ReturnType<typeof fakeFetch>).urls).toEqual([]);
	});
});
