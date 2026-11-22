import { basename, resolve } from 'node:path';
import { writeDashboardLink, type DashboardLink } from '../config/file';
import type { Context } from '../context';
import { newIdempotencyKey } from '../dashboard/client';
import { dashboardOrigin, DEFAULT_DASHBOARD_URL, readStored } from '../dashboard/credentials';
import { DashboardError } from '../dashboard/errors';
import { applyLink, siteRef } from '../dashboard/link';
import {
	listRevisions,
	modifyFiles,
	rollbackEdit,
	updateBundle,
	uploadBundle,
	type RevisionView
} from '../dashboard/owner-routes';
import {
	buildArchive,
	checkWorkerLimits,
	detectKind,
	drupalRoot,
	planDrupal,
	planWorker,
	SITE_KIND,
	type DrupalPlan,
	type ProjectKind,
	type ProjectPlan,
	type WorkerPlan
} from '../dashboard/push';
import { resolveSite, type OperationView } from '../dashboard/routes';
import { openSession } from '../dashboard/session';
import { UsageError } from '../errors';
import { bytes, emit, kv, table } from '../format';
import {
	dash,
	dryRun,
	finish,
	follow,
	needYes,
	operationLines,
	reportEnd,
	runSitesRollback,
	settle,
	sitePath,
	type DashboardCommandOptions,
	type WaitFlags
} from './dashboard-sites';

// #region link

export async function runSitesLink(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions
): Promise<void> {
	const linked = applyLink(ctx, opts.globals, opts);
	if (opts.globals.dryRun) {
		const report = {
			dryRun: true,
			wouldWrite: 'drangler.json',
			link: { site: ref, organization: linked.org ?? '{organization}' },
			notes: [
				'dry run: nothing was sent and nothing was written',
				'a real run looks the site up, then writes its id and organization to the project drangler.json; no key is ever written there'
			]
		};
		emit(ctx.io, opts.globals.json, report, () => [
			`would link this project to ${ref}`,
			...report.notes.map((n) => `note: ${n}`)
		]);
		return;
	}
	const session = await openSession(ctx, linked, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const link: DashboardLink = {
		site: site.id,
		organization: session.org,
		...(session.origin === DEFAULT_DASHBOARD_URL ? {} : { url: session.origin })
	};
	const written = writeDashboardLink(ctx, link);
	const report = { site: { id: site.id, name: site.name }, link, path: written.path };
	emit(ctx.io, opts.globals.json, report, () =>
		kv([
			['site', `${site.name} (${site.id})`],
			['organization', session.org],
			['written to', written.path],
			['next', 'drangler sites push']
		])
	);
}

export async function runSitesUnlink(ctx: Context, opts: DashboardCommandOptions): Promise<void> {
	if (opts.globals.dryRun) {
		const report = { dryRun: true, notes: ['dry run: nothing was written'] };
		emit(ctx.io, opts.globals.json, report, () => report.notes);
		return;
	}
	const had = opts.globals.config.sources.some((s) => s.config.dashboard !== undefined);
	if (!had) {
		const report = { unlinked: false, reason: 'this project is not linked' };
		emit(ctx.io, opts.globals.json, report, () => [report.reason]);
		return;
	}
	const written = writeDashboardLink(ctx, null);
	const report = { unlinked: true, path: written.path };
	emit(ctx.io, opts.globals.json, report, () => [`removed the link from ${written.path}`]);
}

// #endregion

// #region push

export interface SitesPushOptions extends DashboardCommandOptions, WaitFlags {
	to?: string | undefined;
	kind?: string | undefined;
	note?: string | undefined;
	only?: string[] | undefined;
}

const orgPlaceholder = '{organization}';

function parseKind(value: string | undefined): ProjectKind | undefined {
	if (value === undefined) return undefined;
	if (value === 'worker' || value === 'drupal') return value;
	throw new UsageError(`--kind is worker or drupal, not ${value}`);
}

function planFor(ctx: Context, dir: string, opts: SitesPushOptions): ProjectPlan {
	const kind = detectKind(ctx.files, dir, parseKind(opts.kind));
	if (kind === 'worker') return planWorker(ctx.files, dir);
	const root = drupalRoot(ctx.files, dir);
	if (root === null) {
		throw new UsageError(
			`${dir} has no modules/custom, themes/custom or profiles/custom to push`
		);
	}
	return planDrupal(ctx.files, root, {
		...(opts.only === undefined ? {} : { only: opts.only }),
		...(opts.note === undefined ? {} : { note: opts.note })
	});
}

/** what a push removes on the site, in the words of the route it uses */
function semantics(plan: ProjectPlan): string[] {
	return plan.kind === 'worker'
		? [
				'the new bundle replaces the one the site runs, and the earlier bundle stays in the code history',
				'the site keeps its stores; an update that drops or renames a stateful class is refused'
			]
		: [
				'each module, theme or profile is sent whole: a file of it that the local folder lacks is removed from the site',
				'a module, theme or profile that is not in the local folder is left alone',
				'a restore point is taken first, and the site puts the old files back if the new ones fail to boot'
			];
}

function routesFor(plan: ProjectPlan, org: string, site: string, archiveBytes: number | null) {
	const base = `/api/v1/orgs/${org}`;
	return plan.kind === 'worker'
		? [
				{
					method: 'POST',
					path: `${base}/custom-bundles`,
					detail: `the build as a .tar.gz, ${bytes(archiveBytes)}`
				},
				{
					method: 'POST',
					path: `${base}/sites/${site}/bundle`,
					detail: 'the uploaded bundle id'
				}
			]
		: plan.packages.map((p) => ({
				method: 'POST',
				path: `${base}/sites/${site}/modify`,
				detail: `${p.tree}/custom/${p.name}: ${p.files.length} file(s), ${bytes(p.requestBytes)}`
			}));
}

function fileRows(plan: ProjectPlan): { path: string; bytes: number }[] {
	return plan.kind === 'worker'
		? plan.files
		: plan.packages.flatMap((p) =>
				p.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) }))
			);
}

