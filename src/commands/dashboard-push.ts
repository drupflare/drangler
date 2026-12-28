import { basename } from 'node:path';
import { writeDashboardLink, type DashboardLink } from '../config/file';
import type { Context } from '../context';
import { newIdempotencyKey } from '../dashboard/client';
import { dashboardOrigin, DEFAULT_DASHBOARD_URL, readStored } from '../dashboard/credentials';
import { DashboardError } from '../dashboard/errors';
import { applyLink, siteRef } from '../dashboard/link';
import {
	listRemotes,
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
	defaultNote,
	editPackages,
	planWorker,
	SITE_KIND,
	type EditPackage,
	type ProjectKind,
	type WorkerPlan
} from '../dashboard/push';
import { resolveSite, type OperationView } from '../dashboard/routes';
import { openSession } from '../dashboard/session';
import { UsageError } from '../errors';
import { bytes, emit, kv, table } from '../format';
import { refuseGitSource } from '../modify/source';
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
import type { PushPlan } from './push';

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
			['next', 'drangler push']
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

export interface DashboardPushOptions extends DashboardCommandOptions, WaitFlags {
	to?: string | undefined;
	note?: string | undefined;
	only?: string[] | undefined;
}

const orgPlaceholder = '{organization}';

interface Route {
	method: string;
	path: string;
	detail: string;
}

/** the site a change goes to, and the organization as far as it is known without a request */
async function addressed(ctx: Context, opts: DashboardPushOptions) {
	const flags = applyLink(ctx, opts.globals, opts);
	const target = siteRef(opts.globals, opts.to);
	const site = sitePath(target);
	const stored = await readStored(ctx, dashboardOrigin(ctx, flags.dashboardUrl)).catch(
		() => null
	);
	const org = flags.org?.trim() || stored?.credential.organization || orgPlaceholder;
	return { flags, target, site, base: `/api/v1/orgs/${org}` };
}

function reportDryRun(
	ctx: Context,
	opts: DashboardPushOptions,
	report: { kind: string; root: string },
	files: { path: string; bytes: number }[],
	routes: Route[],
	notes: string[]
): void {
	emit(
		ctx.io,
		opts.globals.json,
		{ dryRun: true, ...report, requests: routes.length, routes, files, notes },
		() => [
			...table(
				['path', 'bytes'],
				files.map((f) => [f.path, String(f.bytes)])
			),
			'',
			`${routes.length} request(s):`,
			...routes.map((r) => `  ${r.method} ${r.path}  ${r.detail}`),
			...notes.map((n) => `note: ${n}`)
		]
	);
}

/** opens the site and refuses one whose kind this project cannot replace */
async function openSite(
	ctx: Context,
	opts: DashboardPushOptions,
	flags: DashboardPushOptions,
	target: string,
	kind: ProjectKind
) {
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, target);
	if (site.kind !== SITE_KIND[kind]) {
		throw new UsageError(
			`${site.name} is a ${site.kind} site, and this is a ${kind} project; a ${kind} project goes to a ${SITE_KIND[kind]} site`
		);
	}
	// a site connected to git or artifacts takes its code only from there
	refuseGitSource(await listRemotes(session.client, session.org, site.id));
	const history = await listRevisions(session.client, session.org, site.id);
	const replaces = history.find((r) => r.current) ?? null;
	if (replaces !== null) {
		const verb = kind === 'worker' ? 'deploy' : 'push';
		ctx.io.err(`${verb}: the site runs ${revisionLabel(replaces)} now`);
	}
	return { session, site };
}

/** `drangler push` through the dashboard: one edit request per module, theme or profile */
export async function runDashboardPush(
	ctx: Context,
	plan: PushPlan,
	opts: DashboardPushOptions
): Promise<void> {
	const packages = editPackages(ctx.files, plan.packages, opts.note);
	const root = plan.project.dir;
	const { flags, target, site: sitePart, base } = await addressed(ctx, opts);
	const routes = packages.map((p) => ({
		method: 'POST',
		path: `${base}/sites/${sitePart.id}/modify`,
		detail: `${p.tree}/custom/${p.name}: ${p.files.length} file(s), ${bytes(p.requestBytes)}`
	}));
	ctx.io.err(
		`push: Drupal project in ${root}: ${packages.length} package(s), ${packages.reduce((n, p) => n + p.files.length, 0)} file(s)`
	);
	for (const r of routes) ctx.io.err(`push: ${r.method} ${r.path} (${r.detail})`);

	if (opts.globals.dryRun) {
		reportDryRun(
			ctx,
			opts,
			{ kind: 'drupal', root },
			packages.flatMap((p) =>
				p.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) }))
			),
			routes,
			[
				'dry run: nothing was sent, not even a read',
				...sitePart.notes,
				'each module, theme or profile is sent whole: a file of it that the local folder lacks is removed from the site',
				'a module, theme or profile that is not in the local folder is left alone',
				'a restore point is taken first, and the site puts the old files back if the new ones fail to boot',
				'a real run first refuses a site that takes its code from git'
			]
		);
		return;
	}

	const { session, site } = await openSite(ctx, opts, flags, target, 'drupal');
	await sendPackages(ctx, session, site.id, packages, opts);
}

