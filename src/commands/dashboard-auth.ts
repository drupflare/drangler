import { hostname as osHostname } from 'node:os';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { accessCtx } from '../dashboard/access';
import {
	assertKeyShape,
	dashboardOrigin,
	deleteStored,
	describeSource,
	readStored,
	redactKey,
	resolveCredential,
	saveStored,
	type CredentialFlags,
	type ResolvedCredential,
	type StoredCredential
} from '../dashboard/credentials';
import { DashboardError } from '../dashboard/errors';
import {
	authorizeUrl,
	DEFAULT_SCOPES,
	deviceName,
	discover,
	exchangeCode,
	LOGIN_TIMEOUT_MS,
	newState,
	parseScopes,
	pkcePair,
	readCallback,
	redirectUri,
	revocationFallback,
	revokeToken
} from '../dashboard/oauth';
import { listOrganizations, makeClient } from '../dashboard/session';
import { rec, str, strOrNull } from '../dashboard/shape';
import { UsageError } from '../errors';
import { emit, kv } from '../format';

export interface LoginOptions {
	dashboardUrl?: string | undefined;
	/** `--api-key`; `DRUPFLARE_API_KEY` does the same */
	apiKey?: string | undefined;
	/** false for `--no-browser` */
	browser?: boolean | undefined;
	scope?: string[] | undefined;
	org?: string | undefined;
	hostname?: string;
	platform?: NodeJS.Platform;
	loginTimeoutMs?: number;
	globals: GlobalOptions;
}

export interface LoginReport {
	dashboard: string;
	via: 'oauth' | 'api-key';
	organization: string | null;
	scopes: string[] | null;
	expiresAt: string | null;
	name: string | null;
	storedIn: 'keychain' | 'file';
}

function loginLines(r: LoginReport): string[] {
	return kv([
		['dashboard', r.dashboard],
		['signed in', r.via === 'oauth' ? 'in the browser' : 'with an API key'],
		['organization', r.organization ?? 'not known; pass --org to the commands'],
		['scopes', r.scopes === null ? 'not known for a pasted key' : r.scopes.join(' ')],
		['expires', r.expiresAt ?? 'not known for a pasted key'],
		['stored in', r.storedIn === 'keychain' ? 'the system keychain' : 'the global config']
	]);
}

/** the command that opens a URL in the user's browser, for this platform */
export function openerFor(platform: NodeJS.Platform, url: string): [string, string[]] {
	if (platform === 'darwin') return ['open', [url]];
	if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
	return ['xdg-open', [url]];
}

async function openBrowser(ctx: Context, platform: NodeJS.Platform, url: string): Promise<boolean> {
	const [file, args] = openerFor(platform, url);
	try {
		return (await ctx.runner.run(file, args, { timeoutMs: 10_000 })).code === 0;
	} catch {
		return false;
	}
}

/**
 * Signs in to the dashboard and keeps the key it hands back.
 *
 * With an API key (`--api-key` or `DRUPFLARE_API_KEY`) it checks the key with `GET /api/v1/me` and
 * stores it. Without one it runs the browser flow: authorization code with PKCE S256 and a redirect
 * to a one-shot server on 127.0.0.1.
 */
export async function runLogin(ctx: Context, opts: LoginOptions): Promise<void> {
	const { globals } = opts;
	const origin = dashboardOrigin(ctx, opts.dashboardUrl);
	const pasted = [opts.apiKey, ctx.env.DRUPFLARE_API_KEY].find(
		(value) => value !== undefined && value.trim() !== ''
	);
	const report =
		pasted === undefined
			? await loginWithBrowser(ctx, origin, opts)
			: await loginWithKey(ctx, origin, pasted, opts);
	emit(ctx.io, globals.json, report, () => loginLines(report));
}

