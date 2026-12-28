import type { GlobalOptions } from '../config/globals';
import { UsageError } from '../errors';
import type { FetchLike } from '../health/probe';
import { VERSION } from '../version';
import { CONTRACT } from './client';
import { apiError, DashboardError } from './errors';

/**
 * The owner routes of a managed site, sent through the dashboard.
 *
 * Commands keep calling the site; this swaps the transport, and the dashboard answers with the
 * site's status and body unchanged. Nothing carrying a credential is ever sent to the site itself.
 */

/** stands where an owner token goes, so a command builds its call; it is never sent anywhere */
export const RELAY_TOKEN = 'held-by-the-dashboard';

// `METHOD path verb`, where the verb picks between calls that share a route
const COMMANDS: Readonly<Record<string, string>> = {
	'GET /health': 'read/health',
	'GET /health clear': 'run/heal-clear',
	'POST /migrate': 'run/heal-migrate',
	'POST /armfill': 'run/heal-armfill',
	'POST /invalidate': 'run/heal-invalidate',
	'POST /bump': 'run/heal-bump',
	'POST /git unpin': 'run/git-unpin',
	'GET /git list': 'read/git-list',
	'GET /modify status': 'read/modify-status',
	'GET /modify manifest': 'read/modify-manifest',
	'POST /modify plan': 'read/modify-plan',
	'POST /modify drop': 'run/modify-drop',
	'GET /updb': 'read/updb-status',
	'POST /updb': 'run/updb-run',
	'GET /audit': 'read/audit',
	'GET /reconcile': 'read/reconcile-status',
	'POST /reconcile': 'run/reconcile-run',
	'GET /sweep': 'read/sweep-status',
	'GET /sweep run': 'run/sweep-run',
	'GET /setup/cf status': 'read/cloudflare-status',
	'GET /setup/cf disconnect': 'run/cloudflare-disconnect',
	'GET /setup/mail': 'read/mail-status',
	'GET /setup/mail apply': 'run/mail-apply',
	'GET /setup/oidc': 'read/identity-status',
	'GET /setup/oidc set': 'run/identity-set',
	'GET /setup/oidc clear': 'run/identity-clear',
	'GET /export': 'export'
};

// the dashboard fixes the rest, such as `action=` and `run=1`
const VARIABLE = [
	'package',
	'rev',
	'limit',
	'tags',
	'reason',
	'id',
	'zone',
	'name',
	'issuer',
	'clientId',
	'cursor',
	'chunkChars',
	'all'
];

function commandFor(method: string, url: URL): string | undefined {
	const q = url.searchParams;
	const verb =
		q.get('action') ??
		(q.get('clear') === '1'
			? 'clear'
			: q.get('run') === '1'
				? 'run'
				: q.has('issuer') || q.has('clientId')
					? 'set'
					: '');
	return COMMANDS[`${method} ${url.pathname}${verb === '' ? '' : ` ${verb}`}`];
}

export interface RelayOptions {
	fetch: FetchLike;
	/** the dashboard origin and the key for it */
	dashboard: string;
	key: string;
	keyFrom: string;
	org: string;
	site: string;
	/** every hostname the site answers on */
	hosts: readonly string[];
	/** whether to go direct with the command's own token when the dashboard holds none */
	ownToken?: boolean;
}

export function relayFetch(opts: RelayOptions): FetchLike {
	const base = `${opts.dashboard}/api/v1/orgs/${opts.org}/sites/${opts.site}/owner`;
	return (async (input: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		// a public request, such as the probe `heal` makes, needs no credential and goes direct
		const authorization = new Headers(init?.headers).get('authorization');
		if (authorization === null || !opts.hosts.includes(url.hostname)) {
			return opts.fetch(input, init);
		}

		if (url.searchParams.has('site')) {
			throw new UsageError(
				'--site-name does not apply to a managed site; the dashboard chooses'
			);
		}
		const method = init?.method ?? 'GET';
		const command = commandFor(method, url);
		if (command === undefined) {
			// your own site can still be asked with your own token
			if (opts.ownToken === true && authorization !== `Bearer ${RELAY_TOKEN}`) {
				return opts.fetch(input, init);
			}
			throw new UsageError(
				`the dashboard cannot do this on a managed site (${method} ${url.pathname}), so nothing was sent`
			);
		}
		const query: Record<string, string> = {};
		for (const name of VARIABLE) {
			const value = url.searchParams.get(name);
			if (value !== null) query[name] = value;
		}
		const response = await opts.fetch(`${base}/${command}`, {
			method: 'POST',
			redirect: 'error',
			headers: {
				accept: 'application/json',
				authorization: `Bearer ${opts.key}`,
				'content-type': 'application/json',
				'drupflare-contract': CONTRACT,
				'user-agent': `drangler/${VERSION}`
			},
			body: JSON.stringify({
				query,
				...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {})
			}),
			...(init?.signal ? { signal: init.signal } : {})
		});
		if (response.status < 400) return response;

		const refusal = await dashboardError(response.clone());
		if (refusal === null) return response;
		if (
			refusal.details?.['reason'] === 'no_owner_token' &&
			opts.ownToken === true &&
			authorization !== `Bearer ${RELAY_TOKEN}`
		) {
			return opts.fetch(input, init);
		}
		throw toError(response.status, refusal, command, opts);
	}) as FetchLike;
}

interface DashboardBody {
	body: Record<string, unknown>;
	details: Record<string, unknown> | null | undefined;
}

/** the dashboard's own error, or null for an answer that came from the site */
async function dashboardError(response: Response): Promise<DashboardBody | null> {
	const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
	// only the dashboard's errors carry a request id
	if (typeof body?.['code'] !== 'string' || typeof body['requestId'] !== 'string') return null;
	return { body, details: body['details'] as Record<string, unknown> | null | undefined };
}

function toError(
	status: number,
	{ body, details }: DashboardBody,
	command: string,
	opts: RelayOptions
): DashboardError {
	if (details?.['reason'] === 'site_auth') {
		return new DashboardError(
			'dashboard-unprocessable',
			`the site refused the dashboard's stored credential (request ${String(body['requestId'])}); repair it from the site's page at ${opts.dashboard}/sites/${opts.site}`
		);
	}
	return apiError({
		status,
		body,
		browserUrl: `${opts.dashboard}/sites/${opts.site}`,
		keyFrom: opts.keyFrom,
		lapses: command === 'export' || command === 'run/identity-set'
	});
}

/** the options a relayed command runs with: a site to address, and something in the token's place */
export function throughRelay(globals: GlobalOptions, origin: string): GlobalOptions {
	const held = { origin: 'default' as const, from: 'dashboard' };
	const own = globals.config.token.value !== null || globals.keychain?.[origin] !== undefined;
	return {
		...globals,
		config: {
			...globals.config,
			site:
				globals.config.site.value === null
					? { ...held, value: origin }
					: globals.config.site,
			// your own token is kept, for a site the dashboard turns out to hold none for
			token: own ? globals.config.token : { ...held, value: RELAY_TOKEN }
		}
	};
}
