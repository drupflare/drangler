import type { Context } from '../context';
import { newIdempotencyKey } from '../dashboard/client';
import { dashboardOrigin } from '../dashboard/credentials';
import { DashboardError, DashboardRefusal } from '../dashboard/errors';
import { handoff, type HandoffTopic } from '../dashboard/handoff';
import { applyLink, siteRef } from '../dashboard/link';
import {
	changeSettings,
	checkModule,
	cleanupSite,
	createBackup,
	createEnvironment,
	createPreview,
	deleteEnvironment,
	listBackups,
	listEnvironments,
	listKeys,
	listRemotes,
	listRepairs,
	listRestorePoints,
	listSettingsHistory,
	moduleOperation,
	pullRemote,
	readBudget,
	readDomain,
	readSettings,
	readUsage,
	renameSite,
	resetSiteAdminPassword,
	restoreBackup,
	revertSetting,
	runRepair,
	searchModules,
	setBudget,
	setThemeDefault,
	undoRepair,
	verifyBackup,
	type EnvironmentStarted,
	type ModuleAction,
	type SettingFieldView
} from '../dashboard/owner-routes';
import { isSiteId, resolveSite, type OperationView, type SiteView } from '../dashboard/routes';
import { openSession, type Session } from '../dashboard/session';
import { UsageError } from '../errors';
import { bytes, emit, kv, table } from '../format';
import {
	dash,
	dryRun,
	finish,
	follow,
	ms,
	needYes,
	operationLines,
	reportEnd,
	settle,
	sitePath,
	type DashboardCommandOptions,
	type Plan,
	type WaitFlags
} from './dashboard-sites';

export interface OwnerOptions extends DashboardCommandOptions {
	/** the site, when it is not the one this project is linked to */
	in?: string | undefined;
}

type OwnerWriteOptions = OwnerOptions & WaitFlags;

const iso = (ms: number | null): string => (ms === null ? '-' : new Date(ms).toISOString());

// #region shared

async function scope(
	ctx: Context,
	opts: OwnerOptions
): Promise<{ session: Session; site: SiteView }> {
	const flags = applyLink(ctx, opts.globals, opts);
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, siteRef(opts.globals, opts.in));
	return { session, site };
}

/** the dry run of a call on the site in scope; sends nothing, so a site name stays `{site}` */
function sitePlan(
	ctx: Context,
	opts: OwnerOptions,
	method: Plan['method'],
	tail: string,
	extra: Pick<Plan, 'body' | 'notes' | 'noKey'> = {}
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	const site = sitePath(siteRef(opts.globals, opts.in));
	return dryRun(ctx, flags, (org) => ({
		method,
		path: `/api/v1/orgs/${org}/sites/${site.id}${tail}`,
		...(extra.body === undefined ? {} : { body: extra.body }),
		notes: [...site.notes, ...(extra.notes ?? [])],
		...(extra.noKey === true ? { noKey: true as const } : {})
	}));
}

/** a write that starts an operation: consent, then the call, then the operation */
async function startOperation(
	ctx: Context,
	opts: OwnerWriteOptions,
	what: string,
	call: (session: Session, site: SiteView, key: string) => Promise<OperationView>
): Promise<void> {
	needYes(opts.globals, what);
	const { session, site } = await scope(ctx, opts);
	const op = await call(session, site, newIdempotencyKey());
	await settle(ctx, session, op, opts);
}

/** like `settle`, for a call that answers with more than the operation */
async function settleStarted(
	ctx: Context,
	session: Session,
	started: EnvironmentStarted,
	opts: OwnerWriteOptions
): Promise<void> {
	const extra = { environmentId: started.environmentId, ttlAt: started.ttlAt };
	if (opts.wait !== true) {
		const next = `drangler ops watch ${started.operation.id}`;
		finish(ctx, opts.globals, { ...extra, operation: started.operation, next }, () => [
			...kv([
				['environment', started.environmentId],
				['expires', iso(started.ttlAt)]
			]),
			'',
			...operationLines(started.operation),
			'',
			`next: ${next}`
		]);
		return;
	}
	const final = await follow(ctx, session, started.operation.id, opts);
	if (final.status !== 'succeeded') return reportEnd(ctx, opts.globals, final);
	finish(ctx, opts.globals, { ...extra, operation: final }, () => [
		`environment  ${started.environmentId}`,
		...operationLines(final)
	]);
}