async function loginWithKey(
	ctx: Context,
	origin: string,
	pasted: string,
	opts: LoginOptions
): Promise<LoginReport> {
	const key = assertKeyShape(
		pasted,
		opts.apiKey === undefined ? 'DRUPFLARE_API_KEY' : '--api-key'
	);
	const credential: ResolvedCredential = {
		key,
		organization: null,
		scopes: null,
		expiresAt: null,
		name: null,
		source: opts.apiKey === undefined ? 'env' : 'flag',
		origin
	};
	const client = makeClient(ctx, credential, opts.globals.timeoutMs);
	str(rec(await client.get('/api/v1/me'), 'me')['id'], 'me.id');

	let organization = opts.org?.trim() || null;
	if (organization === null) {
		const orgs = await listOrganizations(client);
		if (orgs.length === 1 && orgs[0] !== undefined) organization = orgs[0].id;
	}
	const stored: StoredCredential = {
		key,
		organization,
		scopes: null,
		expiresAt: null,
		name: null
	};
	return {
		dashboard: origin,
		via: 'api-key',
		organization,
		scopes: null,
		expiresAt: null,
		name: null,
		storedIn: await saveStored(ctx, origin, stored)
	};
}

async function loginWithBrowser(
	ctx: Context,
	origin: string,
	opts: LoginOptions
): Promise<LoginReport> {
	const { globals } = opts;
	if (opts.browser === false && globals.quiet) {
		throw new UsageError(
			'--no-browser prints the sign-in URL on stderr, which --quiet suppresses'
		);
	}
	const scopes = parseScopes(opts.scope);
	const wanted = scopes.length === 0 ? [...DEFAULT_SCOPES] : scopes;
	const name = deviceName(opts.hostname ?? osHostname());

	const meta = await discover(accessCtx(ctx, origin), origin, globals.timeoutMs);
	const { verifier, challenge } = pkcePair();
	const state = newState();
	const listener = await ctx.loopback.listen();
	try {
		const redirect = redirectUri(listener.port);
		const url = authorizeUrl(meta, {
			redirectUri: redirect,
			state,
			challenge,
			scopes: wanted,
			name,
			organization: opts.org
		});
		const opened =
			opts.browser !== false &&
			(await openBrowser(ctx, opts.platform ?? process.platform, url));
		ctx.io.err(
			opened
				? `Opened your browser to sign in to ${origin}. If it did not open, go to:`
				: 'Open this address in a browser to sign in:'
		);
		ctx.io.err(url);

		const request = await listener.accept(opts.loginTimeoutMs ?? LOGIN_TIMEOUT_MS);
		if (request === null) {
			throw new DashboardError(
				'dashboard-login-timeout',
				'no sign-in came back within 5 minutes; nothing was stored'
			);
		}
		const code = readCallback(request, state);
		let grant;
		try {
			grant = await exchangeCode(accessCtx(ctx, origin), meta, {
				code,
				verifier,
				redirectUri: redirect,
				timeoutMs: globals.timeoutMs
			});
		} catch (e) {
			request.reply('failed');
			throw e;
		}
		const expiresAt = new Date(ctx.now().getTime() + grant.expiresIn * 1000).toISOString();
		const stored: StoredCredential = {
			key: grant.accessToken,
			organization: grant.organizationId,
			scopes: grant.scopes,
			expiresAt,
			name: `drangler: ${name}`
		};
		let storedIn: 'keychain' | 'file';
		try {
			storedIn = await saveStored(ctx, origin, stored);
		} catch (e) {
			// the key exists on the dashboard and nowhere here, so do not leave it live
			await revokeToken(
				accessCtx(ctx, origin),
				meta.revocation,
				grant.accessToken,
				globals.timeoutMs
			).catch(() => false);
			request.reply('failed');
			throw e;
		}
		request.reply('done');
		return {
			dashboard: origin,
			via: 'oauth',
			organization: grant.organizationId,
			scopes: grant.scopes,
			expiresAt,
			name: stored.name,
			storedIn
		};
	} finally {
		listener.close();
	}
}

export interface LogoutOptions {
	dashboardUrl?: string | undefined;
	globals: GlobalOptions;
}