function describe(plan: ProjectPlan): string {
	return plan.kind === 'worker'
		? `worker project in ${plan.root}: ${plan.config}, main ${plan.main}, ${plan.files.length} file(s)`
		: `Drupal project in ${plan.root}: ${plan.packages.length} package(s), ${plan.packages.reduce((n, p) => n + p.files.length, 0)} file(s)`;
}

export async function runSitesPush(
	ctx: Context,
	path: string | undefined,
	opts: SitesPushOptions
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	const dir = resolve(ctx.cwd, path ?? '.');
	const plan = planFor(ctx, dir, opts);
	// the size of the tree is checked first, so a build that cannot fit is not compressed
	if (plan.kind === 'worker') checkWorkerLimits(plan, null);
	const archive = plan.kind === 'worker' ? buildArchive(ctx.files, plan) : null;
	if (plan.kind === 'worker') checkWorkerLimits(plan, archive?.length ?? null);

	const target = siteRef(opts.globals, opts.to);
	const sitePart = sitePath(target);
	const stored = await readStored(ctx, dashboardOrigin(ctx, flags.dashboardUrl)).catch(
		() => null
	);
	const org = flags.org?.trim() || stored?.credential.organization || orgPlaceholder;
	const routes = routesFor(plan, org, sitePart.id, archive?.length ?? null);
	ctx.io.err(`push: ${describe(plan)}`);
	for (const r of routes) ctx.io.err(`push: ${r.method} ${r.path} (${r.detail})`);

	if (opts.globals.dryRun) {
		const notes = [
			'dry run: nothing was sent, not even a read',
			...sitePart.notes,
			...semantics(plan),
			...(plan.skipped.length === 0
				? []
				: [`left out of every push: ${plan.skipped.join(', ')}`])
		];
		const report = {
			dryRun: true,
			kind: plan.kind,
			root: plan.root,
			requests: routes.length,
			routes,
			files: fileRows(plan),
			notes
		};
		emit(ctx.io, opts.globals.json, report, () => [
			...table(
				['path', 'bytes'],
				fileRows(plan).map((f) => [f.path, String(f.bytes)])
			),
			'',
			`${routes.length} request(s):`,
			...routes.map((r) => `  ${r.method} ${r.path}  ${r.detail}`),
			...notes.map((n) => `note: ${n}`)
		]);
		return;
	}

	needYes(opts.globals, 'a push replaces the code the site runs');
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, target);
	if (site.kind !== SITE_KIND[plan.kind]) {
		throw new UsageError(
			`${site.name} is a ${site.kind} site, and this is a ${plan.kind} project; a ${plan.kind} project goes to a ${SITE_KIND[plan.kind]} site`
		);
	}
	const history = await listRevisions(session.client, session.org, site.id);
	const replaces = history.find((r) => r.current) ?? null;
	if (replaces !== null) {
		ctx.io.err(`push: the site runs ${revisionLabel(replaces)} now`);
	}

	if (plan.kind === 'worker') {
		await pushWorker(ctx, session, site.id, plan, archive as Uint8Array, opts);
		return;
	}
	await pushDrupal(ctx, session, site.id, plan, opts);
}

function revisionLabel(r: RevisionView): string {
	const what = r.version ?? r.release ?? r.id;
	return `${r.kind} ${what}${r.note === null ? '' : ` (${r.note})`}`;
}

async function pushWorker(
	ctx: Context,
	session: Awaited<ReturnType<typeof openSession>>,
	siteId: string,
	plan: WorkerPlan,
	archive: Uint8Array,
	opts: SitesPushOptions
): Promise<void> {
	const intake = await uploadBundle(
		session.client,
		session.org,
		archive,
		`${basename(plan.root) || 'build'}.tar.gz`
	);
	for (const f of intake.findings.filter((x) => x.severity !== 'blocking')) {
		ctx.io.err(`push: ${f.severity} ${f.code}: ${f.reason}`);
	}
	const blocking = intake.findings.filter((f) => f.severity === 'blocking');
	if (!intake.deployable || intake.bundleId === null) {
		throw new DashboardError(
			'dashboard-unprocessable',
			`the dashboard did not accept the bundle: ${
				blocking.length === 0
					? 'it is not deployable'
					: blocking.map((f) => `${f.code} (${f.reason})`).join('; ')
			}`,
			{ report: { intake } }
		);
	}
	const op = await updateBundle(
		session.client,
		session.org,
		siteId,
		intake.bundleId,
		newIdempotencyKey()
	);
	await settle(ctx, session, op, opts);
}