/** the site id for a handoff, without a request when the id was given */
async function siteIdFor(ctx: Context, opts: OwnerOptions): Promise<string> {
	const ref = siteRef(opts.globals, opts.in);
	if (isSiteId(ref)) return ref;
	return (await scope(ctx, opts)).site.id;
}

async function handOff(ctx: Context, opts: OwnerOptions, topic: HandoffTopic): Promise<never> {
	const flags = applyLink(ctx, opts.globals, opts);
	const id = await siteIdFor(ctx, opts);
	throw handoff(dashboardOrigin(ctx, flags.dashboardUrl), id, topic);
}

const limitOf = (value: string | number | undefined, fallback: number): number =>
	value === undefined ? fallback : Math.max(1, Math.floor(ms(value, fallback, '--limit')));

// #endregion

// #region backups and restore points

export async function runBackupsList(
	ctx: Context,
	opts: OwnerOptions & { limit?: string | number | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const backups = await listBackups(
		session.client,
		session.org,
		site.id,
		limitOf(opts.limit, 25)
	);
	const report = { site: { id: site.id, name: site.name }, backups };
	emit(ctx.io, opts.globals.json, report, () =>
		backups.length === 0
			? ['no backups']
			: table(
					['backup', 'created', 'size', 'verified', 'restorable', 'label'],
					backups.map((b) => [
						b.id,
						b.createdAt,
						bytes(b.bytes),
						b.verified ? 'yes' : 'no',
						b.restorable ? 'yes' : `no: ${b.notRestorableReason ?? 'unknown'}`,
						dash(b.label)
					])
				)
	);
}

export async function runBackupsCreate(
	ctx: Context,
	opts: OwnerWriteOptions & { label?: string | undefined }
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', '/backups', {
			body: opts.label === undefined ? {} : { label: opts.label },
			notes: ['the dump is stored without secrets']
		});
	}
	await startOperation(ctx, opts, 'a backup reads the whole site', (s, site, key) =>
		createBackup(s.client, s.org, site.id, opts.label, key)
	);
}

export async function runBackupsVerify(
	ctx: Context,
	backup: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', `/backups/${backup}/verify`, {
			notes: [
				'restores into a scratch copy, checks it, removes it; the live site is not touched'
			]
		});
	}
	await startOperation(
		ctx,
		opts,
		'a test restore makes and removes a scratch copy',
		(s, site, key) => verifyBackup(s.client, s.org, site.id, backup, key)
	);
}

export async function runBackupsRestore(
	ctx: Context,
	backup: string,
	opts: OwnerWriteOptions & { target: string }
): Promise<void> {
	if (opts.globals.dryRun) {
		const target = sitePath(opts.target);
		return sitePlan(ctx, opts, 'POST', `/backups/${backup}/restore`, {
			body: { targetSiteId: target.id },
			notes: [...target.notes, 'the restore replaces the target database']
		});
	}
	await startOperation(
		ctx,
		opts,
		'a restore replaces the database of the target site',
		async (s, site, key) => {
			const target = await resolveSite(s.client, s.org, opts.target);
			return restoreBackup(s.client, s.org, site.id, backup, target.id, key);
		}
	);
}

export async function runBackupsExport(ctx: Context, opts: OwnerOptions): Promise<void> {
	await handOff(ctx, opts, 'backup-export');
}

