/**
 * Replaces a lost owner token by proving write access to the site's Cloudflare account.
 *
 * The owner token is shown once, at the claim, and the site keeps only its hash. The protocol is
 * `@drupflare/buildsmith/site`; what lives here is what needs this machine: wrangler to write the
 * proof into the site's `CONFIG_KV` namespace, the token stores, and the refusals a user reads.
 * @module
 */

import { BuildsmithError } from '@drupflare/buildsmith/core';
import { recoverOwnerToken } from '@drupflare/buildsmith/site';
import { parseWranglerConfig } from '../cloudflare/config';
import { guardHeaders, type StoredGuard } from '../cloudflare/guard';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { AuthError, DranglerError, ProbeError, UsageError } from '../errors';
import { emit, kv } from '../format';
import { pause, siteOriginOf } from '../owner';
import {
	otherTokenHolders,
	replaceConfigToken,
	storeOwnerToken,
	type ConfigStoreResult,
	type StoreResult
} from '../owner-token';
import { numberFlag } from './site';

const BINDING = 'CONFIG_KV';

export interface RecoverTokenOptions {
	/** also write the token to the system keychain */
	store?: boolean;
	kvNamespace?: string;
	/** how long to wait for the proof to reach the site */
	wait?: string | number;
	/** the first pause between attempts; attempt n waits n times this */
	interval?: string | number;
	/** a preview folder's access-guard.json, so the proof can pass the Access app in front of the site */
	accessGuard?: string;
	/** write the token to this file instead of printing it */
	write?: string;
	globals: GlobalOptions;
}

export interface RecoverTokenReport {
	site: string;
	namespace: string | null;
	/** the KV key written; it carries a hash of the nonce, never the nonce */
	key: string | null;
	attempts: number;
	ownerToken: string | null;
	/** where the token was written when --write took it, so the report never carries it */
	written: string | null;
	stored: StoreResult | 'not requested';
	/** what --store did to the global config's entry for this site */
	storedConfig: ConfigStoreResult | 'not requested';
	/** where a token that no longer works is still held, after this run; empty when none is */
	stale: string[];
	error: string | null;
	notes: string[];
}

