import { payloadName } from '@drupflare/buildsmith/bake';
import type { Context } from '../context';
import { DranglerError } from '../errors';
import { inWorkspace } from './artifacts';
import { NO_PACK_SCRIPT, packScript, SITE_DB_PATH, type WorkspaceState } from './layout';
import { cloneArgs, type WorkerSource } from './source';

export type BuildStepId = 'clone' | 'refresh' | 'install' | 'hydrate';

/** the replay chunks a payload ships for the seed database */
const CHUNKS_PATH = 'assets/drupal-sql';

export interface BuildStep {
	id: BuildStepId;
	/** the argv, so a plan is reviewable before anything runs */
	command: string[];
	/** whether the step will actually be executed */
	run: boolean;
	/** why it will or will not, in a clause the report prints verbatim */
	reason: string;
	/** the payload to write instead of running `command`; `command` runs when there is none */
	load?: { edge?: string; from?: string };
}

export interface BuildOptions {
	/** redo the steps that are skippable, short of re-cloning */
	force?: boolean;
	/** fetch and fast-forward an existing checkout; refuses on a dirty tree */
	refresh?: boolean;
	/** a local payload tarball, written in place of a downloaded one */
	from?: string;
	/** regenerate the artifacts in the checkout rather than letting `hydrate` decide */
	fromSource?: boolean;
	/**
	 * Refuse to build from source; fail instead when there is no payload.
	 *
	 * For a lane that must not spend minutes on a toolchain build it did not ask for -- CI, a
	 * scripted provision. NOT the default: `drangler dev` has to work on a clean machine with no
	 * flags, and before the first release there is no payload to work from, so a default of
	 * `--payload-only` would make the one command that has to work be the one command that cannot.
	 */
	payloadOnly?: boolean;
	/**
	 * Take the rolling payload of this branch's tip from the CDN rather than a release.
	 *
	 * For a checkout of a branch whose version has no release yet, or a prerelease build somebody
	 * wants to try. It is `hydrate --dev=<branch>`, so the checkout decides how the line is resolved.
	 */
	edge?: string;
}

/**
 * The ordered steps a build would run against a given workspace, and which of them are skipped.
 *
 * PURE, and this is the resume decision in one function: a second `drangler build` on a finished
 * workspace produces four skipped steps and touches nothing. `wrangler dev` is resumable because it
 * reuses its state directory; the equivalent here is that every step asks the disk whether its
 * output already exists rather than asking a lock file whether it already ran.
 *
 * `clone` is never re-run by `--force`. Replacing a checkout means deleting one, and drangler has no
 * delete seam; the honest answer to "I want a fresh clone" is a different `--workspace`.
 */
export function planBuild(
	state: WorkspaceState,
	source: WorkerSource,
	opts: BuildOptions = {}
): BuildStep[] {
	const force = opts.force === true;
	const steps: BuildStep[] = [];

	steps.push({
		id: 'clone',
		command: ['git', ...cloneArgs(source, state.path)],
		run: !state.checkout,
		reason: state.checkout
			? 'the workspace is already a drupflare/worker checkout'
			: `cloning ${source.url} at ${source.ref}`
	});

	const refreshable = state.checkout && state.repository;
	steps.push({
		id: 'refresh',
		command: ['git', '-C', state.path, 'fetch', 'origin', source.ref],
		run: opts.refresh === true && refreshable,
		reason:
			opts.refresh !== true
				? 'not asked for; pass --refresh to fetch and fast-forward'
				: !state.checkout
					? 'nothing to refresh; the workspace is being cloned in this run'
					: !state.repository
						? 'the workspace has no .git, so there is nothing to fetch from'
						: `fetching origin ${source.ref}`
	});

	steps.push({
		id: 'install',
		command: ['bun', 'install'],
		run: force || !state.installed,
		reason: force
			? 'forced'
			: state.installed
				? 'node_modules is populated'
				: 'node_modules is empty'
	});

	const from = opts.from;
	const load =
		from !== undefined ? { from } : opts.fromSource === true ? undefined : { edge: opts.edge };
	steps.push({
		id: 'hydrate',
		command:
			from !== undefined
				? ['load-payload', `--from=${from}`]
				: ['bun', 'run', 'hydrate', ...hydrateArgs(opts)],
		run: force || from !== undefined || !state.hydrated,
		...(load === undefined ? {} : { load }),
		reason: force
			? 'forced'
			: from !== undefined
				? `landing the payload at ${from}`
				: state.hydrated
					? 'every generated artifact is already on disk'
					: opts.fromSource === true
						? 'generated artifacts are missing; rebuilding them from source'
						: opts.payloadOnly === true
							? 'generated artifacts are missing; a payload is required'
							: 'generated artifacts are missing'
	});

	return steps;
}