export async function runRestorePointsList(
	ctx: Context,
	opts: OwnerOptions & { limit?: string | number | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const points = await listRestorePoints(
		session.client,
		session.org,
		site.id,
		limitOf(opts.limit, 25)
	);
	const report = { site: { id: site.id, name: site.name }, ...points };
	emit(ctx.io, opts.globals.json, report, () => [
		...(points.items.length === 0
			? ['no saved copies']
			: table(
					['restore point', 'created', 'verified', 'label'],
					points.items.map((p) => [
						p.id,
						p.createdAt,
						p.verified ? 'yes' : 'no',
						dash(p.label)
					])
				)),
		...points.layers.flatMap((l) => [
			'',
			`point-in-time recovery: any moment in the last ${l.windowDays} days`,
			`  restores: ${l.moves.join(', ')}`,
			`  leaves alone: ${l.doesNotMove.join(', ')}`,
			'  restoring needs a fresh sign-in; use the dashboard (`drangler restore-points restore`)'
		])
	]);
}

export async function runRestorePointsRestore(ctx: Context, opts: OwnerOptions): Promise<void> {
	await handOff(ctx, opts, 'pitr-restore');
}

// #endregion

// #region modules

export async function runModulesSearch(
	ctx: Context,
	query: string | undefined,
	opts: OwnerOptions & { state?: string | undefined; kind?: string | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const modules = await searchModules(session.client, session.org, site.id, {
		q: query,
		state: opts.state,
		kind: opts.kind
	});
	const report = { site: { id: site.id, name: site.name }, modules };
	emit(ctx.io, opts.globals.json, report, () =>
		modules.length === 0
			? ['no modules match']
			: table(
					['name', 'kind', 'state', 'installed', 'note'],
					modules.map((m) => [
						m.name,
						m.kind,
						m.state,
						m.installed === null ? 'unknown' : m.installed ? 'yes' : 'no',
						m.shipping ? 'ships with every site' : dash(m.reason)
					])
				)
	);
}

export async function runModulesCheck(
	ctx: Context,
	name: string,
	opts: OwnerOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', '/modules/check', {
			body: { name },
			noKey: true,
			notes: ['a check changes nothing on the site']
		});
	}
	const { session, site } = await scope(ctx, opts);
	const check = await checkModule(session.client, session.org, site.id, name);
	const report = { site: { id: site.id, name: site.name }, module: name, check };
	const lines = [
		`${name}: ${check.ok ? 'can be installed' : 'cannot be installed as it stands'}`,
		check.message,
		...(check.conflicts.length === 0
			? []
			: [
					'',
					...table(
						['needs', 'constraint', 'installed', 'why'],
						check.conflicts.map((c) => [
							c.requires,
							c.constraint,
							dash(c.installed),
							c.reason
						])
					)
				])
	];
	finish(
		ctx,
		opts.globals,
		report,
		() => lines,
		check.ok
			? undefined
			: new DashboardError(
					'dashboard-conflict',
					`${name} cannot be installed: ${check.message}`,
					{
						exitCode: 3
					}
				)
	);
}

export async function runModulesAction(
	ctx: Context,
	action: ModuleAction | 'enable',
	name: string,
	opts: OwnerWriteOptions & { confirm?: boolean | undefined }
): Promise<void> {
	const body = { name, ...(opts.confirm === true ? { confirm: true } : {}) };
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', `/modules/${action}`, {
			body,
			notes: ['a restore point is taken before anything changes']
		});
	}
	await startOperation(ctx, opts, `${action} changes the code the site runs`, (s, site, key) =>
		moduleOperation(s.client, s.org, site.id, action, body, key)
	);
}

export async function runModulesThemeDefault(
	ctx: Context,
	name: string,
	opts: OwnerWriteOptions & { target?: string | undefined }
): Promise<void> {
	const target = opts.target ?? 'default';
	if (target !== 'default' && target !== 'admin') {
		throw new UsageError(`--target is default or admin, not ${target}`);
	}
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', '/modules/theme-default', {
			body: { name, target },
			notes: ['the theme has to be enabled first']
		});
	}
	await startOperation(ctx, opts, 'a theme change is seen by every visitor', (s, site, key) =>
		setThemeDefault(s.client, s.org, site.id, { name, target }, key)
	);
}

// #endregion

// #region settings

