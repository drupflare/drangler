import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { newIdempotencyKey } from '../dashboard/client';
import { dashboardOrigin, readStored } from '../dashboard/credentials';
import { DashboardError } from '../dashboard/errors';
import {
	checkRollback,
	createSite,
	DEFAULT_POLL_MS,
	DEFAULT_WAIT_MS,
	isSiteId,
	listSiteOperations,
	listSites,
	readHealth,
	resolveSite,
	retryOperation,
	rollbackSite,
	upgradeSite,
	waitForOperation,
	type CreateSiteInput,
	type HealthView,
	type OperationView,
	type SiteView
} from '../dashboard/routes';
import { openSession, type DashboardFlags, type Session } from '../dashboard/session';
import { UsageError } from '../errors';
import { emit, kv, table } from '../format';

export interface DashboardCommandOptions extends DashboardFlags {
	globals: GlobalOptions;
	/** a spec passes a sleep that advances its clock */
	sleep?: (ms: number) => Promise<void>;
}

export interface WaitFlags {
	wait?: boolean | undefined;
	waitTimeout?: string | number | undefined;
	interval?: string | number | undefined;
}

export function ms(value: string | number | undefined, fallback: number, flag: string): number {
	if (value === undefined) return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0)
		throw new UsageError(`${flag} takes a number of milliseconds`);
	return n;
}

// #region output

export const dash = (value: string | null): string => value ?? '-';

function siteRows(site: SiteView): [string, string][] {
	return [
		['id', site.id],
		['name', site.name],
		['kind', site.kind],
		['plane', site.plane],
		['state', site.state],
		['hostname', dash(site.primaryHostname)],
		['release', dash(site.release.current)],
		['update available', dash(site.release.available)],
		['created', site.createdAt],
		['updated', site.updatedAt]
	];
}

export function operationLines(op: OperationView): string[] {
	const lines = kv([
		['operation', op.id],
		['type', op.type],
		['status', op.status],
		['targets', op.targetIds.join(' ') || '-'],
		...(op.retryOf === null ? [] : [['retry of', op.retryOf] as [string, string]]),
		['started', op.createdAt],
		['updated', op.updatedAt]
	]);
	if (op.steps.length > 0) {
		lines.push(
			'',
			...table(
				['step', 'state', 'error'],
				op.steps.map((s) => [s.name, s.state, dash(s.error)])
			)
		);
	}
	if (op.summary !== null) lines.push('', op.summary);
	return lines;
}

/** the report goes out, and a failure follows it; under `--json` the report rides inside the error */
export function finish(
	ctx: Context,
	globals: GlobalOptions,
	report: unknown,
	lines: () => string[],
	error?: DashboardError
): void {
	if (error === undefined) {
		emit(ctx.io, globals.json, report, lines);
		return;
	}
	if (globals.json) error.report = report;
	else for (const line of lines()) ctx.io.out(line);
	throw error;
}

// #endregion

// #region dry runs

export interface Plan {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE';
	path: string;
	body?: unknown;
	notes?: string[];
	/** the route takes no idempotency key, so the dry run does not promise one */
	noKey?: true;
}

/**
 * Prints the request a command would send, and sends nothing, not even a read.
 *
 * Whatever needs the network to settle stays a placeholder: the organization when none is stored,
 * the site id when a name was given.
 */
export async function dryRun(
	ctx: Context,
	opts: DashboardCommandOptions,
	plan: (org: string) => Plan
): Promise<void> {
	const origin = dashboardOrigin(ctx, opts.dashboardUrl);
	const stored = await readStored(ctx, origin).catch(() => null);
	const org = opts.org?.trim() || stored?.credential.organization || '{organization}';
	const p = plan(org);
	const request = {
		method: p.method,
		url: `${origin}${p.path}`,
		headers: {
			authorization: 'Bearer <your key>',
			...(p.method === 'GET' || p.noKey === true
				? {}
				: { 'idempotency-key': '<made when the request is sent>' })
		},
		...(p.body === undefined ? {} : { body: p.body })
	};
	const notes = ['dry run: nothing was sent', ...(p.notes ?? [])];
	const report = { dryRun: true, request, notes };
	emit(ctx.io, opts.globals.json, report, () => [
		`${request.method} ${request.url}`,
		...(p.body === undefined ? [] : [JSON.stringify(p.body)]),
		...notes.map((note) => `note: ${note}`)
	]);
}

export function sitePath(ref: string): { id: string; notes: string[] } {
	return isSiteId(ref)
		? { id: ref, notes: [] }
		: {
				id: '{site}',
				notes: [
					`the site id of "${ref}" would be looked up first with a read of the site list`
				]
			};
}

// #endregion

// #region sites

export interface SitesListOptions extends DashboardCommandOptions {
	limit?: string | number | undefined;
}

