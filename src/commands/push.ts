import {
	detectProject,
	packageOf,
	selectPackageFiles,
	type DetectedPackage,
	type DetectedProject,
	type PackageSelection
} from '@drupflare/buildsmith/migrate';
import { join, resolve } from 'node:path';
import { readDashboardLink, readModule } from '../config/file';
import type { Context } from '../context';
import { locate } from '../dashboard/place';
import { DranglerError, FindingError, UsageError } from '../errors';
import { emit } from '../format';
import { checkPackage, type CheckReport } from '../modify/check';
import { refuseGitSource, refusePartial, siteRemotes } from '../modify/source';
import { declare, uploadPackage, type UploadResult } from '../modify/upload';
import { ownerCall, ownerTarget, type OwnerTarget } from '../owner';
import { runDashboardPush, type DashboardPushOptions } from './dashboard-push';
import { compareManifest, gitSubject, projectDir, renderCheck, renderUpload } from './modify';

export interface PushOptions extends DashboardPushOptions {
	/** a project folder, as `--dir`; the positional path wins */
	dir?: string | undefined;
	/** the one package, as `--package` */
	package?: string | undefined;
	php?: string | undefined;
	deps?: boolean | undefined;
	/** send despite a check finding */
	force?: boolean | undefined;
	/** skip the site's boot check on each commit; the caller verifies once after its batch */
	deferVerify?: boolean | undefined;
}

export interface PlannedPackage {
	pkg: DetectedPackage;
	selection: PackageSelection;
}

export interface PushPlan {
	project: DetectedProject;
	packages: PlannedPackage[];
}

// modules go first, since a theme or a profile can depend on one
const TREE_ORDER = ['modules', 'themes', 'profiles'];
const treeRank = (pkg: DetectedPackage): number => {
	const at = TREE_ORDER.indexOf(pkg.mount.split('/')[0]!);
	return at === -1 ? TREE_ORDER.length : at;
};

/** every package that is the project's own; contrib comes from a registry, not from this disk */
const ownCode = (project: DetectedProject): DetectedPackage[] =>
	project.packages
		.filter((pkg) => !`${pkg.dir.slice(project.dir.length)}/`.includes('/contrib/'))
		.sort((a, b) => treeRank(a) - treeRank(b));

/** the packages a folder holds and the files of each, which is what either transport sends */
export async function planPush(
	ctx: Context,
	dir: string,
	only: readonly string[] | undefined
): Promise<PushPlan> {
	let project: DetectedProject;
	try {
		project = detectProject(ctx.files, dir);
	} catch (error) {
		if (['wrangler.jsonc', 'wrangler.json'].some((name) => ctx.files.exists(join(dir, name)))) {
			throw new UsageError(
				`${dir} is a Worker project; \`drangler deploy --to <site>\` sends it`,
				'drangler deploy --to <site>'
			);
		}
		throw error;
	}
	const wanted =
		only === undefined ? ownCode(project) : only.map((name) => packageOf(project, name));
	if (wanted.length === 0) throw new UsageError(`no module, theme or profile under ${dir}`);
	const packages: PlannedPackage[] = [];
	for (const pkg of wanted) {
		const selection = await selectPackageFiles(ctx.files, pkg);
		refusePartial(pkg.name, selection.refused);
		packages.push({ pkg, selection });
	}
	const left = packages.flatMap((p) =>
		p.selection.skipped.map((file) => `${p.pkg.mount}/${file.path}`)
	);
	if (left.length > 0) {
		ctx.io.err(
			`push: ${left.length} file(s) the site does not mount were left out, such as ${left[0]}`
		);
	}
	return { project, packages };
}

/** what a dry run would change, from the manifest the site last committed */
async function preview(ctx: Context, owner: OwnerTarget, result: UploadResult, p: PlannedPackage) {
	const live = await ownerCall(ctx, owner, '/modify', {
		params: { action: 'manifest', package: p.pkg.name, rev: 'active' }
	});
	if (live.status >= 400) {
		result.notes.push('this package has no stored revision, so the paths cannot be listed');
		return;
	}
	const manifest = (live.body['manifest'] as Record<string, string> | undefined) ?? {};
	result.changes = compareManifest(manifest, await declare(p.selection)).changes;
}