const shown = (value: unknown): string => {
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	const one = (text ?? 'null').replace(/\s+/g, ' ');
	return one.length > 48 ? `${one.slice(0, 45)}...` : one;
};

export async function runConfigGet(
	ctx: Context,
	key: string | undefined,
	opts: OwnerOptions & { fresh?: boolean | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const view = await readSettings(session.client, session.org, site.id, opts.fresh === true);
	const fields = key === undefined ? view.fields : view.fields.filter((f) => f.key === key);
	if (key !== undefined && fields.length === 0) {
		throw new DashboardError(
			'dashboard-not-found',
			`no setting ${key} that this key can read on ${site.name}; \`drangler config get\` lists them`
		);
	}
	const report = {
		site: { id: site.id, name: site.name },
		state: view.state,
		stale: view.stale,
		observedAt: view.observedAt,
		etag: view.etag,
		settings: fields
	};
	emit(ctx.io, opts.globals.json, report, () => [
		...(fields.length === 0
			? [
					`no settings reported (${view.state}${view.reason === null ? '' : `: ${view.reason}`})`
				]
			: table(
					['setting', 'value', 'group', 'from', 'change'],
					fields.map((f) => [
						f.key,
						shown(f.value),
						f.group,
						dash(f.provenance),
						f.editable && f.group === 'runtime' ? 'here' : 'dashboard'
					])
				)),
		...(view.stale
			? ['', `stale: the site did not answer; last seen ${dash(view.observedAt)}`]
			: [])
	]);
}

function parsePairs(pairs: readonly string[]): { key: string; raw: string }[] {
	if (pairs.length === 0) throw new UsageError('give at least one KEY=VALUE');
	return pairs.map((pair) => {
		const at = pair.indexOf('=');
		if (at <= 0) throw new UsageError(`${pair} is not KEY=VALUE`);
		return { key: pair.slice(0, at), raw: pair.slice(at + 1) };
	});
}

function valueFor(field: SettingFieldView, raw: string): string | number {
	if (field.type === 'number' || field.type === 'integer') {
		const n = Number(raw);
		if (raw.trim() === '' || !Number.isFinite(n)) {
			throw new UsageError(`${field.key} takes a number, not ${raw}`);
		}
		return n;
	}
	return raw;
}

export async function runConfigSet(
	ctx: Context,
	pairs: string[],
	opts: OwnerWriteOptions
): Promise<void> {
	const wanted = parsePairs(pairs);
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'PUT', '/settings', {
			body: {
				etag: '<read from the site first>',
				changes: wanted.map((w) => ({ key: w.key, value: w.raw }))
			},
			notes: [
				'a real run reads the settings first and sends their etag, then refuses any setting outside the runtime group'
			]
		});
	}
	needYes(opts.globals, 'a setting change reaches every visitor');
	const { session, site } = await scope(ctx, opts);
	const view = await readSettings(session.client, session.org, site.id, true);
	const changes = wanted.map((w) => {
		const field = view.fields.find((f) => f.key === w.key);
		if (field === undefined) {
			throw new UsageError(
				`${site.name} reports no setting ${w.key} that this key can read; \`drangler config get\` lists them`
			);
		}
		if (field.group !== 'runtime') {
			throw new DashboardRefusal(
				'session-only',
				`${session.origin}/sites/${site.id}/config`,
				{},
				`changing ${w.key} (a ${field.group} setting)`
			);
		}
		if (!field.editable) {
			throw new UsageError(
				`${w.key} cannot be changed here${field.readOnlyReason === null ? '' : `: ${field.readOnlyReason}`}`
			);
		}
		return { key: w.key, value: valueFor(field, w.raw) };
	});
	if (view.etag === null) {
		throw new DashboardError(
			'dashboard-conflict',
			`${site.name} has not reported its settings yet, so a change cannot be checked against them; try again shortly`
		);
	}
	const op = await changeSettings(
		session.client,
		session.org,
		site.id,
		{ etag: view.etag, changes },
		newIdempotencyKey()
	);
	await settle(ctx, session, op, opts);
}

