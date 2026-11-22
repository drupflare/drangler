import { UsageError } from '../errors';
import { pause } from '../owner';
import type { DashboardClient } from './client';
import { DashboardError } from './errors';
import { arr, bool, rec, str, strings, strOrNull } from './shape';

/** the routes the site and operation commands call; only the fields they use are checked */

// #region types

export interface SiteView {
	id: string;
	name: string;
	kind: string;
	plane: string;
	state: string;
	primaryHostname: string | null;
	hostnames: string[];
	release: { current: string | null; available: string | null };
	createdAt: string;
	updatedAt: string;
}

export interface StepView {
	id: string;
	name: string;
	state: string;
	error: string | null;
}

export interface OperationView {
	id: string;
	type: string;
	status: string;
	targetIds: string[];
	steps: StepView[];
	summary: string | null;
	retryOf: string | null;
	reason: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface HealthView {
	status: string;
	level: string;
	reachable: boolean;
	reason: string | null;
	readiness: { level: string; missing: string[] };
	nodes: { title: string; state: string; level: string; detail: string }[];
	observedAt: string;
}

export interface RollbackCheckView {
	allowed: boolean;
	reason: string | null;
	offers: string[];
}

// #endregion

// #region parsers

export function parseSite(value: unknown, at = 'site'): SiteView {
	const site = rec(value, at);
	const release = rec(site['release'], `${at}.release`);
	return {
		id: str(site['id'], `${at}.id`),
		name: str(site['name'], `${at}.name`),
		kind: str(site['kind'], `${at}.kind`),
		plane: str(site['plane'], `${at}.plane`),
		state: str(site['state'], `${at}.state`),
		primaryHostname: strOrNull(site['primaryHostname'], `${at}.primaryHostname`),
		hostnames: strings(site['hostnames'], `${at}.hostnames`),
		release: {
			current: strOrNull(release['current'], `${at}.release.current`),
			available: strOrNull(release['available'], `${at}.release.available`)
		},
		createdAt: str(site['createdAt'], `${at}.createdAt`),
		updatedAt: str(site['updatedAt'], `${at}.updatedAt`)
	};
}

export function parseOperation(value: unknown, at = 'operation'): OperationView {
	const op = rec(value, at);
	const final = op['finalObservation'];
	return {
		id: str(op['id'], `${at}.id`),
		type: str(op['type'], `${at}.type`),
		status: str(op['status'], `${at}.status`),
		targetIds: strings(op['targetIds'], `${at}.targetIds`),
		steps: arr(op['steps'], `${at}.steps`).map((item, i) => {
			const step = rec(item, `${at}.steps[${i}]`);
			return {
				id: str(step['id'], `${at}.steps[${i}].id`),
				name: str(step['name'], `${at}.steps[${i}].name`),
				state: str(step['state'], `${at}.steps[${i}].state`),
				error: strOrNull(step['error'], `${at}.steps[${i}].error`)
			};
		}),
		summary:
			final === null || final === undefined
				? null
				: str(
						rec(final, `${at}.finalObservation`)['summary'],
						`${at}.finalObservation.summary`
					),
		retryOf: strOrNull(op['retryOf'], `${at}.retryOf`),
		reason: strOrNull(op['reason'], `${at}.reason`),
		createdAt: str(op['createdAt'], `${at}.createdAt`),
		updatedAt: str(op['updatedAt'], `${at}.updatedAt`)
	};
}

export function parseHealth(value: unknown): HealthView {
	const health = rec(value, 'health');
	const readiness = rec(health['readiness'], 'health.readiness');
	return {
		status: str(health['status'], 'health.status'),
		level: str(health['level'], 'health.level'),
		reachable: bool(health['reachable'], 'health.reachable'),
		reason: strOrNull(health['reason'], 'health.reason'),
		readiness: {
			level: str(readiness['level'], 'health.readiness.level'),
			missing: strings(readiness['missing'], 'health.readiness.missing')
		},
		nodes: arr(health['nodes'], 'health.nodes').map((item, i) => {
			const node = rec(item, `health.nodes[${i}]`);
			return {
				title: str(node['title'], `health.nodes[${i}].title`),
				state: str(node['state'], `health.nodes[${i}].state`),
				level: str(node['level'], `health.nodes[${i}].level`),
				detail: str(node['detail'], `health.nodes[${i}].detail`)
			};
		}),
		observedAt: str(health['observedAt'], 'health.observedAt')
	};
}

function parseCheck(value: unknown): RollbackCheckView {
	const check = rec(value, 'rollback check');
	return {
		allowed: bool(check['allowed'], 'check.allowed'),
		reason: strOrNull(check['reason'], 'check.reason'),
		offers: strings(check['offers'], 'check.offers')
	};
}

// #endregion

const SITE_ID = /^site_[0-9a-z]{8,40}$/;

export function isSiteId(value: string): boolean {
	return SITE_ID.test(value);
}

/** every page of a list route, up to a cap, so a runaway cursor cannot loop for ever */
export async function pages(
	client: DashboardClient,
	path: string,
	query: Record<string, string | number | undefined>,
	limit: number
): Promise<unknown[]> {
	const items: unknown[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 50 && items.length < limit; page++) {
		const body = rec(await client.get(path, { ...query, limit: 100, cursor }), 'page');
		items.push(...arr(body['items'], 'page.items'));
		const next = strOrNull(body['nextCursor'], 'page.nextCursor');
		if (next === null) break;
		cursor = next;
	}
	return items.slice(0, limit);
}

export async function listSites(
	client: DashboardClient,
	org: string,
	limit = Number.POSITIVE_INFINITY
): Promise<SiteView[]> {
	const items = await pages(client, `/api/v1/orgs/${org}/sites`, {}, limit);
	return items.map((item, i) => parseSite(item, `sites[${i}]`));
}

export async function getSite(client: DashboardClient, id: string): Promise<SiteView> {
	return parseSite(await client.get(`/api/v1/sites/${id}`));
}

/**
 * A site from what a person typed: its id, or its name.
 *
 * A name is matched exactly against the organization's sites. Two sites with one name stop the
 * command and list the ids, since guessing which one to upgrade is not a thing to do quietly.
 */
export async function resolveSite(
	client: DashboardClient,
	org: string,
	ref: string
): Promise<SiteView> {
	if (isSiteId(ref)) return getSite(client, ref);
	const matches = (await listSites(client, org)).filter((site) => site.name === ref);
	if (matches.length === 1 && matches[0] !== undefined) return matches[0];
	if (matches.length === 0) {
		throw new DashboardError('dashboard-not-found', `no site named ${ref} in ${org}`);
	}
	throw new UsageError(
		`${matches.length} sites are named ${ref}; use an id: ${matches.map((s) => s.id).join(', ')}`
	);
}

export interface CreateSiteInput {
	kind: string;
	name: string;
	hostnameLabel?: string;
	templateEntryId?: string;
	bundleId?: string;
	plane?: string;
	connectionId?: string;
	customHost?: { hostname: string; zoneId: string };
}

export async function createSite(
	client: DashboardClient,
	org: string,
	input: CreateSiteInput,
	idempotencyKey: string
): Promise<OperationView> {
	return parseOperation(await client.post(`/api/v1/orgs/${org}/sites`, input, idempotencyKey));
}

export async function upgradeSite(
	client: DashboardClient,
	org: string,
	site: string,
	idempotencyKey: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`/api/v1/orgs/${org}/sites/${site}/upgrade`, undefined, idempotencyKey)
	);
}