export async function runSitesList(ctx: Context, opts: SitesListOptions): Promise<void> {
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const limit =
		opts.limit === undefined
			? undefined
			: Math.max(1, Math.floor(ms(opts.limit, 0, '--limit')));
	const sites = await listSites(session.client, session.org, limit);
	const report = { organization: session.org, sites };
	emit(ctx.io, opts.globals.json, report, () =>
		sites.length === 0
			? ['no sites']
			: table(
					['id', 'name', 'kind', 'state', 'release', 'hostname'],
					sites.map((s) => [
						s.id,
						s.name,
						s.kind,
						s.state,
						dash(s.release.current),
						dash(s.primaryHostname)
					])
				)
	);
}

export async function runSitesInfo(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions
): Promise<void> {
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const report = {
		organization: session.org,
		site,
		dashboardUrl: `${session.origin}/sites/${site.id}`
	};
	emit(ctx.io, opts.globals.json, report, () => [
		...kv(siteRows(site)),
		...(site.hostnames.length > 1 ? kv([['all hostnames', site.hostnames.join(' ')]]) : []),
		...kv([['dashboard', report.dashboardUrl]])
	]);
}

export interface SitesCreateOptions extends DashboardCommandOptions, WaitFlags {
	name: string;
	kind?: string | undefined;
	template?: string | undefined;
	hostnameLabel?: string | undefined;
	bundle?: string | undefined;
	plane?: string | undefined;
	connection?: string | undefined;
	customHost?: string | undefined;
	zone?: string | undefined;
}

export function createBody(opts: SitesCreateOptions): CreateSiteInput {
	if ((opts.customHost === undefined) !== (opts.zone === undefined)) {
		throw new UsageError(
			'--custom-host and --zone go together: the host, and the zone id that routes it'
		);
	}
	return {
		kind: opts.kind ?? 'drupal',
		name: opts.name,
		...(opts.hostnameLabel === undefined ? {} : { hostnameLabel: opts.hostnameLabel }),
		...(opts.template === undefined ? {} : { templateEntryId: opts.template }),
		...(opts.bundle === undefined ? {} : { bundleId: opts.bundle }),
		...(opts.plane === undefined ? {} : { plane: opts.plane }),
		...(opts.connection === undefined ? {} : { connectionId: opts.connection }),
		...(opts.customHost === undefined || opts.zone === undefined
			? {}
			: { customHost: { hostname: opts.customHost, zoneId: opts.zone } })
	};
}

export async function runSitesCreate(ctx: Context, opts: SitesCreateOptions): Promise<void> {
	const body = createBody(opts);
	if (opts.globals.dryRun) {
		return dryRun(ctx, opts, (org) => ({
			method: 'POST',
			path: `/api/v1/orgs/${org}/sites`,
			body
		}));
	}
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const op = await createSite(session.client, session.org, body, newIdempotencyKey());
	await settle(ctx, session, op, opts);
}

export function needYes(globals: GlobalOptions, what: string): void {
	if (!globals.yes)
		throw new UsageError(`${what}; pass --yes to go ahead, or --dry-run to see the request`);
}

export async function runSitesUpgrade(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	if (opts.globals.dryRun) {
		const site = sitePath(ref);
		return dryRun(ctx, opts, (org) => ({
			method: 'POST',
			path: `/api/v1/orgs/${org}/sites/${site.id}/upgrade`,
			notes: site.notes
		}));
	}
	needYes(opts.globals, 'an update replaces the code the site runs');
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const op = await upgradeSite(session.client, session.org, site.id, newIdempotencyKey());
	await settle(ctx, session, op, opts);
}

export interface SitesRollbackOptions extends DashboardCommandOptions, WaitFlags {
	release: string;
}

export async function runSitesRollback(
	ctx: Context,
	ref: string,
	opts: SitesRollbackOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		const site = sitePath(ref);
		return dryRun(ctx, opts, (org) => ({
			method: 'POST',
			path: `/api/v1/orgs/${org}/sites/${site.id}/rollback`,
			body: { release: opts.release },
			notes: [
				...site.notes,
				'a real run reads the rollback check first and stops if the dashboard says the code alone cannot go back'
			]
		}));
	}
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const check = await checkRollback(session.client, session.org, site.id, opts.release);
	if (!check.allowed) {
		const offers =
			check.offers.length === 0
				? ''
				: ` Options in the dashboard: ${check.offers.join(', ')}.`;
		throw new DashboardError(
			'dashboard-rollback-refused',
			`${site.name} cannot go back to ${opts.release}: ${check.reason ?? 'the dashboard gave no reason'}.${offers}`,
			{ report: { site: site.id, release: opts.release, check } }
		);
	}
	needYes(opts.globals, 'a rollback puts earlier code back on the site; the data stays as it is');
	const op = await rollbackSite(
		session.client,
		session.org,
		site.id,
		opts.release,
		newIdempotencyKey()
	);
	await settle(ctx, session, op, opts);
}