export interface LogoutReport {
	dashboard: string;
	loggedIn: boolean;
	revoked: boolean;
	removed: ('keychain' | 'file')[];
	notes: string[];
}

/**
 * Revokes the stored key and deletes every local copy.
 *
 * The local copies go even when the network call fails, and the report says so, because a key the
 * machine no longer holds is the outcome the person asked for.
 */
export async function runLogout(ctx: Context, opts: LogoutOptions): Promise<void> {
	const origin = dashboardOrigin(ctx, opts.dashboardUrl);
	const report: LogoutReport = {
		dashboard: origin,
		loggedIn: false,
		revoked: false,
		removed: [],
		notes: []
	};
	const stored = await readStored(ctx, origin);
	if (stored === null) {
		report.notes.push(`no stored key for ${origin}`);
	} else {
		report.loggedIn = true;
		let endpoint = revocationFallback(origin);
		try {
			endpoint = (await discover(accessCtx(ctx, origin), origin, opts.globals.timeoutMs))
				.revocation;
		} catch {
			report.notes.push(
				'the sign-in metadata could not be read; the default revoke address was used'
			);
		}
		try {
			report.revoked = await revokeToken(
				accessCtx(ctx, origin),
				endpoint,
				stored.credential.key,
				opts.globals.timeoutMs
			);
			if (!report.revoked) report.notes.push('the dashboard did not confirm the revoke');
		} catch {
			report.notes.push(
				`could not reach ${origin} to revoke the key; it stays valid until it expires or you revoke it on the API Keys page`
			);
		}
		report.removed = await deleteStored(ctx, origin);
	}
	if ((ctx.env.DRUPFLARE_API_KEY ?? '').trim() !== '') {
		report.notes.push('DRUPFLARE_API_KEY is still set in this environment');
	}
	emit(ctx.io, opts.globals.json, report, () => [
		...kv([
			['dashboard', report.dashboard],
			['revoked', report.revoked ? 'yes' : 'no'],
			['removed from', report.removed.length === 0 ? 'nowhere' : report.removed.join(' and ')]
		]),
		...report.notes.map((note) => `note: ${note}`)
	]);
}

export interface WhoamiOptions extends CredentialFlags {
	org?: string | undefined;
	globals: GlobalOptions;
}

export interface WhoamiReport {
	dashboard: string;
	account: { id: string; email: string; displayName: string | null; via: string };
	organization: string | null;
	key: {
		prefix: string;
		name: string | null;
		scopes: string[] | null;
		expiresAt: string | null;
		from: string;
	};
}

export async function runWhoami(ctx: Context, opts: WhoamiOptions): Promise<void> {
	const credential = await resolveCredential(ctx, opts);
	const client = makeClient(ctx, credential, opts.globals.timeoutMs);
	const me = rec(await client.get('/api/v1/me'), 'me');
	const report: WhoamiReport = {
		dashboard: credential.origin,
		account: {
			id: str(me['id'], 'me.id'),
			email: str(me['email'], 'me.email'),
			displayName: strOrNull(me['displayName'], 'me.displayName'),
			via: str(me['via'], 'me.via')
		},
		organization: opts.org?.trim() || credential.organization,
		key: {
			prefix: redactKey(credential.key),
			name: credential.name,
			scopes: credential.scopes,
			expiresAt: credential.expiresAt,
			from: describeSource(credential)
		}
	};
	const unknown = 'not known';
	emit(ctx.io, opts.globals.json, report, () =>
		kv([
			['dashboard', report.dashboard],
			[
				'account',
				`${report.account.email}${report.account.displayName === null ? '' : ` (${report.account.displayName})`}`
			],
			['organization', report.organization ?? unknown],
			['key', report.key.prefix],
			['key name', report.key.name ?? unknown],
			['key from', report.key.from],
			['scopes', report.key.scopes === null ? unknown : report.key.scopes.join(' ')],
			['expires', report.key.expiresAt ?? unknown]
		])
	);
}