/**
 * Which route the checkout's `hydrate` is told to take, if any.
 *
 * NOTHING BY DEFAULT, which is the whole design. `hydrate` already resolves a payload and falls back
 * to a source build when there is none, and that fallback is what makes `drangler dev` work on a
 * clean machine before any release has been cut -- the state this project is in today. Passing a
 * route here would override a decision the checkout is better placed to make, since only it can see
 * whether a payload answered.
 *
 * A `--from` tarball never reaches `hydrate`; drangler writes it itself. `edge` combines with
 * `--payload-only` only: both say where the bytes come from and what to do when there are none.
 */
export function hydrateArgs(opts: BuildOptions): string[] {
	if (opts.fromSource === true) return ['--from-source'];
	return [
		...(opts.edge === undefined ? [] : [`--dev=${opts.edge}`]),
		...(opts.payloadOnly === true ? ['--payload-only'] : [])
	];
}

/** what a build did, and what it left behind */
export interface BuildReport {
	workspace: string;
	source: { url: string; ref: string; local: boolean; from: string };
	steps: { id: BuildStepId; command: string; run: boolean; reason: string; code?: number }[];
	/** true when every step was skipped, which is the resume case */
	resumed: boolean;
}

/** how long each step is given before the runner gives up on it */
const STEP_TIMEOUT_MS: Record<BuildStepId, number> = {
	clone: 15 * 60_000,
	refresh: 5 * 60_000,
	install: 15 * 60_000,
	hydrate: 30 * 60_000
};

/**
 * Runs a plan, stopping at the first non-zero exit.
 *
 * Steps go through `spawn` rather than `run`: a clone and a hydrate are minutes of progress output
 * a user needs to see, and their output is never parsed. The one exception is the dirty-tree check
 * below, whose output IS the data.
 *
 * The step lines go to STDERR for the same reason: stdout carries the report, and `build --json`
 * promises one parseable object there.
 */
export async function runPlan(
	ctx: Context,
	steps: readonly BuildStep[],
	workspace: string,
	source: WorkerSource
): Promise<BuildReport> {
	const done: BuildReport['steps'] = [];
	for (const step of steps) {
		const rendered = step.command.join(' ');
		if (!step.run) {
			done.push({ id: step.id, command: rendered, run: false, reason: step.reason });
			continue;
		}
		if (step.id === 'refresh') await assertClean(ctx, workspace);

		const loaded = step.load === undefined ? null : await load(ctx, workspace, step.load);
		if (loaded !== null) {
			done.push({ id: step.id, command: loaded, run: true, reason: step.reason, code: 0 });
			continue;
		}

		// progress, not the report; on stdout it would sit in front of `build --json`'s one object
		ctx.io.err(`${step.id}: ${rendered}`);
		const [file, ...args] = step.command as [string, ...string[]];
		const code = await ctx.runner.spawn(file, args, {
			cwd: step.id === 'clone' ? ctx.cwd : workspace,
			timeoutMs: STEP_TIMEOUT_MS[step.id]
		});
		done.push({ id: step.id, command: rendered, run: true, reason: step.reason, code });
		if (code !== 0) {
			// A FAILED HYDRATE IS THE FIRST THING A NEW USER HITS, and the exit code alone tells
			// them nothing: `bun run hydrate` needs a published release payload and the route that
			// needs none is `build:local`. It rides the error's `next` rather than stdout, because
			// `build --json` promises stdout parses and two prose lines in front of the object is
			// the one failure a new user is most likely to hit
			throw new DranglerError(
				'build-step',
				step.id === 'hydrate'
					? `hydrate failed: \`${rendered}\` exited ${code}. It needs a published release payload and this checkout found none`
					: `${step.id} failed: \`${rendered}\` exited ${code}`,
				{
					retryable: true,
					next:
						step.id === 'hydrate'
							? `cd ${workspace} && bun run build:local`
							: `cd ${workspace} && ${rendered}`
				}
			);
		}
		if (step.id === 'refresh') await fastForward(ctx, workspace);
	}
	return {
		workspace,
		source: { url: source.url, ref: source.ref, local: source.local, from: source.from },
		steps: done,
		resumed: done.every((s) => !s.run)
	};
}

/**
 * Writes a payload into the checkout: the `--from` tarball, one packed into `dist/`, or a
 * published one. Returns what it wrote, or null when there was nothing to write and the step's own
 * command has to run.
 *
 * `hydrate` returns early on a complete tree, so it cannot replace artifacts after a version change.
 */