function healthLines(site: SiteView, health: HealthView): string[] {
	const lines = kv([
		['site', `${site.name} (${site.id})`],
		['status', health.status],
		['level', health.level],
		['reachable', health.reachable ? 'yes' : 'no'],
		['readiness', health.readiness.level],
		['observed', health.observedAt],
		...(health.reason === null ? [] : [['reason', health.reason] as [string, string]])
	]);
	if (health.readiness.missing.length > 0) {
		lines.push(
			'',
			'missing for the next readiness level',
			...health.readiness.missing.map((m) => `  - ${m}`)
		);
	}
	if (health.nodes.length > 0) {
		lines.push(
			'',
			...table(
				['check', 'state', 'level'],
				health.nodes.map((n) => [n.title, n.state, n.level])
			)
		);
	}
	return lines;
}

export async function runSitesHealth(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions
): Promise<void> {
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const health = await readHealth(session.client, session.org, site.id);
	const report = { site: { id: site.id, name: site.name }, health };
	const unhealthy =
		health.status === 'healthy'
			? undefined
			: new DashboardError(
					'dashboard-site-unhealthy',
					`${site.name} is ${health.status}${health.reason === null ? '' : `: ${health.reason}`}`
				);
	finish(ctx, opts.globals, report, () => healthLines(site, health), unhealthy);
}

// #endregion

// #region operations

/** a started operation: print it, or follow it to the end under `--wait` */
export async function settle(
	ctx: Context,
	session: Session,
	op: OperationView,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	if (opts.wait !== true) {
		const next = `drangler ops watch ${op.id}`;
		finish(ctx, opts.globals, { operation: op, next }, () => [
			...operationLines(op),
			'',
			`next: ${next}`
		]);
		return;
	}
	const final = await follow(ctx, session, op.id, opts);
	reportEnd(ctx, opts.globals, final);
}

export function follow(
	ctx: Context,
	session: Session,
	id: string,
	opts: DashboardCommandOptions & WaitFlags
): Promise<OperationView> {
	return waitForOperation(session.client, session.org, id, {
		intervalMs: ms(opts.interval, DEFAULT_POLL_MS, '--interval'),
		waitMs: ms(opts.waitTimeout, DEFAULT_WAIT_MS, '--wait-timeout'),
		now: ctx.now,
		...(opts.sleep === undefined ? {} : { sleep: opts.sleep }),
		onChange: (op) => {
			const running = op.steps.find((s) => s.state === 'running');
			ctx.io.err(`${op.id}: ${op.status}${running === undefined ? '' : `, ${running.name}`}`);
		}
	});
}

export function reportEnd(ctx: Context, globals: GlobalOptions, op: OperationView): void {
	const report = { operation: op };
	if (op.status === 'succeeded') return finish(ctx, globals, report, () => operationLines(op));
	const failed = op.steps.find((s) => s.state === 'failed');
	const message =
		op.status === 'failed'
			? `${op.id} failed${failed === undefined ? '' : ` at ${failed.name}`}${failed?.error == null ? '' : `: ${failed.error}`}`
			: `${op.id} ${op.status === 'rolled-back' ? 'was rolled back' : `ended as ${op.status}`}`;
	finish(
		ctx,
		globals,
		report,
		() => operationLines(op),
		new DashboardError('dashboard-operation-failed', message, {
			next: op.status === 'failed' ? `drangler ops retry ${op.id}` : null
		})
	);
}

export async function runOpsList(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions & { limit?: string | number | undefined }
): Promise<void> {
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const limit =
		opts.limit === undefined ? 25 : Math.max(1, Math.floor(ms(opts.limit, 25, '--limit')));
	const operations = await listSiteOperations(session.client, site.id, limit);
	const report = { site: { id: site.id, name: site.name }, operations };
	emit(ctx.io, opts.globals.json, report, () =>
		operations.length === 0
			? ['no operations']
			: table(
					['operation', 'type', 'status', 'started', 'reason'],
					operations.map((o) => [o.id, o.type, o.status, o.createdAt, dash(o.reason)])
				)
	);
}

export async function runOpsWatch(
	ctx: Context,
	id: string,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	reportEnd(ctx, opts.globals, await follow(ctx, session, id, opts));
}

export async function runOpsRetry(
	ctx: Context,
	id: string,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	if (opts.globals.dryRun) {
		return dryRun(ctx, opts, (org) => ({
			method: 'POST',
			path: `/api/v1/orgs/${org}/operations/${id}/retry`
		}));
	}
	const session = await openSession(ctx, opts, opts.globals.timeoutMs, opts.sleep);
	const op = await retryOperation(session.client, session.org, id, newIdempotencyKey());
	await settle(ctx, session, op, opts);
}

// #endregion
