import {
	detectProject,
	manifestRev,
	packageOf,
	selectPackageFiles
} from '@drupflare/buildsmith/migrate';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { DranglerError, FindingError, UsageError } from '../errors';
import { emit, kv, table } from '../format';
import { declare, uploadPackage } from '../modify/upload';
import { pause, type OwnerTarget } from '../owner';
import { planBuild, runPlan, type BuildOptions, type BuildReport } from '../workspace/build';
import {
	assertUsable,
	readState,
	resolveWorkspace,
	type WorkspaceOptions
} from '../workspace/layout';
import { pinRelease, resolveSource } from '../workspace/source';
import {
	DEFAULT_CONFIG,
	GATES,
	validateWorkspace,
	type CheckId,
	type ValidationReport
} from '../workspace/validate';

/** a branch tip and a tarball or a source build name different bytes, so asking for both is a usage error */
export function refuseEdgeWith(opts: {
	edge?: string | undefined;
	from?: string | undefined;
	fromSource?: boolean | undefined;
}): void {
	if (opts.edge === undefined) return;
	if (opts.from !== undefined || opts.fromSource === true) {
		throw new UsageError(
			'--edge takes the rolling payload of a branch tip; --from and --from-source name other bytes',
			'drop --edge, or drop --from and --from-source'
		);
	}
}

export interface BuildCommandOptions extends WorkspaceOptions, BuildOptions {
	source?: string;
	ref?: string;
	globals: GlobalOptions;
}

/**
 * Turns nothing into a deployable `drupflare/worker` tree, and resumes rather than repeating.
 *
 * The steps are a clone, a `bun install` and a `bun run hydrate`, which is what `PUBLISHING.md`
 * documents as the path from `git clone` to `wrangler deploy`. drangler does not reimplement any of
 * it: the checkout is where the pack format, the payload manifest and the asset plan live, and
 * running that repository's own scripts inside a clone of it is what keeps there being one copy.
 */
export async function runBuildCommand(ctx: Context, opts: BuildCommandOptions): Promise<void> {
	const location = resolveWorkspace(ctx, opts, opts.globals.config);
	const state = readState(ctx.files, location.path);
	assertUsable(state);
	refuseEdgeWith(opts);
	const stated =
		opts.ref !== undefined ||
		ctx.env.DRANGLER_WORKER_REF !== undefined ||
		opts.edge !== undefined;
	const resolved = resolveSource(ctx.env, opts.source, opts.ref, opts.edge);
	const source =
		opts.globals.dryRun || (state.checkout && opts.refresh !== true)
			? resolved
			: await pinRelease(ctx.runner, resolved, stated);

	const steps = planBuild(state, source, opts);
	if (opts.globals.dryRun) {
		const report = {
			workspace: location.path,
			origin: location.origin,
			source: { url: source.url, ref: source.ref, local: source.local, from: source.from },
			steps: steps.map((s) => ({
				id: s.id,
				command: s.command.join(' '),
				run: s.run,
				reason: s.reason
			}))
		};
		emit(ctx.io, opts.globals.json, report, () => [
			`dry run against ${location.path} (${location.origin}); nothing was executed`,
			'',
			...renderSteps(report.steps)
		]);
		return;
	}

	const report = await runPlan(ctx, steps, location.path, source);
	emit(ctx.io, opts.globals.json, report, () => renderBuild(report, location.origin));
}

function renderSteps(steps: BuildReport['steps']): string[] {
	return table(
		['step', 'run', 'reason'],
		steps.map((s) => [s.id, s.run ? 'yes' : 'skip', s.reason])
	).concat(['', ...steps.filter((s) => s.run).map((s) => `  $ ${s.command}`)]);
}

function renderBuild(report: BuildReport, origin: string): string[] {
	const lines = [
		...kv([
			['workspace', `${report.workspace} (${origin})`],
			['source', `${report.source.url} @ ${report.source.ref} (${report.source.from})`]
		]),
		'',
		...table(
			['step', 'ran', 'reason'],
			report.steps.map((s) => [s.id, s.run ? 'yes' : 'skip', s.reason])
		)
	];
	lines.push(
		'',
		report.resumed
			? 'nothing to do; the workspace was already built'
			: 'built. next: drangler validate, then drangler dev'
	);
	return lines;
}