async function pushDrupal(
	ctx: Context,
	session: Awaited<ReturnType<typeof openSession>>,
	siteId: string,
	plan: DrupalPlan,
	opts: SitesPushOptions
): Promise<void> {
	const results: { package: string; operation: OperationView }[] = [];
	for (const [i, pkg] of plan.packages.entries()) {
		const note = (opts.note ?? `Pushed with drangler: ${pkg.name}`).trim();
		ctx.io.err(`push: sending ${pkg.name} (${i + 1} of ${plan.packages.length})`);
		let op = await modifyFiles(
			session.client,
			session.org,
			siteId,
			{ files: pkg.files, note },
			newIdempotencyKey()
		);
		const last = i === plan.packages.length - 1;
		if (!last || opts.wait === true) {
			// the site runs one change at a time, so the next package waits for this one
			op = await follow(ctx, session, op.id, opts);
			if (op.status !== 'succeeded') {
				results.push({ package: pkg.name, operation: op });
				finish(
					ctx,
					opts.globals,
					{ requests: results.length, operations: results },
					() => results.flatMap((r) => [`${r.package}:`, ...operationLines(r.operation)]),
					new DashboardError(
						'dashboard-operation-failed',
						`${pkg.name} ended as ${op.status}; ${plan.packages.length - results.length} package(s) were not sent`,
						{ next: op.status === 'failed' ? `drangler ops retry ${op.id}` : null }
					)
				);
			}
		}
		results.push({ package: pkg.name, operation: op });
	}
	if (results.length === 1 && results[0] !== undefined && opts.wait !== true) {
		await settle(ctx, session, results[0].operation, opts);
		return;
	}
	const unfinished = results.filter((r) => r.operation.status !== 'succeeded');
	const report = {
		requests: results.length,
		operations: results.map((r) => ({ package: r.package, operation: r.operation })),
		next: unfinished.map((r) => `drangler ops watch ${r.operation.id}`)
	};
	if (results.length === 1 && results[0] !== undefined) {
		return reportEnd(ctx, opts.globals, results[0].operation);
	}
	finish(ctx, opts.globals, report, () => [
		`${results.length} request(s) sent`,
		...table(
			['package', 'operation', 'status'],
			results.map((r) => [r.package, r.operation.id, r.operation.status])
		),
		...report.next.map((n) => `next: ${n}`)
	]);
}

// #endregion

// #region history

export async function runSitesRevisions(
	ctx: Context,
	ref: string | undefined,
	opts: DashboardCommandOptions
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, siteRef(opts.globals, ref));
	const revisions = await listRevisions(session.client, session.org, site.id);
	const report = { site: { id: site.id, name: site.name }, revisions };
	emit(ctx.io, opts.globals.json, report, () =>
		revisions.length === 0
			? ['no revisions']
			: table(
					['revision', 'kind', 'version', 'note', 'created', 'now'],
					revisions.map((r) => [
						r.id,
						r.kind,
						dash(r.version ?? r.release),
						dash(r.note),
						new Date(r.createdAt).toISOString(),
						r.current ? 'yes' : ''
					])
				)
	);
}

export async function runSitesRevert(
	ctx: Context,
	revision: string,
	ref: string | undefined,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	if (opts.globals.dryRun) {
		const site = sitePath(siteRef(opts.globals, ref));
		return dryRun(ctx, flags, (org) => ({
			method: 'POST',
			path: `/api/v1/orgs/${org}/sites/${site.id}/modify/rollback`,
			body: { revision },
			notes: [
				...site.notes,
				'a real run reads the code history first: an edit goes through this route, and a release goes through the release rollback instead'
			]
		}));
	}
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, siteRef(opts.globals, ref));
	const history = await listRevisions(session.client, session.org, site.id);
	const found = history.find((r) => r.id === revision);
	if (found === undefined) {
		throw new DashboardError(
			'dashboard-not-found',
			`${site.name} has no revision ${revision}; \`drangler sites revisions\` lists them`
		);
	}
	if (found.kind === 'release') {
		if (found.release === null) {
			throw new UsageError(`revision ${revision} names no release to go back to`);
		}
		return runSitesRollback(ctx, site.id, { ...flags, release: found.release });
	}
	if (!found.bundle) {
		throw new UsageError(
			`revision ${revision} is an edit that did not keep its files, so the site cannot go back to it`
		);
	}
	needYes(opts.globals, 'a revert puts the files of an earlier edit back on the site');
	const op = await rollbackEdit(
		session.client,
		session.org,
		site.id,
		revision,
		newIdempotencyKey()
	);
	await settle(ctx, session, op, opts);
}

// #endregion
