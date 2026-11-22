import { globalConfigPath, type DranglerConfig } from '../config/file';
import type { Context } from '../context';
import { UsageError } from '../errors';
import { KeychainUnavailable } from '../host/keychain';
import { DashboardError } from './errors';

export const DEFAULT_DASHBOARD_URL = 'https://app.drupflare.com';

export type CredentialSource = 'flag' | 'env' | 'keychain' | 'file';

/** what is kept beside the key, so `whoami` and an expiry check need no network */
export interface StoredCredential {
	key: string;
	organization: string | null;
	scopes: string[] | null;
	/** ISO time, null when the key was pasted and its expiry is not known */
	expiresAt: string | null;
	name: string | null;
}

export interface ResolvedCredential extends StoredCredential {
	source: CredentialSource;
	origin: string;
}

type GlobalFile = DranglerConfig & { dashboards?: Record<string, StoredCredential> };

const KEY_PATTERN = /^dfk_\S+$/;

export function assertKeyShape(key: string, from: string): string {
	const trimmed = key.trim();
	if (!KEY_PATTERN.test(trimmed)) {
		throw new UsageError(
			`the key from ${from} is not a Drupflare API key; those start with dfk_`
		);
	}
	return trimmed;
}

/** `dfk_ab12...`; enough to recognise a key on the keys page and not enough to use it */
export function redactKey(key: string): string {
	return key.length <= 12 ? 'dfk_...' : `${key.slice(0, 8)}...`;
}

/**
 * The dashboard origin: https only, with a loopback dashboard allowed over http for development.
 *
 * Only the origin survives. A path, query or fragment on the URL is dropped, and a user name or
 * password in it is refused, so a credential cannot ride in on a pasted link.
 */
export function normalizeDashboardUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new UsageError(
			`${raw.trim()} is not a URL; use something like ${DEFAULT_DASHBOARD_URL}`
		);
	}
	if (url.username !== '' || url.password !== '') {
		throw new UsageError('the dashboard URL must not carry a user name or password');
	}
	const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
		throw new UsageError(
			'the dashboard URL must use https; http is allowed only for 127.0.0.1 or localhost'
		);
	}
	return url.origin;
}

export function dashboardOrigin(ctx: Pick<Context, 'env'>, flag: string | undefined): string {
	const given = [flag, ctx.env.DRUPFLARE_DASHBOARD_URL].find(
		(value) => value !== undefined && value.trim() !== ''
	);
	return normalizeDashboardUrl(given ?? DEFAULT_DASHBOARD_URL);
}

function parseStored(text: unknown): StoredCredential | null {
	if (typeof text !== 'string') return null;
	try {
		return coerce(JSON.parse(text));
	} catch {
		return null;
	}
}

function coerce(value: unknown): StoredCredential | null {
	if (value === null || typeof value !== 'object') return null;
	const v = value as Record<string, unknown>;
	if (typeof v['key'] !== 'string' || v['key'] === '') return null;
	const text = (field: string) => (typeof v[field] === 'string' ? (v[field] as string) : null);
	return {
		key: v['key'],
		organization: text('organization'),
		scopes: Array.isArray(v['scopes'])
			? v['scopes'].filter((s): s is string => typeof s === 'string')
			: null,
		expiresAt: text('expiresAt'),
		name: text('name')
	};
}

function readGlobal(ctx: Context): GlobalFile | null {
	const path = globalConfigPath(ctx.env);
	if (!ctx.files.exists(path)) return null;
	try {
		const parsed = JSON.parse(ctx.files.readText(path)) as unknown;
		return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as GlobalFile)
			: null;
	} catch {
		return null;
	}
}

function writeGlobal(ctx: Context, config: GlobalFile): void {
	ctx.files.writeSecret(globalConfigPath(ctx.env), `${JSON.stringify(config, null, '\t')}\n`);
}

/** the stored credential for an origin, from the keychain and then the global file */
export async function readStored(
	ctx: Context,
	origin: string
): Promise<{ credential: StoredCredential; source: 'keychain' | 'file' } | null> {
	try {
		const held = parseStored(await ctx.dashboardKeychain.get(origin));
		if (held !== null) return { credential: held, source: 'keychain' };
	} catch (e) {
		if (!(e instanceof KeychainUnavailable)) throw e;
	}
	const fromFile = coerce(readGlobal(ctx)?.dashboards?.[origin]);
	return fromFile === null ? null : { credential: fromFile, source: 'file' };
}