export async function runConfigHistory(
	ctx: Context,
	opts: OwnerOptions & { limit?: string | number | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const changes = await listSettingsHistory(
		session.client,
		session.org,
		site.id,
		limitOf(opts.limit, 25)
	);
	const report = { site: { id: site.id, name: site.name }, changes };
	emit(ctx.io, opts.globals.json, report, () =>
		changes.length === 0
			? ['no settings changes']
			: table(
					['change', 'setting', 'before', 'after', 'status', 'when', 'revert'],
					changes.map((c) => [
						c.id,
						c.key,
						shown(c.before),
						shown(c.after),
						c.status,
						c.createdAt,
						c.reverted ? 'done' : c.revertable ? 'yes' : 'no'
					])
				)
	);
}

export async function runConfigRevert(
	ctx: Context,
	change: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(
			ctx,
			opts,
			'POST',
			`/settings/history/${encodeURIComponent(change)}/revert`,
			{
				notes: ['puts every setting of that change back to what it held before']
			}
		);
	}
	await startOperation(ctx, opts, 'a revert changes live settings', (s, site, key) =>
		revertSetting(s.client, s.org, site.id, change, key)
	);
}

// #endregion

// #region environments, previews and remotes

async function listKind(
	ctx: Context,
	opts: OwnerOptions,
	kinds: readonly string[] | null,
	empty: string
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const all = await listEnvironments(session.client, session.org, site.id);
	const environments = kinds === null ? all : all.filter((e) => kinds.includes(e.kind));
	const report = { site: { id: site.id, name: site.name }, environments };
	emit(ctx.io, opts.globals.json, report, () =>
		environments.length === 0
			? [empty]
			: table(
					['environment', 'kind', 'status', 'host', 'expires'],
					environments.map((e) => [e.id, e.kind, e.status, e.host, iso(e.ttlAt)])
				)
	);
}

export const runEnvironmentsList = (ctx: Context, opts: OwnerOptions) =>
	listKind(ctx, opts, null, 'no environments');

export const runPreviewsList = (ctx: Context, opts: OwnerOptions) =>
	listKind(ctx, opts, ['preview'], 'no previews');

export async function runEnvironmentsCreate(
	ctx: Context,
	opts: OwnerWriteOptions & { kind: string; backup?: string | undefined }
): Promise<void> {
	if (opts.kind !== 'staging' && opts.kind !== 'dev') {
		throw new UsageError(`--kind is staging or dev, not ${opts.kind}`);
	}
	const body = {
		kind: opts.kind,
		...(opts.backup === undefined ? {} : { backupId: opts.backup })
	};
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', '/environments', {
			body,
			notes: ['the copy is made from the newest restorable backup unless --backup names one']
		});
	}
	needYes(opts.globals, 'an environment is a full copy of the site');
	const { session, site } = await scope(ctx, opts);
	const started = await createEnvironment(
		session.client,
		session.org,
		site.id,
		body,
		newIdempotencyKey()
	);
	await settleStarted(ctx, session, started, opts);
}

export async function runPreviewsCreate(
	ctx: Context,
	opts: OwnerWriteOptions & {
		backup?: string | undefined;
		ttlHours?: string | number | undefined;
	}
): Promise<void> {
	const ttl =
		opts.ttlHours === undefined ? undefined : Math.floor(ms(opts.ttlHours, 0, '--ttl-hours'));
	if (ttl !== undefined && (ttl < 1 || ttl > 336)) {
		throw new UsageError('--ttl-hours is 1 to 336');
	}
	const body = {
		...(opts.backup === undefined ? {} : { backupId: opts.backup }),
		...(ttl === undefined ? {} : { ttlHours: ttl })
	};
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', '/previews', {
			body,
			notes: ['a preview is deleted after 72 hours unless --ttl-hours says otherwise']
		});
	}
	needYes(opts.globals, 'a preview is a full temporary copy of the site');
	const { session, site } = await scope(ctx, opts);
	const started = await createPreview(
		session.client,
		session.org,
		site.id,
		body,
		newIdempotencyKey()
	);
	await settleStarted(ctx, session, started, opts);
}