/** a Worker project built here, uploaded as a bundle and put on a dashboard site */
export async function runWorkerDeploy(
	ctx: Context,
	dir: string,
	opts: DashboardPushOptions
): Promise<void> {
	const plan = planWorker(ctx.files, dir);
	// the size of the tree is checked first, so a build that cannot fit is not compressed
	checkWorkerLimits(plan, null);
	const archive = buildArchive(ctx.files, plan);
	checkWorkerLimits(plan, archive.length);

	const { flags, target, site: sitePart, base } = await addressed(ctx, opts);
	const routes = [
		{
			method: 'POST',
			path: `${base}/custom-bundles`,
			detail: `the build as a .tar.gz, ${bytes(archive.length)}`
		},
		{
			method: 'POST',
			path: `${base}/sites/${sitePart.id}/bundle`,
			detail: 'the uploaded bundle id'
		}
	];
	ctx.io.err(
		`deploy: worker project in ${plan.root}: ${plan.config}, main ${plan.main}, ${plan.files.length} file(s)`
	);
	for (const r of routes) ctx.io.err(`deploy: ${r.method} ${r.path} (${r.detail})`);

	if (opts.globals.dryRun) {
		reportDryRun(ctx, opts, { kind: 'worker', root: plan.root }, plan.files, routes, [
			'dry run: nothing was sent, not even a read',
			...sitePart.notes,
			'the new bundle replaces the one the site runs, and the earlier bundle stays in the code history',
			'the site keeps its stores; an update that drops or renames a stateful class is refused',
			...(plan.skipped.length === 0
				? []
				: [`left out of every deploy: ${plan.skipped.join(', ')}`])
		]);
		return;
	}

	const { session, site } = await openSite(ctx, opts, flags, target, 'worker');
	await pushWorker(ctx, session, site.id, plan, archive, opts);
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
	opts: DashboardPushOptions
): Promise<void> {
	const intake = await uploadBundle(
		session.client,
		session.org,
		archive,
		`${basename(plan.root) || 'build'}.tar.gz`
	);
	for (const f of intake.findings.filter((x) => x.severity !== 'blocking')) {
		ctx.io.err(`deploy: ${f.severity} ${f.code}: ${f.reason}`);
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

async function sendPackages(
	ctx: Context,
	session: Awaited<ReturnType<typeof openSession>>,
	siteId: string,
	packages: readonly EditPackage[],
	opts: DashboardPushOptions
): Promise<void> {
	const results: { package: string; operation: OperationView }[] = [];
	for (const [i, pkg] of packages.entries()) {
		const note = (opts.note ?? defaultNote(pkg.name)).trim();
		ctx.io.err(`push: sending ${pkg.name} (${i + 1} of ${packages.length})`);
		let op = await modifyFiles(
			session.client,
			session.org,
			siteId,
			{ files: pkg.files, note },
			newIdempotencyKey()
		);
		const last = i === packages.length - 1;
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
						`${pkg.name} ended as ${op.status}; ${packages.length - results.length} package(s) were not sent`,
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

/** puts back the revision before the current one, which is what `modify rollback` means */
export async function runSitesRevertPrevious(
	ctx: Context,
	ref: string,
	opts: DashboardCommandOptions & WaitFlags
): Promise<void> {
	const flags = applyLink(ctx, opts.globals, opts);
	const session = await openSession(ctx, flags, opts.globals.timeoutMs, opts.sleep);
	const site = await resolveSite(session.client, session.org, ref);
	const history = await listRevisions(session.client, session.org, site.id);
	const current = history.findIndex((r) => r.current);
	const previous = current === -1 ? undefined : history[current + 1];
	if (previous === undefined) {
		throw new UsageError(`${site.name} has no revision before the current one`);
	}
	await runSitesRevert(ctx, previous.id, site.id, opts);
}