export async function checkRollback(
	client: DashboardClient,
	org: string,
	site: string,
	release: string
): Promise<RollbackCheckView> {
	return parseCheck(
		await client.get(`/api/v1/orgs/${org}/sites/${site}/rollback-check`, { release })
	);
}

export async function rollbackSite(
	client: DashboardClient,
	org: string,
	site: string,
	release: string,
	idempotencyKey: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`/api/v1/orgs/${org}/sites/${site}/rollback`, { release }, idempotencyKey)
	);
}

export async function readHealth(
	client: DashboardClient,
	org: string,
	site: string
): Promise<HealthView> {
	return parseHealth(await client.get(`/api/v1/orgs/${org}/sites/${site}/health`));
}

export async function getOperation(
	client: DashboardClient,
	org: string,
	id: string
): Promise<OperationView> {
	return parseOperation(await client.get(`/api/v1/orgs/${org}/operations/${id}`));
}

export async function listSiteOperations(
	client: DashboardClient,
	site: string,
	limit = 25
): Promise<OperationView[]> {
	const items = await pages(client, `/api/v1/sites/${site}/operations`, {}, limit);
	return items.map((item, i) => parseOperation(item, `operations[${i}]`));
}

export async function retryOperation(
	client: DashboardClient,
	org: string,
	id: string,
	idempotencyKey: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`/api/v1/orgs/${org}/operations/${id}/retry`, undefined, idempotencyKey)
	);
}

// #region polling

/** `cancelled` ends an operation too; leaving it out would poll one that is finished until the timeout */
export const TERMINAL_STATUSES = ['succeeded', 'failed', 'rolled-back', 'cancelled'] as const;

export function isTerminal(status: string): boolean {
	return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export const DEFAULT_POLL_MS = 2_000;
export const DEFAULT_WAIT_MS = 600_000;
const POLL_CAP_MS = 10_000;

export interface WaitOptions {
	intervalMs: number;
	waitMs: number;
	now: () => Date;
	sleep?: (ms: number) => Promise<void>;
	/** called on the first read and whenever the status or the step states change */
	onChange?: (operation: OperationView) => void;
}

function fingerprint(op: OperationView): string {
	return `${op.status}|${op.steps.map((s) => s.state).join(',')}`;
}

/**
 * Reads an operation until it ends or the time runs out.
 *
 * The pause starts at `intervalMs` and grows by half each round up to ten seconds. The deadline is
 * checked after each read, so an operation that finishes on the last read still counts.
 */
export async function waitForOperation(
	client: DashboardClient,
	org: string,
	id: string,
	opts: WaitOptions
): Promise<OperationView> {
	const sleep = opts.sleep ?? pause;
	const deadline = opts.now().getTime() + opts.waitMs;
	let delay = opts.intervalMs;
	let seen = '';
	for (;;) {
		const op = await getOperation(client, org, id);
		const print = fingerprint(op);
		if (print !== seen) {
			seen = print;
			opts.onChange?.(op);
		}
		if (isTerminal(op.status)) return op;
		if (opts.now().getTime() >= deadline) {
			throw new DashboardError(
				'dashboard-operation-timeout',
				`${id} is still ${op.status} after ${Math.round(opts.waitMs / 1000)} seconds; it keeps running on the dashboard`,
				{ next: `drangler ops watch ${id}`, report: op }
			);
		}
		await sleep(delay);
		delay = Math.min(Math.ceil(delay * 1.5), POLL_CAP_MS);
	}
}

// #endregion