export async function runEnvironmentsDelete(
	ctx: Context,
	id: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'DELETE', `/environments/${id}`, {
			notes: ['the original site is not touched']
		});
	}
	await startOperation(
		ctx,
		opts,
		'deleting an environment removes its database and files',
		(s, site, key) => deleteEnvironment(s.client, s.org, site.id, id, key)
	);
}

export async function runRemotesList(ctx: Context, opts: OwnerOptions): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const remotes = await listRemotes(session.client, session.org, site.id);
	const report = { site: { id: site.id, name: site.name }, remotes };
	emit(ctx.io, opts.globals.json, report, () =>
		remotes.length === 0
			? ['no repositories attached']
			: table(
					['remote', 'repo', 'branch', 'mount', 'every', 'last pull'],
					remotes.map((r) => [
						r.id,
						r.repo,
						r.branch,
						r.mountPath,
						`${r.intervalMinutes} min`,
						r.lastPullStatus === null
							? 'never'
							: `${r.lastPullStatus} ${iso(r.lastPullAt)}${r.lastPullReason === null ? '' : ` (${r.lastPullReason})`}`
					])
				)
	);
}

export async function runRemotesPull(
	ctx: Context,
	id: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', `/remotes/${id}/pull`);
	}
	await startOperation(ctx, opts, 'a pull writes the repository onto the site', (s, site, key) =>
		pullRemote(s.client, s.org, site.id, id, key)
	);
}

// #endregion

// #region budget, usage, domains, keys

export interface WideOptions extends OwnerOptions {
	/** the organization, instead of a site */
	orgWide?: boolean | undefined;
}

/** a site, or null for the organization; the organization needs no site and so no link */
async function budgetScope(
	ctx: Context,
	opts: WideOptions
): Promise<{ session: Session; site: SiteView | null }> {
	if (opts.orgWide === true) {
		const flags = applyLink(ctx, opts.globals, opts);
		return {
			session: await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep),
			site: null
		};
	}
	return scope(ctx, opts);
}

export async function runBudgetGet(ctx: Context, opts: WideOptions): Promise<void> {
	const { session, site } = await budgetScope(ctx, opts);
	const budget = await readBudget(session.client, session.org, site?.id ?? null);
	const report = {
		scope: site === null ? 'organization' : 'site',
		site: site?.id ?? null,
		budget
	};
	emit(ctx.io, opts.globals.json, report, () =>
		!budget.applicable
			? ['no budget applies: a free organization has none']
			: kv([
					['scope', report.scope],
					[
						'percent',
						budget.percent === null
							? 'governed by the organization'
							: `${budget.percent}%`
					],
					['enforcement', dash(budget.enforcement)],
					['set by owner', budget.ownerSet ? 'yes' : 'no'],
					[
						'allowance (views)',
						budget.allowanceViews === null ? '-' : String(budget.allowanceViews)
					],
					[
						'views (lower bound)',
						budget.viewsLowerBound === null ? '-' : String(budget.viewsLowerBound)
					],
					['state', dash(budget.state)],
					[
						'blocking',
						budget.enforcementFlag === 'on' ? 'on' : 'shadow (logs and alerts only)'
					],
					['applies within', dash(budget.appliesWithin)]
				])
	);
}