/** Writes the proof, presents it, and prints the token. */
export async function runRecoverToken(
	ctx: Context,
	target: string | undefined,
	opts: RecoverTokenOptions
): Promise<void> {
	const { globals } = opts;
	const origin = siteOriginOf(globals, target);
	const url = new URL(origin);
	if (url.protocol !== 'https:') {
		throw new UsageError(
			`${origin} is not https; the owner token comes back in the response, and a local \`wrangler dev\` site has no remote KV to prove against`
		);
	}
	const waitMs = numberFlag(opts.wait, 75_000, '--wait');
	const intervalMs = numberFlag(opts.interval, 5_000, '--interval');

	const report: RecoverTokenReport = {
		site: origin,
		namespace: null,
		key: null,
		attempts: 0,
		ownerToken: null,
		written: null,
		stored: 'not requested',
		storedConfig: 'not requested',
		stale: [],
		error: null,
		notes: []
	};

	const env = accountEnv(ctx, globals);
	report.namespace = await findNamespace(ctx, opts.kvNamespace, env);

	if (globals.dryRun) {
		report.notes.push(
			'dry run: nothing was written and nothing was sent',
			'a real run rotates the owner token, so the one every other holder has stops working'
		);
		emit(ctx.io, globals.json, report, () => render(report));
		return;
	}

	const headers =
		opts.accessGuard === undefined
			? {}
			: guardHeaders(JSON.parse(ctx.files.readText(opts.accessGuard)) as StoredGuard);
	const send = ((input: string, init?: RequestInit) => {
		report.attempts++;
		return ctx.fetch(input, init);
	}) as typeof fetch;

	try {
		report.ownerToken = await recoverOwnerToken(
			{ origin, fetch: send, headers, timeoutMs: globals.timeoutMs },
			{
				writeProof: async (key, value, ttlSeconds) => {
					report.key = key;
					await writeProof(ctx, env, origin, [
						`--namespace-id=${report.namespace}`,
						'--remote',
						`--ttl=${ttlSeconds}`,
						key,
						value
					]);
				},
				waitMs,
				intervalMs,
				sleep: pause,
				now: () => ctx.now().getTime()
			}
		);
	} catch (e) {
		if (!(e instanceof BuildsmithError)) throw e;
		if (typeof e.detail?.['status'] === 'number') throw refusal(origin, e);
		if (e.cause !== undefined) {
			const why = e.cause instanceof Error ? e.cause.message : String(e.cause);
			throw new ProbeError(
				`${origin}/recover-token: ${why}; if the site received the proof it already rotated the owner token, so run the command again`,
				`drangler recover-token ${origin}`
			);
		}
		report.error = `the proof did not reach ${origin} in ${report.attempts} attempts`;
		emit(ctx.io, globals.json, report, () => render(report));
		throw new DranglerError('recover-token', report.error, {
			retryable: true,
			next: `drangler recover-token ${origin}`
		});
	}

	const token = report.ownerToken!;
	if (opts.store === true) {
		report.stored = await storeOwnerToken(ctx, origin, token);
		report.storedConfig = replaceConfigToken(ctx, origin, token);
	}
	report.stale = await otherTokenHolders(
		ctx,
		origin,
		token,
		globals.config.token.origin === 'flag'
	);
	report.notes.push(
		'the owner token was rotated: the previous one no longer works, for this machine and for anything else that holds it'
	);
	if (report.stale.length > 0) {
		report.notes.push(
			`still holding the old token: ${report.stale.join(', ')}; replace it${opts.store === true ? '' : ' (--store replaces the keychain and the global config)'}`
		);
	}
	if (opts.write !== undefined) {
		ctx.files.writeSecret(opts.write, `${report.ownerToken}\n`);
		report.written = opts.write;
		report.ownerToken = null;
	}
	emit(ctx.io, globals.json, report, () => render(report));
}

/** the account wrangler acts on, when one was named; otherwise wrangler's own login decides */
function accountEnv(ctx: Context, globals: GlobalOptions): NodeJS.ProcessEnv {
	const account = globals.config.account.value;
	return account === null ? ctx.env : { ...ctx.env, CLOUDFLARE_ACCOUNT_ID: account };
}

function firstLine(text: string): string {
	return (text.split('\n').find((l) => l.trim() !== '') ?? '').trim();
}

/** wrangler is the write access being proved */
async function writeProof(
	ctx: Context,
	env: NodeJS.ProcessEnv,
	origin: string,
	args: string[]
): Promise<void> {
	const put = await ctx.runner.run('wrangler', ['kv', 'key', 'put', ...args], { env });
	if (put.code === 0) return;
	const why = firstLine(put.stderr) || firstLine(put.stdout) || `exit ${put.code}`;
	if (/auth|login|token|permission|forbidden/i.test(why)) {
		throw new AuthError(
			`wrangler could not write to the KV namespace: ${why}; the credential needs KV edit rights on the account holding ${origin}`
		);
	}
	throw new DranglerError('wrangler', `wrangler could not write the proof: ${why}`);
}