export interface ValidateCommandOptions extends WorkspaceOptions {
	config?: string;
	only?: string;
	globals: GlobalOptions;
}

/** the check names `--only` accepts, so a typo is a usage error rather than a silent no-op */
const CHECK_NAMES: readonly CheckId[] = ['workspace', 'artifacts', 'config', 'scrub', 'bundle'];

export function parseChecks(value: string | undefined): readonly CheckId[] | undefined {
	if (value === undefined) return undefined;
	const wanted = value
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	const unknown = wanted.filter((s) => !CHECK_NAMES.includes(s as CheckId));
	if (unknown.length > 0) {
		throw new UsageError(
			`unknown check(s) ${unknown.join(', ')}; expected ${CHECK_NAMES.join(', ')}`
		);
	}
	return wanted as CheckId[];
}

/** Everything that has to hold before `dev` or `deploy` will do anything. */
export async function runValidateCommand(
	ctx: Context,
	opts: ValidateCommandOptions
): Promise<void> {
	const location = resolveWorkspace(ctx, opts, opts.globals.config);
	const only = parseChecks(opts.only);
	const report = await validateWorkspace(ctx, location.path, {
		...(only === undefined ? {} : { only }),
		...(opts.config === undefined ? {} : { config: opts.config })
	});
	emit(ctx.io, opts.globals.json, report, () => renderValidation(report));
	throwOnFindings(report);
}

function renderValidation(report: ValidationReport): string[] {
	const lines = [
		...kv([
			['workspace', report.workspace],
			['config', report.config]
		]),
		'',
		...table(
			['check', 'result', 'what'],
			report.checks.map((c) => [c.id, verdictOf(c.ran, c.ok), c.title])
		)
	];
	for (const check of report.checks) {
		if (check.ran && check.ok) continue;
		lines.push('', `${check.id}: ${check.title}`);
		for (const line of check.detail.split('\n')) lines.push(`  ${line}`);
		if (check.fix !== null) lines.push(`  fix: ${check.fix}`);
	}
	if (report.ok && report.skipped.length === 0) {
		lines.push('', 'every check passed; the workspace is ready to deploy');
	}
	return lines;
}

/** `not run` is its own column value; a check that could not be made must not read as a pass */
function verdictOf(ran: boolean, ok: boolean): string {
	return !ran ? 'not run' : ok ? 'ok' : 'FAIL';
}

function throwOnFindings(report: ValidationReport): void {
	if (report.failed.length > 0) {
		throw new FindingError(
			'validation',
			`${report.failed.length} check(s) failed: ${report.failed.join(', ')}`
		);
	}
	if (report.skipped.length > 0) {
		throw new FindingError(
			'validation-incomplete',
			`${report.skipped.length} check(s) could not run: ${report.skipped.join(', ')}`
		);
	}
}

export interface RunCommandOptions extends WorkspaceOptions {
	config?: string;
	/** build the workspace first when it is not there; on by default */
	build?: boolean;
	/** skip the gate; the flag exists so a user is never stuck behind drangler's own opinion */
	skipValidate?: boolean;
	source?: string;
	ref?: string;
	from?: string;
	/** rebuild the artifacts in the checkout rather than letting hydrate decide */
	fromSource?: boolean;
	/** fail when no payload exists, rather than building from source */
	payloadOnly?: boolean;
	/** the branch whose rolling payload to take instead of a release */
	edge?: string;
	/** local module projects to mount into the dev site; repeatable */
	modify?: string[];
	/** re-upload on change; on by default when --modify is given */
	watch?: boolean;
	/** how long between change polls, in ms */
	interval?: string | number;
	/** passed through to wrangler, and used to build the dev site origin */
	port?: string | number;
	/** stops the wrangler child when it aborts; see RunOptions.signal */
	signal?: AbortSignal;
	globals: GlobalOptions;
}

/** the port `wrangler dev` listens on when nothing says otherwise */
export const DEV_PORT = 8787;