export async function runBudgetSet(
	ctx: Context,
	opts: WideOptions & { percent: string | number; enforcement: string }
): Promise<void> {
	const percent = Number(opts.percent);
	if (!Number.isFinite(percent) || percent < 0)
		throw new UsageError('--percent is a number of 0 or more');
	if (opts.enforcement !== 'block' && opts.enforcement !== 'alert') {
		throw new UsageError(`--enforcement is block or alert, not ${opts.enforcement}`);
	}
	const body: { percent: number; enforcement: 'block' | 'alert' } = {
		percent,
		enforcement: opts.enforcement
	};
	if (opts.globals.dryRun) {
		const flags = applyLink(ctx, opts.globals, opts);
		const site = opts.orgWide === true ? null : sitePath(siteRef(opts.globals, opts.in));
		return dryRun(ctx, flags, (org) => ({
			method: 'PUT',
			path:
				site === null
					? `/api/v1/orgs/${org}/budget`
					: `/api/v1/orgs/${org}/sites/${site.id}/budget`,
			body,
			noKey: true,
			notes: [
				...(site?.notes ?? []),
				'lowering a budget or switching to block needs the billing permission; raising it needs a fresh sign-in, which a key cannot give'
			]
		}));
	}
	needYes(opts.globals, 'a budget decides when a site is stopped');
	const { session, site } = await budgetScope(ctx, opts);
	const budget = await setBudget(session.client, session.org, site?.id ?? null, body);
	const report = {
		scope: site === null ? 'organization' : 'site',
		site: site?.id ?? null,
		budget
	};
	emit(ctx.io, opts.globals.json, report, () => [
		!budget.applicable
			? 'no budget applies: a free organization has none'
			: `${report.scope} budget is ${budget.percent}% (${budget.enforcement})${budget.changed === false ? ', unchanged' : ''}`,
		...(budget.appliesWithin === null ? [] : [`applies within: ${budget.appliesWithin}`])
	]);
}

export async function runUsage(
	ctx: Context,
	opts: WideOptions & { month?: string | undefined }
): Promise<void> {
	if (opts.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(opts.month)) {
		throw new UsageError('--month is YYYY-MM');
	}
	const { session, site } = await budgetScope(ctx, opts);
	const usage = await readUsage(session.client, session.org, site?.id ?? null, opts.month);
	const report = {
		scope: site === null ? 'organization' : 'site',
		site: site?.id ?? null,
		usage
	};
	emit(ctx.io, opts.globals.json, report, () => [
		...kv([
			['scope', report.scope],
			['month', dash(usage.month)],
			['views', `${usage.views} (${usage.state})`],
			...(usage.allowanceViews === null
				? []
				: [['allowance', String(usage.allowanceViews)] as [string, string]])
		]),
		...(usage.sites.length === 0
			? []
			: [
					'',
					...table(
						['site', 'name', 'views', 'state'],
						usage.sites.map((s) => [s.id, s.name, String(s.views), s.state])
					)
				]),
		...(usage.days.length === 0
			? []
			: [
					'',
					...table(
						['day', 'views', 'state'],
						usage.days.map((d) => [d.day, String(d.views), d.state])
					)
				])
	]);
}

export async function runDomainsList(ctx: Context, opts: OwnerOptions): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const domain = await readDomain(session.client, session.org, site.id);
	const report = { site: { id: site.id, name: site.name }, domain };
	emit(ctx.io, opts.globals.json, report, () => [
		...kv([
			['can take a domain', domain.ready ? 'yes' : 'no'],
			['custom domains on', domain.enabled ? 'yes' : 'no'],
			['latest attach', dash(domain.attachStatus)]
		]),
		...(domain.attached.length === 0
			? ['', 'no custom domains attached']
			: [
					'',
					...table(
						['hostname', 'since'],
						domain.attached.map((d) => [d.hostname, iso(d.since)])
					)
				]),
		'',
		'attaching and releasing a domain need a fresh sign-in; use the dashboard'
	]);
}

export async function runDomainsHandoff(
	ctx: Context,
	topic: 'domain-attach' | 'domain-release',
	opts: OwnerOptions
): Promise<void> {
	await handOff(ctx, opts, topic);
}

export async function runKeysList(
	ctx: Context,
	opts: DashboardCommandOptions & { limit?: string | number | undefined }
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const keys = await listKeys(session.client, session.org, limitOf(opts.limit, 50));
	const report = { organization: session.org, keys };
	emit(ctx.io, opts.globals.json, report, () =>
		keys.length === 0
			? ['no keys']
			: table(
					[
						'key',
						'name',
						'source',
						'prefix',
						'scopes',
						'expires',
						'last used',
						'revoked'
					],
					keys.map((k) => [
						k.id,
						k.name,
						k.source,
						dash(k.prefix),
						String(k.scopes.length),
						dash(k.expiresAt),
						dash(k.lastUsedAt),
						k.revokedAt === null ? '' : k.revokedAt
					])
				)
	);
}