/** the owner-token transport: each package is checked, then planned, sent and committed */
async function pushToSite(ctx: Context, plan: PushPlan, opts: PushOptions): Promise<void> {
	const owner = ownerTarget(opts.globals);
	refuseGitSource(await siteRemotes(ctx, owner));

	// every package is checked before any is sent, so a finding stops the whole push
	const checks: CheckReport[] = [];
	for (const { pkg, selection } of plan.packages) {
		checks.push(
			await checkPackage(ctx, plan.project, pkg, selection, {
				...(opts.php === undefined ? {} : { php: opts.php }),
				...(opts.deps === true ? { deps: true, owner } : {})
			})
		);
	}
	const failed = checks.filter((check) => !check.ok);
	if (failed.length > 0 && opts.force !== true) {
		emit(ctx.io, opts.globals.json, failed.length === 1 ? failed[0] : { checks }, () =>
			failed.flatMap(renderCheck)
		);
		throw new FindingError(
			'modify-check',
			`${failed.flatMap((c) => c.findings).length} finding(s) on ${failed.map((c) => c.package).join(', ')}; pass --force to push anyway`
		);
	}

	const label =
		opts.note ?? (await gitSubject(ctx, plan.project)) ?? `upload from ${plan.project.dir}`;
	const sent: (UploadResult & { check: CheckReport; refused: unknown })[] = [];
	for (const [i, planned] of plan.packages.entries()) {
		const result = await uploadPackage(ctx, owner, planned.pkg, planned.selection, {
			label,
			origin: plan.project.dir,
			...(opts.deferVerify === true ? { verify: false } : {}),
			...(opts.globals.dryRun ? { dryRun: true } : {})
		});
		if (opts.globals.dryRun) await preview(ctx, owner, result, planned);
		sent.push({ ...result, check: checks[i]!, refused: planned.selection.refused });
		// the next package may depend on this one
		if (result.error !== null) break;
	}
	emit(ctx.io, opts.globals.json, sent.length === 1 ? sent[0] : { packages: sent }, () =>
		sent.flatMap((result) => renderUpload(result, label))
	);

	const broken = sent.find((result) => result.error !== null);
	if (broken !== undefined) {
		const left = plan.packages.length - sent.length;
		throw new DranglerError(
			'modify',
			left === 0 ? broken.error! : `${broken.error}; ${left} package(s) were not sent`
		);
	}
	if (failed.length > 0) {
		throw new FindingError(
			'modify-check',
			`${failed.flatMap((c) => c.findings).length} finding(s) were overridden by --force`
		);
	}
}

/** whether a change goes through the dashboard rather than to the site with its owner token */
export const dashboardBound = (globals: PushOptions['globals'], to: string | undefined): boolean =>
	to !== undefined || readDashboardLink(globals.config)?.link.site !== undefined;

/**
 * Makes a site's code match a folder.
 *
 * A project linked to a dashboard site, or `--to`, goes through the dashboard; anything else goes to
 * the site itself with its owner token. A module, theme or profile the folder does not hold is left
 * alone.
 */
export async function runPush(
	ctx: Context,
	path: string | undefined,
	opts: PushOptions
): Promise<void> {
	const dir = path === undefined ? projectDir(ctx, opts) : resolve(ctx.cwd, path);
	const configured = readModule(opts.globals.config).package ?? undefined;
	const one = opts.package ?? configured;
	const plan = await planPush(ctx, dir, opts.only ?? (one === undefined ? undefined : [one]));
	// looked up only once the folder is known to be something push sends
	const bound = dashboardBound(opts.globals, opts.to);
	const listed = bound ? null : await locate(ctx, opts.globals);
	await (bound || listed !== null
		? runDashboardPush(ctx, plan, listed === null ? opts : { ...opts, to: listed.site.id })
		: pushToSite(ctx, plan, opts));
}
