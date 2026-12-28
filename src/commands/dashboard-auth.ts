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
import { DashboardError, isForbidden } from '../dashboard/errors';
import {
	authorizeUrl,
	CODE_PATTERN,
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
	revokeToken,
	type OAuthMetadata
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
	/** `--code`: paste a code back instead of catching a redirect */
	code?: boolean | undefined;
	/** `--read`: ask only to read */
	read?: boolean | undefined;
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
 * stores it. Without one it runs authorization code with PKCE S256: the redirect goes to a one-shot
 * server on 127.0.0.1, or with `--code` to a dashboard page whose code is pasted back here.
 */
export async function runLogin(ctx: Context, opts: LoginOptions): Promise<void> {
	const { globals } = opts;
	const origin = dashboardOrigin(ctx, opts.dashboardUrl);
	const pasted = [opts.apiKey, ctx.env.DRUPFLARE_API_KEY].find(
		(value) => value !== undefined && value.trim() !== ''
	);
	if (pasted !== undefined && (opts.read === true || opts.code === true)) {
		throw new UsageError(
			`${opts.read === true ? '--read' : '--code'} is for a sign-in; a key given with --api-key or DRUPFLARE_API_KEY already has its permissions`
		);
	}
	if (pasted === undefined && opts.code !== true && (ctx.env.CI ?? '') !== '') {
		throw new UsageError(
			'CI has no browser to sign in with; set DRUPFLARE_API_KEY, or pass --api-key'
		);
	}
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
	// a 401 throws here; a 403 means the key was accepted and may not read the account
	await client.get('/api/v1/me').then(
		(body) => str(rec(body, 'me')['id'], 'me.id'),
		(e: unknown) => {
			if (!isForbidden(e)) throw e;
		}
	);

	let organization = opts.org?.trim() || null;
	if (organization === null) {
		const orgs = await listOrganizations(client).catch((e: unknown) => {
			if (!isForbidden(e)) throw e;
			return [];
		});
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
	if ((opts.browser === false || opts.code === true) && globals.quiet) {
		throw new UsageError(
			`${opts.code === true ? '--code' : '--no-browser'} prints the sign-in URL on stderr, which --quiet suppresses`
		);
	}
	const name = deviceName(opts.hostname ?? osHostname());
	const meta = await discover(accessCtx(ctx, origin), origin, globals.timeoutMs);
	const { verifier, challenge } = pkcePair();
	const state = newState();
	const authorize = (redirect: string) =>
		authorizeUrl(meta, {
			redirectUri: redirect,
			state,
			challenge,
			scopes: wantedScopes(opts, meta),
			name,
			organization: opts.org
		});

	if (opts.code === true) {
		const redirect = meta.codeRedirect;
		if (redirect === undefined) {
			throw new DashboardError(
				'dashboard-protocol',
				`${origin} does not offer code sign-in yet; use \`drangler login\` or an API key`
			);
		}
		ctx.io.err('Open this address in a browser on any machine, approve, and copy the code:');
		ctx.io.err(authorize(redirect));
		const answer = await ctx.ask('Paste the code:');
		if (answer === null) {
			throw new UsageError(
				'no terminal to paste the code into; set DRUPFLARE_API_KEY or pass --api-key'
			);
		}
		const code = answer.trim();
		if (!CODE_PATTERN.test(code)) {
			throw new UsageError('that is not a sign-in code; copy the whole code from the page');
		}
		const grant = { code, verifier, redirectUri: redirect };
		return keepGrant(ctx, origin, meta, grant, name, globals.timeoutMs);
	}

	const listener = await ctx.loopback.listen();
	try {
		const redirect = redirectUri(listener.port);
		const url = authorize(redirect);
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
		const grant = { code: readCallback(request, state), verifier, redirectUri: redirect };
		let report: LoginReport;
		try {
			report = await keepGrant(ctx, origin, meta, grant, name, globals.timeoutMs);
		} catch (e) {
			request.reply('failed');
			throw e;
		}
		request.reply('done');
		return report;
	} finally {
		listener.close();
	}
}

/** `--scope` is taken as named; the defaults, or their read half, skip what a dashboard lacks */
function wantedScopes(opts: LoginOptions, meta: OAuthMetadata): string[] {
	const named = parseScopes(opts.scope);
	const defaults =
		opts.read === true
			? DEFAULT_SCOPES.filter((s) => s.endsWith('.read'))
			: named.length === 0
				? DEFAULT_SCOPES
				: [];
	const known = defaults.filter((s) => meta.scopes === undefined || meta.scopes.includes(s));
	return [...new Set([...known, ...named])];
}

/** trades the code for a key and keeps it; a key that cannot be kept is revoked */
async function keepGrant(
	ctx: Context,
	origin: string,
	meta: OAuthMetadata,
	input: { code: string; verifier: string; redirectUri: string },
	name: string,
	timeoutMs: number
): Promise<LoginReport> {
	const grant = await exchangeCode(accessCtx(ctx, origin), meta, { ...input, timeoutMs });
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
			timeoutMs
		).catch(() => false);
		throw e;
	}
	return {
		dashboard: origin,
		via: 'oauth',
		organization: grant.organizationId,
		scopes: grant.scopes,
		expiresAt,
		name: stored.name,
		storedIn
	};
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
	account: { id: string; email: string; displayName: string | null; via: string } | null;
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
	// a key without `account.read` is still worth describing from what is stored
	const me = await client.get('/api/v1/me').then(
		(body) => rec(body, 'me'),
		(e: unknown) => {
			if (!isForbidden(e)) throw e;
			return null;
		}
	);
	const report: WhoamiReport = {
		dashboard: credential.origin,
		account:
			me === null
				? null
				: {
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
				report.account === null
					? 'not readable with this key'
					: `${report.account.email}${report.account.displayName === null ? '' : ` (${report.account.displayName})`}`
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