// #endregion

// #region rename and cleanup

export async function runSitesRename(
	ctx: Context,
	name: string,
	ref: string | undefined,
	opts: DashboardCommandOptions
): Promise<void> {
	const scoped: OwnerOptions = { ...opts, in: ref };
	if (opts.globals.dryRun) {
		return sitePlan(ctx, scoped, 'POST', '/rename', {
			body: { name },
			noKey: true,
			notes: ['only a site found on a box can be renamed']
		});
	}
	const { session, site } = await scope(ctx, scoped);
	const renamed = await renameSite(session.client, session.org, site.id, name);
	const report = { site: renamed, was: site.name };
	emit(ctx.io, opts.globals.json, report, () => [`${site.name} is now ${renamed.name}`]);
}

export async function runSitesCleanup(
	ctx: Context,
	ref: string | undefined,
	opts: OwnerWriteOptions
): Promise<void> {
	const scoped: OwnerWriteOptions = { ...opts, in: ref };
	if (opts.globals.dryRun) {
		return sitePlan(ctx, scoped, 'POST', '/cleanup', {
			notes: [
				'only a site that never became active can be cleaned up; a live site answers 409'
			]
		});
	}
	await startOperation(
		ctx,
		scoped,
		'a cleanup deletes the script, routes and resources of a site that failed to create',
		(s, site, key) => cleanupSite(s.client, s.org, site.id, key)
	);
}

// #endregion

// #region repairs and the administrator password

export async function runRepairsList(
	ctx: Context,
	opts: OwnerOptions & { limit?: string | number | undefined }
): Promise<void> {
	const { session, site } = await scope(ctx, opts);
	const repairs = await listRepairs(
		session.client,
		session.org,
		site.id,
		limitOf(opts.limit, 25)
	);
	emit(ctx.io, opts.globals.json, { site: site.id, repairs }, () =>
		repairs.length === 0
			? ['no repairs']
			: table(
					['repair', 'what', 'status', 'undo', 'created'],
					repairs.map((r) => [
						r.id,
						r.title,
						r.statusText,
						r.canUndo ? 'yes' : dash(r.undoReason),
						r.createdAt
					])
				)
	);
}

export async function runRepairsRun(
	ctx: Context,
	repairId: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) return sitePlan(ctx, opts, 'POST', '/repairs', { body: { repairId } });
	await startOperation(ctx, opts, 'a repair changes the live site', (s, site, key) =>
		runRepair(s.client, s.org, site.id, repairId, key)
	);
}

export async function runRepairsUndo(
	ctx: Context,
	repair: string,
	opts: OwnerWriteOptions
): Promise<void> {
	if (opts.globals.dryRun) {
		return sitePlan(ctx, opts, 'POST', `/repairs/${encodeURIComponent(repair)}/undo`);
	}
	await startOperation(ctx, opts, 'undoing a repair changes the live site', (s, site, key) =>
		undoRepair(s.client, s.org, site.id, repair, key)
	);
}

export async function runSitesAdminPassword(
	ctx: Context,
	ref: string | undefined,
	opts: DashboardCommandOptions
): Promise<void> {
	const scoped: OwnerOptions = { ...opts, in: ref };
	if (opts.globals.dryRun) {
		return sitePlan(ctx, scoped, 'POST', '/admin-password', { noKey: true });
	}
	needYes(opts.globals, 'a new administrator password replaces the current one');
	const { session, site } = await scope(ctx, scoped);
	const admin = await resetSiteAdminPassword(session.client, session.org, site.id);
	emit(ctx.io, opts.globals.json, { site: site.id, ...admin }, () => [
		...kv([
			['username', admin.username],
			['password', admin.password]
		]),
		'',
		'This is shown once and stored nowhere.'
	]);
}

// #endregion
