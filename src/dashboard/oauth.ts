import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from '../context';
import type { CallbackRequest } from '../host/loopback';
import { CALLBACK_PATH } from '../host/loopback';
import { VERSION } from '../version';
import { DashboardError } from './errors';
import { arr, rec, str } from './shape';

export const CLIENT_ID = 'drangler';
export const WELL_KNOWN = '/.well-known/oauth-authorization-server';
export const LOGIN_TIMEOUT_MS = 5 * 60_000;
const NAME_MAX = 60;

/** the scopes `login` asks for when none are named; the person can untick any of them */
export const DEFAULT_SCOPES = [
	'account.read',
	'org.read',
	'site.read',
	'site.create',
	'site.upgrade',
	'site.rollback',
	'operation.read',
	'operation.retry',
	'site.modify',
	'site.repair.read',
	'site.repair.run',
	'site.repair.undo',
	'site.module.read',
	'site.module.install',
	'site.backup.create',
	'site.restore-point.read',
	'site.maintenance.read',
	'site.maintenance.run'
] as const;

export interface OAuthMetadata {
	authorization: string;
	token: string;
	revocation: string;
	/** every permission this dashboard can grant; absent when it does not say */
	scopes?: string[];
	/** the page that shows a code to paste, for a machine with no browser */
	codeRedirect?: string;
}

export interface TokenGrant {
	accessToken: string;
	expiresIn: number;
	scopes: string[];
	organizationId: string;
}

function base64url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64url');
}

/** RFC 7636 section 4.2: the challenge is the base64url SHA-256 of the verifier */
export function challengeOf(verifier: string): string {
	return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

export type RandomBytes = (size: number) => Uint8Array;

/** a 43 character verifier from 32 random bytes, and its S256 challenge */
export function pkcePair(random: RandomBytes = randomBytes): {
	verifier: string;
	challenge: string;
} {
	const verifier = base64url(random(32));
	return { verifier, challenge: challengeOf(verifier) };
}

export function newState(random: RandomBytes = randomBytes): string {
	return base64url(random(32));
}

/** `host (drangler 1.2.3)`, cut to the 60 characters the dashboard keeps */
export function deviceName(hostname: string, version: string = VERSION): string {
	const suffix = ` (drangler ${version})`;
	const host = hostname.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'unnamed';
	return `${host.slice(0, Math.max(1, NAME_MAX - suffix.length))}${suffix}`;
}

/** a scope list given as repeated flags, commas or spaces */
export function parseScopes(values: readonly string[] | undefined): string[] {
	const all = (values ?? []).flatMap((value) => value.split(/[\s,]+/)).filter((s) => s !== '');
	return [...new Set(all)];
}

/** one endpoint of the metadata, held to the dashboard's own origin */
function sameOrigin(origin: string, value: unknown, at: string): string {
	const text = str(value, at);
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new DashboardError(
			'dashboard-protocol',
			`the sign-in metadata has a bad URL at ${at}`
		);
	}
	if (url.origin !== origin) {
		throw new DashboardError(
			'dashboard-protocol',
			`the sign-in metadata names ${at} on another origin; drangler will not send a code there`
		);
	}
	return url.toString();
}

export async function discover(
	ctx: Pick<Context, 'fetch'>,
	origin: string,
	timeoutMs: number
): Promise<OAuthMetadata> {
	let response: Response;
	try {
		response = await ctx.fetch(`${origin}${WELL_KNOWN}`, {
			headers: { accept: 'application/json' },
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs)
		});
	} catch (e) {
		throw new DashboardError(
			'dashboard-transport',
			`could not reach ${origin} (${e instanceof Error ? e.message : String(e)})`
		);
	}
	if (!response.ok) {
		throw new DashboardError(
			'dashboard-protocol',
			`${origin} has no sign-in metadata (HTTP ${response.status}); is it a Drupflare dashboard?`,
			{ status: response.status }
		);
	}
	let doc: Record<string, unknown>;
	try {
		doc = rec(JSON.parse(await response.text()), 'metadata');
	} catch (e) {
		if (e instanceof DashboardError) throw e;
		throw new DashboardError(
			'dashboard-protocol',
			`${origin} sent sign-in metadata that is not JSON`
		);
	}
	const methods = arr(
		doc['code_challenge_methods_supported'],
		'code_challenge_methods_supported'
	);
	if (!methods.includes('S256')) {
		throw new DashboardError(
			'dashboard-protocol',
			'the dashboard does not offer PKCE with S256'
		);
	}
	return {
		authorization: sameOrigin(origin, doc['authorization_endpoint'], 'authorization_endpoint'),
		token: sameOrigin(origin, doc['token_endpoint'], 'token_endpoint'),
		revocation: sameOrigin(origin, doc['revocation_endpoint'], 'revocation_endpoint'),
		...(Array.isArray(doc['scopes_supported'])
			? { scopes: doc['scopes_supported'].filter((s): s is string => typeof s === 'string') }
			: {}),
		...(doc['cli_code_redirect_uri'] === undefined
			? {}
			: {
					codeRedirect: sameOrigin(
						origin,
						doc['cli_code_redirect_uri'],
						'cli_code_redirect_uri'
					)
				})
	};
}

export function redirectUri(port: number): string {
	return `http://127.0.0.1:${port}${CALLBACK_PATH}`;
}

export interface AuthorizeInput {
	redirectUri: string;
	state: string;
	challenge: string;
	scopes: readonly string[];
	name: string;
	/** a hint; the consent page lets the person choose */
	organization?: string | undefined;
}