/** how often a `--watch` mount re-reads the local tree */
export const DEV_WATCH_INTERVAL_MS = 2_000;

/**
 * Boots a local Drupal, building the workspace first if there is not one.
 *
 * RESUMABLE THE WAY `wrangler dev` IS. The second run reuses the workspace, because every build step
 * asks the disk whether its output exists rather than asking a lock file whether it ran -- so an
 * interrupted first run resumes at the step that did not finish, and a finished one re-clones and
 * re-downloads nothing.
 */
export async function runDevCommand(
	ctx: Context,
	extra: readonly string[],
	opts: RunCommandOptions
): Promise<void> {
	await runWrangler(ctx, 'dev', extra, opts);
}

/** Deploys the workspace to the caller's own Cloudflare account, through their own wrangler. */
export async function runDeployCommand(
	ctx: Context,
	extra: readonly string[],
	opts: RunCommandOptions
): Promise<void> {
	await runWrangler(ctx, 'deploy', extra, opts);
}

/**
 * The shared path: ensure a workspace, gate it, then hand the terminal to wrangler.
 *
 * The credential is wrangler's own and drangler never reads it. That is why this wraps the binary
 * rather than calling the REST API: a deploy that went through drangler's own HTTP client would need
 * a token with write scope, which is a strictly worse thing to ask a user for than the login they
 * already have.
 */
async function runWrangler(
	ctx: Context,
	verb: 'dev' | 'deploy',
	extra: readonly string[],
	opts: RunCommandOptions
): Promise<void> {
	const location = resolveWorkspace(ctx, opts, opts.globals.config);
	const state = readState(ctx.files, location.path);
	assertUsable(state);
	refuseEdgeWith(opts);
	const stated =
		opts.ref !== undefined ||
		ctx.env.DRANGLER_WORKER_REF !== undefined ||
		opts.edge !== undefined;
	const resolved = resolveSource(ctx.env, opts.source, opts.ref, opts.edge);
	const source = state.checkout ? resolved : await pinRelease(ctx.runner, resolved, stated);

	if (opts.build !== false) {
		const steps = planBuild(state, source, {
			...(opts.from === undefined ? {} : { from: opts.from }),
			...(opts.fromSource === true ? { fromSource: true } : {}),
			...(opts.payloadOnly === true ? { payloadOnly: true } : {}),
			...(opts.edge === undefined ? {} : { edge: opts.edge })
		});
		if (steps.some((s) => s.run)) await runPlan(ctx, steps, location.path, source);
	}

	if (opts.skipValidate !== true) {
		const report = await validateWorkspace(ctx, location.path, {
			only: GATES[verb],
			...(opts.config === undefined ? {} : { config: opts.config })
		});
		if (!report.ok || report.skipped.length > 0) {
			for (const line of renderValidation(report)) ctx.io.err(line);
			throwOnFindings(report);
		}
	}

	const config = opts.config ?? DEFAULT_CONFIG;
	const port = opts.port === undefined ? DEV_PORT : Number(opts.port);
	const args = [
		'wrangler',
		verb,
		'-c',
		config,
		...(verb === 'dev' && opts.port !== undefined ? ['--port', String(port)] : []),
		...extra
	];
	ctx.io.out(`${location.path}$ bunx ${args.join(' ')}`);

	// resolved BEFORE the terminal is handed over, so a directory that is not a module project is
	// refused while there is still something to read the refusal on
	const projects =
		verb === 'dev' ? (opts.modify ?? []).map((dir) => detectProject(ctx.files, dir)) : [];
	const stop = stopper();
	const mounting =
		projects.length === 0
			? null
			: mountModules(ctx, projects, {
					origin: `http://localhost:${port}`,
					watch: opts.watch !== false,
					intervalMs:
						opts.interval === undefined ? DEV_WATCH_INTERVAL_MS : Number(opts.interval),
					timeoutMs: opts.globals.timeoutMs,
					token: opts.globals.config.token.value,
					stop
				}).catch((e: unknown) => {
					ctx.io.err(`drangler: ${e instanceof Error ? e.message : String(e)}`);
				});

	const code = await ctx.runner.spawn('bunx', args, {
		cwd: location.path,
		signal: opts.signal
	});
	stop.stop();
	if (mounting !== null) await mounting;
	if (code !== 0) {
		throw new DranglerError('wrangler', `wrangler ${verb} exited ${code}`);
	}
}

