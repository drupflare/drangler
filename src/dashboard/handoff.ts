import { DashboardRefusal, type RefusalReason } from './errors';

/** a route a key can never use, and what the person is trying to do there */
interface BrowserOnly {
	method: string;
	pattern: RegExp;
	reason: RefusalReason;
	what: string;
}

const SITE = String.raw`/sites/site_[0-9a-z]+`;
const route = (method: string, tail: string, reason: RefusalReason, what: string): BrowserOnly => ({
	method,
	pattern: new RegExp(`${SITE}${tail}$`),
	reason,
	what
});

/**
 * The routes the dashboard refuses for every key, read from `src/shared/permissions.ts` there.
 *
 * `denial()` on the dashboard does not yet mark a session-only refusal, so a 403 on one of these
 * arrives looking like a missing permission. Matching the route lets the message stay as helpful as
 * a marked one. A marked refusal still wins: the markers say which kind it is.
 */
export const BROWSER_ONLY: readonly BrowserOnly[] = [
	route('GET', '/backups/[^/]+/export', 'session-only', 'downloading a backup'),
	route('POST', '/restore-points/pitr', 'step-up', 'a point-in-time restore'),
	route('POST', '/domain', 'step-up', 'attaching a domain'),
	route('POST', '/domain/release', 'step-up', 'releasing a domain'),
	route('POST', '/domain/check', 'session-only', 'checking a domain'),
	route('POST', '/delete', 'step-up', 'deleting a site'),
	route('POST', '/adopt', 'step-up', 'adopting a site'),
	route('POST', '/owner-token', 'step-up', 'revealing the owner token'),
	route('POST', '/cutover', 'step-up', 'a cutover'),
	route('POST', '/cutover/approve', 'step-up', 'approving a cutover'),
	route('POST', '/cutover/choice', 'step-up', 'deciding a cutover'),
	{
		method: 'POST',
		pattern: /\/orgs\/[^/]+\/api-keys$/,
		reason: 'step-up',
		what: 'creating a key'
	},
	{
		method: 'DELETE',
		pattern: /\/orgs\/[^/]+\/api-keys\/[^/]+$/,
		reason: 'session-only',
		what: 'revoking a key'
	},
	{
		method: 'POST',
		pattern: /\/orgs\/[^/]+\/imports/,
		reason: 'step-up',
		what: 'importing a site'
	}
];

export function knownRefusal(
	method: string,
	path: string
): { reason: RefusalReason; what: string } | null {
	const hit = BROWSER_ONLY.find((r) => r.method === method && r.pattern.test(path));
	return hit === undefined ? null : { reason: hit.reason, what: hit.what };
}

/** the page, relative to the dashboard origin, that owns a family of site routes */
const SITE_PAGES: readonly [RegExp, string][] = [
	[/\/(backups|restore-points)(\/|$)/, 'restore-points'],
	[/\/domain(\/|$)/, 'domain'],
	[/\/modules(\/|$)/, 'modules'],
	[/\/settings(\/|$)/, 'config'],
	[/\/(environments|previews)(\/|$)/, 'environments'],
	[/\/(revisions|modify)(\/|$)/, 'code-history'],
	[/\/cutover(\/|$)/, 'cutover'],
	[/\/access(\/|$)/, 'access']
];

/**
 * Where a person does an action a key cannot.
 *
 * A path with no page of its own gets the site page, or the dashboard home when it names no site,
 * which is honest about not knowing better.
 */
export function pageFor(origin: string, path: string): string {
	const site = /\/sites\/(site_[0-9a-z]+)(\/.*)?$/.exec(path);
	if (site?.[1] !== undefined) {
		const sub = SITE_PAGES.find(([pattern]) => pattern.test(site[2] ?? ''));
		return `${origin}/sites/${site[1]}${sub === undefined ? '' : `/${sub[1]}`}`;
	}
	if (/\/api-keys(\/|$)/.test(path)) return `${origin}/org/api-keys`;
	if (/\/budget$/.test(path)) return `${origin}/org/budget`;
	if (/\/usage$/.test(path)) return `${origin}/org/usage`;
	return origin;
}

/** the things drangler will not try, because a key never can; each names its dashboard page */
const HANDOFFS = {
	'backup-export': {
		reason: 'session-only',
		what: 'downloading a backup',
		page: 'restore-points'
	},
	'pitr-restore': { reason: 'step-up', what: 'a point-in-time restore', page: 'restore-points' },
	'domain-attach': { reason: 'step-up', what: 'attaching a domain', page: 'domain' },
	'domain-release': { reason: 'step-up', what: 'releasing a domain', page: 'domain' }
} as const satisfies Record<string, { reason: RefusalReason; what: string; page: string }>;

export type HandoffTopic = keyof typeof HANDOFFS;

/**
 * The refusal a command raises without sending anything, for an action a key can never do.
 *
 * One sentence: what it is, why a key cannot, and the page. Exit 3, like a refusal that came back
 * from the dashboard, so a script sees one behaviour either way.
 */
export function handoff(origin: string, site: string, topic: HandoffTopic): DashboardRefusal {
	const entry = HANDOFFS[topic];
	return new DashboardRefusal(
		entry.reason,
		`${origin}/sites/${site}/${entry.page}`,
		{},
		entry.what
	);
}