/** every status that ends the run, each with the command that fixes it where there is one */
function refusal(origin: string, error: BuildsmithError): DranglerError {
	const { status, retryAfter } = error.detail as { status: number; retryAfter: string | null };
	if (status >= 300 && status < 400) {
		return new DranglerError(
			'recover-token',
			`${origin} redirected /recover-token (HTTP ${status}) and the proof is not sent on; use the address it redirects to, or pass --access-guard when Access is in front`
		);
	}
	switch (status) {
		case 429:
			return new DranglerError(
				'recover-token',
				`${origin} has refused this address after too many failed attempts` +
					(retryAfter === null ? '' : `; try again in ${retryAfter} seconds`),
				{ retryable: true }
			);
		case 409:
			return new DranglerError(
				'recover-token',
				`${origin} has no owner token yet because nobody has claimed it`,
				{ next: `drangler site claim ${origin}` }
			);
		case 410:
			return new DranglerError(
				'recover-token',
				`${origin} says the proof expired or was already used; run the command again`,
				{ retryable: true, next: `drangler recover-token ${origin}` }
			);
		case 403:
			return new DranglerError(
				'recover-token',
				`${origin} says the proof was written for a different host`
			);
		case 501:
			return new DranglerError(
				'recover-token',
				`${origin} has no CONFIG_KV binding, so it has nothing to check a proof against`
			);
		case 400:
			return new DranglerError(
				'recover-token',
				`${origin} refused the request: ${error.message.split('answered 400: ')[1] ?? 'malformed'}`
			);
		default:
			return new DranglerError(
				'recover-token',
				`${origin} does not answer /recover-token (HTTP ${status}); it predates the route, so update it first`,
				{ next: `drangler update` }
			);
	}
}

/** The CONFIG_KV namespace id: the flag, then a wrangler config, then the account. */
async function findNamespace(
	ctx: Context,
	given: string | undefined,
	env: NodeJS.ProcessEnv
): Promise<string> {
	if (given !== undefined && given.trim() !== '') return given.trim();

	for (const name of ['wrangler.jsonc', 'wrangler.json']) {
		const path = `${ctx.cwd.replace(/\/+$/, '')}/${name}`;
		if (!ctx.files.exists(path)) continue;
		const bound = parseWranglerConfig(ctx.files.readText(path)).kv_namespaces?.find(
			(n) => n.binding === BINDING
		);
		if (typeof bound?.id === 'string' && bound.id !== '') return bound.id;
	}

	const list = await ctx.runner.run('wrangler', ['kv', 'namespace', 'list'], { env });
	if (list.code !== 0) {
		const why = firstLine(list.stderr) || `exit ${list.code}`;
		throw new AuthError(
			`wrangler could not list KV namespaces: ${why}; run \`wrangler login\`, or pass --kv-namespace`
		);
	}
	const namespaces = readNamespaces(list.stdout);
	const matches = namespaces.filter((n) => n.title.toUpperCase().includes(BINDING));
	if (matches.length === 1 && matches[0] !== undefined) return matches[0].id;
	throw new UsageError(
		matches.length === 0
			? `no KV namespace on this account has ${BINDING} in its title; pass --kv-namespace with the id the site's ${BINDING} binding uses`
			: `${matches.length} KV namespaces have ${BINDING} in their title (${matches.map((m) => `${m.title}: ${m.id}`).join(', ')}); pass --kv-namespace with the one this site uses`
	);
}

/** wrangler prints a banner on some versions, so parsing starts at the first bracket */
function readNamespaces(stdout: string): { id: string; title: string }[] {
	const start = stdout.indexOf('[');
	if (start < 0) return [];
	try {
		const parsed = JSON.parse(stdout.slice(start)) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.flatMap((n: unknown) => {
			const row = n as { id?: unknown; title?: unknown } | null;
			return typeof row?.id === 'string' && typeof row.title === 'string'
				? [{ id: row.id, title: row.title }]
				: [];
		});
	} catch {
		return [];
	}
}

function render(report: RecoverTokenReport): string[] {
	const rows: [string, string][] = [
		['site', report.site],
		['kv namespace', report.namespace ?? 'unresolved'],
		['attempts', String(report.attempts)]
	];
	if (report.ownerToken !== null) rows.push(['owner token', report.ownerToken]);
	if (report.written !== null) rows.push(['owner token', `written to ${report.written}`]);
	rows.push([
		'stored in keychain',
		report.stored === 'not requested' ? 'no; pass --store' : report.stored
	]);
	if (report.storedConfig !== 'not requested') {
		rows.push(['global config', report.storedConfig]);
	}
	if (report.error !== null) rows.push(['error', report.error]);
	const lines = kv(rows);
	if (report.notes.length > 0) lines.push('', ...report.notes.map((n) => `  ${n}`));
	return lines;
}