interface Stopper {
	stopped(): boolean;
	stop(): void;
	/** resolves the moment `stop()` is called, so a poll can wait without outliving the server */
	promise: Promise<void>;
}

function stopper(): Stopper {
	let stopped = false;
	let release = (): void => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		stopped: () => stopped,
		stop: () => {
			stopped = true;
			release();
		},
		promise
	};
}

interface MountOptions {
	origin: string;
	watch: boolean;
	intervalMs: number;
	timeoutMs: number;
	/** a token for a dev site somebody already claimed; a fresh one is claimed here instead */
	token: string | null;
	stop: Stopper;
}

/**
 * Mounts local module projects into the dev site, once the server is listening.
 *
 * Runs alongside `wrangler dev` rather than before it, because the object it uploads into does not
 * exist until the server is up. The dev site's owner token is minted here and held in memory for
 * the life of the process; it is never written to disk, because a local dev credential in a config
 * file outlives the server it belonged to.
 *
 * Watching POLLS the manifest rather than subscribing to the filesystem. A real watcher would be a
 * sixth seam on `Context` and the poll answers the same question: has the revision this tree would
 * produce changed.
 */
async function mountModules(
	ctx: Context,
	projects: readonly ReturnType<typeof detectProject>[],
	opts: MountOptions
): Promise<void> {
	const token = await claimDevSite(ctx, opts);
	if (token === null) return;
	const owner: OwnerTarget = {
		origin: opts.origin,
		// the site names itself; `wrangler dev` serves localhost, which resolves to its own fallback
		site: null,
		token,
		timeoutMs: opts.timeoutMs
	};
	const seen = new Map<string, string>();

	for (;;) {
		for (const project of projects) {
			if (opts.stop.stopped()) return;
			const pkg = packageOf(project);
			const selection = await selectPackageFiles(ctx.files, pkg);
			const rev = manifestRev(await declare(selection));
			if (seen.get(pkg.name) === rev) continue;
			seen.set(pkg.name, rev);
			const result = await uploadPackage(ctx, owner, pkg, selection, {
				label: `dev mount from ${project.dir}`,
				origin: project.dir
			});
			ctx.io.err(
				result.error === null
					? `mounted ${pkg.name} at ${pkg.mount} (rev ${result.rev?.slice(0, 8) ?? '-'})`
					: `${pkg.name}: ${result.error}`
			);
		}
		if (!opts.watch || opts.stop.stopped()) return;
		await Promise.race([pause(opts.intervalMs), opts.stop.promise]);
		if (opts.stop.stopped()) return;
	}
}

/** waits for the port, then claims the dev site, or reports why nothing could be mounted */
async function claimDevSite(ctx: Context, opts: MountOptions): Promise<string | null> {
	const url = `${opts.origin}/firstrun`;
	for (;;) {
		if (opts.stop.stopped()) return null;
		try {
			const reported = await ctx.fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs) });
			const body = (await reported.json()) as { configured?: boolean };
			if (body.configured === true) {
				if (opts.token !== null) return opts.token;
				ctx.io.err(
					'the dev site is already claimed and no --token was given, so nothing was mounted'
				);
				return null;
			}
			const claimed = await ctx.fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ siteName: 'drangler dev' }),
				signal: AbortSignal.timeout(opts.timeoutMs)
			});
			const minted = (await claimed.json()) as { ownerToken?: string };
			if (typeof minted.ownerToken === 'string' && minted.ownerToken !== '') {
				return minted.ownerToken;
			}
			ctx.io.err(
				'the dev site did not return an owner token, because it already holds one and keeps only a hash; pass --token, so nothing was mounted'
			);
			return null;
		} catch {
			// the server is not listening yet, which is the normal case for the first few ticks
			await Promise.race([pause(opts.intervalMs), opts.stop.promise]);
		}
	}
}
