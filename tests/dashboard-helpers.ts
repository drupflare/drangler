import { memoryFiles } from '../src/host/files';
import { memoryKeychain } from '../src/host/keychain';
import { fakeFetch, testContext, type TestContext } from './helpers';

export const ORIGIN = 'https://app.example.test';
export const KEY = 'dfk_0123456789abcdefghijklmnopqrstuvwxyz';
export const ORG = 'org_acme1234';
export const SITE = 'site_aaaa1111';
export const SITE2 = 'site_bbbb2222';
export const OP = 'op_cccc3333';
export const OP2 = 'op_dddd4444';
export const PROJECT = '/proj';

export const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const problem = (code: string, message: string, status: number, details: unknown = {}) =>
	json({ code, message, details, requestId: 'req_9' }, status);

export const site = (id: string, name: string, over: Record<string, unknown> = {}) => ({
	id,
	orgId: ORG,
	name,
	kind: 'drupal',
	plane: 'managed',
	state: 'active',
	primaryHostname: `${name}.example.test`,
	hostnames: [`${name}.example.test`],
	release: { current: '2026.10.3', available: '2026.11.1' },
	createdAt: '2026-08-01T00:00:00.000Z',
	updatedAt: '2026-08-02T00:00:00.000Z',
	...over
});

export const operation = (
	status: string,
	steps: [string, string][] = [],
	id = OP,
	over: Record<string, unknown> = {}
) => ({
	id,
	orgId: ORG,
	type: 'site.upgrade',
	status,
	targetIds: [SITE],
	steps: steps.map(([name, state], i) => ({
		id: `s${i}`,
		name,
		state,
		error: state === 'failed' ? 'the check failed' : null
	})),
	finalObservation:
		status === 'succeeded' ? { at: 'x', summary: 'The site is on 2026.11.1.' } : null,
	createdAt: '2026-08-14T00:00:00.000Z',
	updatedAt: '2026-08-14T00:00:01.000Z',
	...over
});

export interface Seen {
	method: string;
	url: string;
	path: string;
	query: URLSearchParams;
	headers: Record<string, string>;
	/** parsed JSON, or the raw bytes when the body was not JSON */
	body: unknown;
}

export type Route = (seen: Seen) => Response | undefined;

/** a dashboard that answers by method and path, recording every request */
export function dashboard(...routes: Route[]) {
	const seen: Seen[] = [];
	const fetch = fakeFetch(async (url, init) => {
		const parsed = new URL(url);
		const headers = init?.headers as Record<string, string>;
		let body: unknown;
		if (init?.body !== undefined) {
			body =
				headers['content-type'] === 'application/json'
					? JSON.parse(String(init.body))
					: new Uint8Array(await new Response(init.body).arrayBuffer());
		}
		const entry: Seen = {
			method: init?.method ?? 'GET',
			url,
			path: parsed.pathname,
			query: parsed.searchParams,
			headers,
			body
		};
		seen.push(entry);
		for (const route of routes) {
			const answer = route(entry);
			if (answer !== undefined) return answer;
		}
		return problem('not_found', 'Not found', 404);
	});
	return { fetch, seen };
}

export const on =
	(method: string, path: string | RegExp, answer: Response | ((s: Seen) => Response)): Route =>
	(s) =>
		s.method === method && (typeof path === 'string' ? s.path === path : path.test(s.path))
			? typeof answer === 'function'
				? answer(s)
				: answer.clone()
			: undefined;

export const orgSite = (id = SITE) => `/api/v1/orgs/${ORG}/sites/${id}`;

/** a signed-in context; `files` seeds the project and `link` writes a drangler.json link */
export function context(
	fetch: ReturnType<typeof fakeFetch>,
	files: Record<string, string> = {},
	over: { link?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {}
): TestContext {
	const seed = {
		...files,
		...(over.link === undefined
			? {}
			: { [`${PROJECT}/drangler.json`]: JSON.stringify({ dashboard: over.link }) })
	};
	return testContext({
		dashboardKeychain: memoryKeychain({
			[ORIGIN]: JSON.stringify({
				key: KEY,
				organization: ORG,
				scopes: ['site.read'],
				expiresAt: '2026-12-01T00:00:00.000Z',
				name: 'drangler: laptop'
			})
		}),
		files: memoryFiles(seed),
		cwd: PROJECT,
		env: { HOME: '/home/me', DRUPFLARE_DASHBOARD_URL: ORIGIN, ...over.env },
		fetch
	});
}

export const everything = (ctx: TestContext) => [...ctx.io.stdout, ...ctx.io.stderr].join('\n');

/** the paths of every request, in order, as `METHOD /path` */
export const calls = (seen: Seen[]) => seen.map((s) => `${s.method} ${s.path}`);