export function authorizeUrl(meta: OAuthMetadata, input: AuthorizeInput): string {
	const url = new URL(meta.authorization);
	const params = url.searchParams;
	params.set('client_id', CLIENT_ID);
	params.set('response_type', 'code');
	params.set('redirect_uri', input.redirectUri);
	params.set('state', input.state);
	params.set('code_challenge', input.challenge);
	params.set('code_challenge_method', 'S256');
	if (input.scopes.length > 0) params.set('scope', input.scopes.join(' '));
	params.set('name', input.name);
	if (input.organization !== undefined) params.set('organization', input.organization);
	return url.toString();
}

function sameText(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

export const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Turns the browser's one request into a code, or the reason there is none.
 *
 * The browser is answered here for every failure and left waiting on success, so the page can say
 * what the token exchange did. The state is checked before anything else in the request is trusted.
 */
export function readCallback(request: CallbackRequest, state: string): string {
	const got = request.query.get('state');
	if (got === null || !sameText(got, state)) {
		request.reply('failed');
		throw new DashboardError(
			'dashboard-login-state',
			'the sign-in came back with the wrong check value, so drangler dropped it'
		);
	}
	const error = request.query.get('error');
	if (error !== null) {
		request.reply('failed');
		if (error === 'access_denied') {
			throw new DashboardError(
				'dashboard-login-denied',
				'you cancelled the sign-in in the browser'
			);
		}
		const label = /^[a-z_]{1,40}$/.test(error) ? error : 'unknown_error';
		throw new DashboardError('dashboard-login-failed', `the sign-in was refused (${label})`);
	}
	const code = request.query.get('code');
	if (code === null || !CODE_PATTERN.test(code)) {
		request.reply('failed');
		throw new DashboardError(
			'dashboard-login-failed',
			'the sign-in came back without a usable code'
		);
	}
	return code;
}

const GRANT_ERRORS: Record<string, string> = {
	invalid_grant:
		'the code was already used, expired after 120 seconds, or you lost a permission while approving',
	invalid_request: 'the request was malformed, or the organization has no room for another key',
	invalid_client: 'the dashboard does not know this client',
	unsupported_grant_type: 'the dashboard does not accept this grant'
};

function oauthLabel(text: string): string {
	return /^[a-z_]{1,40}$/.test(text) ? text : 'unknown_error';
}

export async function exchangeCode(
	ctx: Pick<Context, 'fetch'>,
	meta: OAuthMetadata,
	input: { code: string; verifier: string; redirectUri: string; timeoutMs: number }
): Promise<TokenGrant> {
	let response: Response;
	try {
		response = await ctx.fetch(meta.token, {
			method: 'POST',
			redirect: 'error',
			headers: {
				accept: 'application/json',
				'content-type': 'application/x-www-form-urlencoded',
				'user-agent': `drangler/${VERSION}`
			},
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code: input.code,
				code_verifier: input.verifier,
				redirect_uri: input.redirectUri,
				client_id: CLIENT_ID
			}).toString(),
			signal: AbortSignal.timeout(input.timeoutMs)
		});
	} catch (e) {
		throw new DashboardError(
			'dashboard-transport',
			`could not reach the token endpoint (${e instanceof Error ? e.message : String(e)})`
		);
	}
	const text = await response.text();
	let body: Record<string, unknown>;
	try {
		body = rec(JSON.parse(text), 'token answer');
	} catch {
		throw new DashboardError(
			'dashboard-protocol',
			`the token endpoint answered ${response.status} with something that is not JSON`
		);
	}
	if (response.status === 429) {
		throw new DashboardError(
			'dashboard-rate-limited',
			'too many sign-in attempts from this address; wait a few minutes',
			{ status: 429 }
		);
	}
	if (response.status !== 200) {
		const label =
			typeof body['error'] === 'string' ? oauthLabel(body['error']) : 'unknown_error';
		const why = GRANT_ERRORS[label];
		throw new DashboardError(
			'dashboard-login-failed',
			`the dashboard refused the sign-in (${label})${why === undefined ? '' : `: ${why}`}`,
			{ status: response.status, apiCode: label }
		);
	}
	const token = str(body['access_token'], 'access_token');
	if (!/^dfk_\S+$/.test(token) || String(body['token_type']).toLowerCase() !== 'bearer') {
		throw new DashboardError(
			'dashboard-protocol',
			'the token endpoint sent something that is not a key'
		);
	}
	const expiresIn = body['expires_in'];
	if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
		throw new DashboardError(
			'dashboard-protocol',
			'the token endpoint sent no usable expires_in'
		);
	}
	return {
		accessToken: token,
		expiresIn,
		scopes: str(body['scope'], 'scope')
			.split(/\s+/)
			.filter((s) => s !== ''),
		organizationId: str(body['organization_id'], 'organization_id')
	};
}

/** true when the dashboard answered 200; it does for any token, so this proves reach and no more */
export async function revokeToken(
	ctx: Pick<Context, 'fetch'>,
	endpoint: string,
	token: string,
	timeoutMs: number
): Promise<boolean> {
	const response = await ctx.fetch(endpoint, {
		method: 'POST',
		redirect: 'error',
		headers: {
			'content-type': 'application/x-www-form-urlencoded',
			'user-agent': `drangler/${VERSION}`
		},
		body: new URLSearchParams({ token }).toString(),
		signal: AbortSignal.timeout(timeoutMs)
	});
	await response.text();
	return response.status === 200;
}

export function revocationFallback(origin: string): string {
	return `${origin}/api/v1/auth/cli/revoke`;
}