async function load(
	ctx: Context,
	workspace: string,
	{ edge, from }: { edge?: string; from?: string }
): Promise<string | null> {
	const manifest = inWorkspace(workspace, 'package.json');
	const version = ctx.files.exists(manifest)
		? (JSON.parse(ctx.files.readText(manifest)) as { version?: string }).version
		: undefined;
	if (version === undefined && from === undefined) return null;

	const packed = inWorkspace(workspace, `dist/${payloadName(version ?? '')}`);
	const tarball = from ?? (edge === undefined && ctx.files.exists(packed) ? packed : undefined);
	const command = `load-payload ${
		tarball !== undefined
			? `--from=${tarball}`
			: edge !== undefined
				? `--dev=${edge}`
				: `--tag=v${version}`
	}`;

	const own = await holdsOwnDatabase(ctx, workspace);
	const chunks = inWorkspace(workspace, `${CHUNKS_PATH}/manifest.json`);
	ctx.io.err(`hydrate: ${command}`);
	try {
		const loaded = await ctx.runtime(workspace, {
			release: version ?? '',
			edge,
			...(tarball === undefined ? {} : { tarball: ctx.files.readBytes(tarball) }),
			// kept as well as repacked, so a failed repack leaves their chunks and not the seed's
			keep: own && ctx.files.exists(chunks) ? [CHUNKS_PATH] : [],
			fetch: ctx.fetch,
			log: (line) => ctx.io.err(line),
			env: ctx.env
		});
		if (loaded === null) return null;
		ctx.io.err(`hydrate: wrote ${loaded.files} file(s)`);
		for (const path of loaded.drifted) {
			ctx.io.err(`hydrate: ${path} differs from the payload's copy; the checkout's stays`);
		}
	} catch (error) {
		throw new DranglerError('build-step', `hydrate failed: ${(error as Error).message}`, {
			retryable: true,
			next: `drangler build --from-source --workspace ${workspace}`
		});
	}
	if (own) await repack(ctx, workspace);
	return command;
}

/** whether the workspace's site database differs from the one the checkout ships */
async function holdsOwnDatabase(ctx: Context, workspace: string): Promise<boolean> {
	if (!ctx.files.exists(inWorkspace(workspace, SITE_DB_PATH))) return false;
	const status = await ctx.runner.run('git', [
		'-C',
		workspace,
		'status',
		'--porcelain',
		'--',
		SITE_DB_PATH
	]);
	return status.code !== 0 || status.stdout.trim() !== '';
}

/** rebuilds the replay chunks from the workspace's own database */
async function repack(ctx: Context, workspace: string): Promise<void> {
	const script = packScript(ctx.files, workspace, 'sql');
	if (script === null) {
		throw new DranglerError(
			'repack',
			`${SITE_DB_PATH} is not the shipped database and ${NO_PACK_SCRIPT}`,
			{ retryable: false }
		);
	}
	ctx.io.err(`hydrate: ${SITE_DB_PATH} is not the shipped database; running ${script}`);
	const code = await ctx.runner.spawn('bun', ['run', script], {
		cwd: workspace,
		timeoutMs: STEP_TIMEOUT_MS.hydrate
	});
	if (code !== 0) {
		throw new DranglerError(
			'repack',
			`bun run ${script} exited ${code}; the chunks the worker replays do not match your database`,
			{ next: `cd ${workspace} && bun run ${script}` }
		);
	}
}

/**
 * Refuses to refresh a checkout with uncommitted work in it.
 *
 * A fetch is harmless; what follows it is not. Somebody who edited `wrangler.jsonc` in their
 * workspace is the normal case, and losing that to a refresh they asked for casually is the failure
 * this check exists to make impossible.
 */
async function assertClean(ctx: Context, workspace: string): Promise<void> {
	const status = await ctx.runner.run('git', ['-C', workspace, 'status', '--porcelain']);
	if (status.code !== 0) {
		throw new DranglerError(
			'refresh',
			`git status failed in ${workspace}: ${status.stderr.trim() || `exit ${status.code}`}`
		);
	}
	if (status.stdout.trim() !== '') {
		throw new DranglerError(
			'refresh-dirty',
			`${workspace} has uncommitted changes, so --refresh would move the tree out from under ` +
				'them. Commit or stash them first, or drop --refresh.'
		);
	}
}

/**
 * Fast-forward only.
 *
 * `merge --ff-only` fails rather than rewriting history or discarding a commit; `reset --hard` would
 * do both silently, and a CLI that resets somebody's checkout on their behalf has no way to undo it.
 */
async function fastForward(ctx: Context, workspace: string): Promise<void> {
	const merged = await ctx.runner.run('git', [
		'-C',
		workspace,
		'merge',
		'--ff-only',
		'FETCH_HEAD'
	]);
	if (merged.code !== 0) {
		throw new DranglerError(
			'refresh-diverged',
			`${workspace} cannot fast-forward onto the fetched ref: ` +
				`${merged.stderr.trim() || merged.stdout.trim() || `exit ${merged.code}`}`
		);
	}
}
