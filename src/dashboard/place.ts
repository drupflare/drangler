import { readDashboardLink } from '../config/file';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { UsageError } from '../errors';
import { normaliseTarget, type FetchLike } from '../health/probe';
import { withAccess } from './access';
import { resolveCredential } from './credentials';
import { DashboardError } from './errors';
import { applyLink } from './link';
import { relayFetch } from './relay';
import { listSites, resolveSite, type SiteView } from './routes';
import { openSession, type Session } from './session';

/**
 * Where a site lives decides how a command reaches it, not which command you type.
 *
 * A site the dashboard lists, managed or self-managed, is reached through the dashboard, which
 * takes a restore point before a change and keeps its history. Anything else is reached directly
 * with its owner token and your wrangler login.
 */

/** the header the dashboard's dispatcher puts on a managed site's responses */
export const PLANE_HEADER = 'x-cfw-plane';

export interface Place {
	session: Session;
	site: SiteView;
	/** the address the command named, else the site's first hostname */
	origin: string | null;
	hosts: string[];
}

// a self-hosted site is on the user's own box, which the dashboard cannot call
const RELAYABLE_PLANES = new Set(['managed', 'self-managed']);

const hostish = (ref: string) =>
	/^https?:\/\//i.test(ref) || ref.includes('.') || /^localhost(:|$)/i.test(ref);

const hostsOf = (site: SiteView) =>
	[site.primaryHostname, ...site.hostnames].filter((h): h is string => h !== null);

function placed(session: Session, site: SiteView, origin: string | null): Place | null {
	if (!RELAYABLE_PLANES.has(site.plane)) return null;
	const hosts = hostsOf(site);
	return {
		session,
		site,
		origin: origin ?? (hosts[0] === undefined ? null : `https://${hosts[0]}`),
		hosts
	};
}

/**
 * The dashboard's record of the site a command is about, or null to reach it directly.
 *
 * `ref` is an origin, a dashboard site id or a site name; with none, the configured site and then
 * the project's link are used. A site id, a name or a linked project needs a sign-in. An origin
 * that is not linked is looked up only when you are signed in.
 */
export async function locate(
	ctx: Context,
	globals: GlobalOptions,
	ref?: string
): Promise<Place | null> {
	const named = ref ?? globals.config.site.value ?? undefined;
	const link = readDashboardLink(globals.config)?.link.site;
	const open = () => openSession(ctx, applyLink(ctx, globals, {}), globals.timeoutMs);

	if (named !== undefined && !hostish(named)) {
		const session = await open();
		return placed(session, await resolveSite(session.client, session.org, named), null);
	}
	const origin = named === undefined ? null : normaliseTarget(named);
	const host = origin === null ? null : new URL(origin).hostname;
	if (host !== null && /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/.test(host)) return null;

	if (link !== undefined) {
		const session = await open();
		const site = await resolveSite(session.client, session.org, link);
		if (host === null || hostsOf(site).includes(host)) return placed(session, site, origin);
	}
	if (host === null || origin === null) return null;

	if (await signedIn(ctx, globals)) {
		try {
			const session = await open();
			const site = (await listSites(session.client, session.org)).find((s) =>
				hostsOf(s).includes(host)
			);
			return site === undefined ? null : placed(session, site, origin);
		} catch (e) {
			// an unlinked site may not be the dashboard's at all, so it is still reachable
			ctx.io.err(
				`drangler: the dashboard did not answer (${e instanceof Error ? e.message : String(e)}); reaching ${origin} directly`
			);
			return null;
		}
	}

	// signed out: only worth a request when there is no owner token to try
	const token = globals.config.token.value ?? globals.keychain?.[origin];
	if (token === undefined && (await planeOf(ctx, origin, globals.timeoutMs)) === 'managed') {
		throw new DashboardError(
			'dashboard-no-credential',
			`${origin} is managed by Drupflare, so it is reached through the dashboard; run \`drangler login\``
		);
	}
	return null;
}

async function signedIn(ctx: Context, globals: GlobalOptions): Promise<boolean> {
	try {
		await resolveCredential(ctx, applyLink(ctx, globals, {}));
		return true;
	} catch (e) {
		if (e instanceof DashboardError) return false;
		throw e;
	}
}

async function planeOf(ctx: Context, origin: string, timeoutMs: number): Promise<string | null> {
	try {
		const response = await ctx.fetch(origin, { signal: AbortSignal.timeout(timeoutMs) });
		return response.headers.get(PLANE_HEADER);
	} catch {
		return null;
	}
}

/** what a command whose owner calls are relayed runs with */
export interface Relay {
	origin: string;
	fetch: FetchLike;
}

export function relayFor(ctx: Context, place: Place): Relay {
	const { session, site, origin, hosts } = place;
	if (origin === null) {
		throw new UsageError(`${site.name} has no hostname yet, so there is no site to act on`);
	}
	return {
		origin,
		fetch: relayFetch({
			fetch: withAccess(ctx.fetch, ctx.env, session.origin),
			dashboard: session.origin,
			key: session.credential.key,
			keyFrom: session.credential.source,
			org: session.org,
			site: site.id,
			hosts,
			// only your own site has a token of yours worth trying when the dashboard holds none
			ownToken: site.plane === 'self-managed'
		})
	};
}

/** commands whose owner calls the dashboard makes unchanged */
export const RELAYED = new Set([
	'heal',
	'site updb',
	'site invalidate',
	'migrate export',
	'audit',
	'reconcile',
	'sweep',
	'setup cloudflare',
	'setup mail',
	'setup identity',
	'modify list',
	'modify status',
	'modify diff',
	'modify drop'
]);

/** commands the dashboard has its own route for, which each command picks up itself */
export const BRANCHED = new Set([
	'site upgrade',
	'site rollback',
	'site health',
	'site revisions',
	'site revert',
	'site rename',
	'site cleanup',
	'site admin-password',
	'modify revisions',
	'modify activate',
	'modify rollback',
	'modify require',
	'modify enable',
	'modify release',
	'domain add',
	'domain remove',
	'domain list',
	'recover'
]);

/** commands with no meaning for a site the dashboard runs, with the reason */
export const REFUSED: Readonly<Record<string, string>> = {
	'site claim': 'the dashboard already claimed it and holds its owner token',
	'recover-token':
		'the dashboard holds its owner token, and replacing it would lock the dashboard out',
	build: 'the dashboard delivers its code; `drangler push` sends yours',
	'modify check': '`--deps` asks the site itself; `drangler modules check <name>` asks it for you'
};

// these two only reach the site when the flag asks them to
export const ONLY_WITH: Readonly<Record<string, string>> = {
	build: 'project',
	'modify check': 'deps'
};