/**
 * Stores a credential: the system keychain first, the 0600 global file when there is none.
 *
 * The project `drangler.json` is never touched, because people commit it. A stale copy in the
 * file is removed once the keychain holds the new one.
 */
export async function saveStored(
	ctx: Context,
	origin: string,
	credential: StoredCredential
): Promise<'keychain' | 'file'> {
	try {
		await ctx.dashboardKeychain.set(origin, JSON.stringify(credential));
		const file = readGlobal(ctx);
		if (file?.dashboards?.[origin] !== undefined) {
			const { [origin]: _gone, ...rest } = file.dashboards;
			writeGlobal(ctx, { ...file, dashboards: rest });
		}
		return 'keychain';
	} catch (e) {
		if (!(e instanceof KeychainUnavailable)) throw e;
		ctx.io.err(
			`drangler: system keychain unavailable (${e.message}); the key goes in the global config`
		);
	}
	const file = readGlobal(ctx) ?? {};
	writeGlobal(ctx, { ...file, dashboards: { ...file.dashboards, [origin]: credential } });
	return 'file';
}

/** removes every local copy for an origin and says where one was */
export async function deleteStored(ctx: Context, origin: string): Promise<('keychain' | 'file')[]> {
	const removed: ('keychain' | 'file')[] = [];
	try {
		if (parseStored(await ctx.dashboardKeychain.get(origin)) !== null) {
			await ctx.dashboardKeychain.delete(origin);
			removed.push('keychain');
		}
	} catch (e) {
		if (!(e instanceof KeychainUnavailable)) throw e;
	}
	const file = readGlobal(ctx);
	if (file?.dashboards?.[origin] !== undefined) {
		const { [origin]: _gone, ...rest } = file.dashboards;
		writeGlobal(ctx, { ...file, dashboards: rest });
		removed.push('file');
	}
	return removed;
}

export function isExpired(credential: StoredCredential, now: Date): boolean {
	if (credential.expiresAt === null) return false;
	const at = Date.parse(credential.expiresAt);
	return !Number.isNaN(at) && at <= now.getTime();
}

export interface CredentialFlags {
	dashboardUrl?: string | undefined;
	dashboardKey?: string | undefined;
}

/**
 * The key to use: `--dashboard-key`, then `DRUPFLARE_API_KEY`, then the keychain, then the global
 * file. A stored key that has expired stops the command with a plain instruction to sign in again.
 */
export async function resolveCredential(
	ctx: Context,
	flags: CredentialFlags
): Promise<ResolvedCredential> {
	const origin = dashboardOrigin(ctx, flags.dashboardUrl);
	const bare = (key: string, source: 'flag' | 'env'): ResolvedCredential => ({
		key: assertKeyShape(key, source === 'flag' ? '--dashboard-key' : 'DRUPFLARE_API_KEY'),
		organization: null,
		scopes: null,
		expiresAt: null,
		name: null,
		source,
		origin
	});
	if ((flags.dashboardKey ?? '').trim() !== '') return bare(flags.dashboardKey as string, 'flag');
	const env = ctx.env.DRUPFLARE_API_KEY;
	if ((env ?? '').trim() !== '') return bare(env as string, 'env');

	const stored = await readStored(ctx, origin);
	if (stored === null) {
		throw new DashboardError(
			'dashboard-no-credential',
			`not signed in to ${origin}; run \`drangler login\`, or set DRUPFLARE_API_KEY`
		);
	}
	if (isExpired(stored.credential, ctx.now())) {
		throw new DashboardError(
			'dashboard-expired',
			`the stored key for ${origin} expired on ${stored.credential.expiresAt}; sign in again`
		);
	}
	return { ...stored.credential, source: stored.source, origin };
}

export function describeSource(credential: ResolvedCredential): string {
	switch (credential.source) {
		case 'flag':
			return '--dashboard-key';
		case 'env':
			return 'DRUPFLARE_API_KEY';
		case 'keychain':
			return 'the system keychain';
		case 'file':
			return 'the global config';
	}
}
