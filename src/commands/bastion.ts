import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseWranglerConfig } from '../cloudflare/config';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { DranglerError, UsageError } from '../errors';
import { emit, kv } from '../format';
import { destination, parseTarget, type SshTarget } from '../migrate/target';
import { sshArgs } from '../migrate/transport';
import { resolveWorkspace } from '../workspace/layout';
import { runDeployCommand } from './workspace';

export interface BastionDeployOptions {
	globals: GlobalOptions;
	on?: string;
	identity?: string;
	tenant?: string;
	/** a Worker project with its own wrangler config; the drupflare workspace when absent */
	project?: string;
	/** a prebuilt bundle already on the server, or at an https URL, instead of a local build */
	bundle?: string;
	checksum?: string;
	bastionConfig?: string;
}

/** the first bastion whose `site add` and `deploy` read a project's wrangler config */
const MIN_BASTION = [1, 1, 0];
/** a box may unpack, build and place a large site before it answers */
const SSH_TIMEOUT_MS = 15 * 60_000;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// these end up in remote command text, so nothing a shell would read is allowed
const URL_OR_PATH = /^(https:\/\/|\/)[A-Za-z0-9._~:/?&=%+-]*$/;
const UPLOADED = /^\/tmp\/drangler-[A-Za-z0-9]+\.tar\.gz$/;

/** `shown` stands in for a command too long to print; `input` goes to it on stdin */
async function remote(
	ctx: Context,
	target: SshTarget,
	command: string,
	{ shown = command, input }: { shown?: string; input?: Uint8Array } = {}
): Promise<string> {
	ctx.io.err(`${destination(target)}$ ${shown}`);
	// no retry: a `site add` that ran and lost its connection must not run twice
	const result = await ctx.runner.run('ssh', sshArgs(target, command), {
		timeoutMs: SSH_TIMEOUT_MS,
		...(input === undefined ? {} : { input })
	});
	if (result.code !== 0) {
		throw new DranglerError(
			'bastion',
			`\`${shown}\` exited ${result.code} on ${destination(target)}: ` +
				(result.stderr.trim() || result.stdout.trim() || 'no detail')
		);
	}
	return result.stdout;
}

async function requireBastion(ctx: Context, target: SshTarget): Promise<void> {
	const said = (await remote(ctx, target, 'bastion --version')).trim();
	const found = /(\d+)\.(\d+)\.(\d+)/.exec(said)?.slice(1).map(Number);
	const older =
		found === undefined ||
		found.some(
			(n, i) =>
				n < MIN_BASTION[i]! && found.slice(0, i).join() === MIN_BASTION.slice(0, i).join()
		);
	if (older) {
		throw new DranglerError(
			'bastion',
			`the server has bastion ${said || 'of no version'}; ${MIN_BASTION.join('.')} or later reads a project's wrangler.jsonc`
		);
	}
}

/** wrangler's own output goes to stderr, so stdout stays the one report */
function toStderr(ctx: Context): Context {
	return {
		...ctx,
		io: { out: (text) => ctx.io.err(text), err: (text) => ctx.io.err(text) },
		runner: {
			...ctx.runner,
			run: (file, args, opts) => ctx.runner.run(file, args, opts),
			spawn: async (file, args, opts) => {
				const result = await ctx.runner.run(file, args, {
					...opts,
					timeoutMs: SSH_TIMEOUT_MS
				});
				for (const text of [result.stdout, result.stderr]) {
					if (text.trim() !== '') ctx.io.err(text.trimEnd());
				}
				return result.code;
			}
		}
	};
}

/** the config a project deploys, following the redirect a framework build writes */
function projectConfig(ctx: Context, dir: string): string {
	const redirect = join(dir, '.wrangler/deploy/config.json');
	if (ctx.files.exists(redirect)) {
		const { configPath } = JSON.parse(ctx.files.readText(redirect)) as { configPath?: string };
		if (configPath !== undefined) return resolve(dirname(redirect), configPath);
	}
	const found = ['wrangler.jsonc', 'wrangler.json']
		.map((name) => join(dir, name))
		.find((path) => ctx.files.exists(path));
	if (found === undefined) {
		throw new UsageError(`${dir} has no wrangler.jsonc or wrangler.json`);
	}
	return found;
}

/**
 * Builds the project with its own wrangler and packs what bastion serves: the built modules, the
 * assets folder and a `wrangler.jsonc` that names both. Answers the archive's path.
 */
async function buildBundle(
	ctx: Context,
	host: string,
	opts: BastionDeployOptions
): Promise<{ archive: string; project: string }> {
	const stamp = ctx.now().toISOString().replace(/[-:.]/g, '');
	const work = join(ctx.cwd, '.drangler/bastion', host, stamp);
	const out = join(work, 'out');
	const quiet = toStderr(ctx);
	const dryRun = ['--dry-run', '--outdir', out];

	let project: string;
	if (opts.project === undefined) {
		// the drupflare workspace, built and gated the way `deploy` does it
		await runDeployCommand(quiet, dryRun, {
			globals: { ...opts.globals, dryRun: false }
		});
		project = resolveWorkspace(ctx, {}, opts.globals.config).path;
	} else {
		project = isAbsolute(opts.project) ? opts.project : resolve(ctx.cwd, opts.project);
		projectConfig(ctx, project);
		const code = await quiet.runner.spawn('bunx', ['wrangler', 'deploy', ...dryRun], {
			cwd: project
		});
		if (code !== 0) {
			throw new DranglerError('wrangler', `wrangler could not build ${project}`);
		}
	}

	const configPath = projectConfig(ctx, project);
	const config = parseWranglerConfig(ctx.files.readText(configPath)) as Record<string, unknown>;
	const shipped: Record<string, unknown> = { ...config };
	// build-time keys, which mean nothing once the modules are built
	for (const key of ['$schema', 'alias', 'rules', 'build', 'minify', 'no_bundle']) {
		delete shipped[key];
	}

	const main = config['main'];
	if (typeof main === 'string') {
		const stem = basename(main).replace(/\.[a-z]+$/, '');
		const built = [basename(main), `${stem}.js`].find((n) => ctx.files.exists(join(out, n)));
		if (built === undefined) {
			throw new DranglerError(
				'bastion',
				`the build of ${main} left no entry module in ${out}`
			);
		}
		shipped['main'] = built;
	}

	const assets = config['assets'] as { directory?: string } | undefined;
	const tail: string[] = [];
	if (assets?.directory !== undefined) {
		const from = resolve(dirname(configPath), assets.directory);
		shipped['assets'] = { ...assets, directory: basename(from) };
		tail.push('-C', dirname(from), basename(from));
	}
	// bastion applies each database's migrations before the site starts
	const databases = config['d1_databases'] as { migrations_dir?: string }[] | undefined;
	if (databases !== undefined) {
		shipped['d1_databases'] = databases.map((database, index) => {
			const from = resolve(dirname(configPath), database.migrations_dir ?? 'migrations');
			if (!ctx.files.exists(from)) return database;
			const dir = `migrations-${index}`;
			for (const { name } of ctx.files.readDir(from)) {
				if (!name.endsWith('.sql')) continue;
				ctx.files.writeBytes(join(out, dir, name), ctx.files.readBytes(join(from, name)));
			}
			return { ...database, migrations_dir: dir };
		});
	}
	ctx.files.writeText(join(out, 'wrangler.jsonc'), JSON.stringify(shipped, null, '\t'));

	const archive = join(work, 'bundle.tar.gz');
	const packed = await ctx.runner.run('tar', ['-czf', archive, '-C', out, '.', ...tail], {
		timeoutMs: SSH_TIMEOUT_MS
	});
	if (packed.code !== 0) {
		throw new DranglerError('bastion', `tar could not pack the build: ${packed.stderr.trim()}`);
	}
	return { archive, project };
}

/** puts the archive in a private file the server names, for the one call that reads it */
async function withUpload(
	ctx: Context,
	target: SshTarget,
	archive: string,
	use: (path: string) => Promise<unknown>
): Promise<void> {
	const bytes = ctx.files.readBytes(archive);
	const size = `${(bytes.length / 1024 / 1024).toFixed(1)} MiB`;
	const out = await remote(
		ctx,
		target,
		`umask 077; f=$(mktemp /tmp/drangler-XXXXXXXXXX) && mv "$f" "$f.tar.gz" && cat > "$f.tar.gz" && printf '%s' "$f.tar.gz"`,
		{ shown: `upload the bundle (${size})`, input: bytes }
	);
	const path = out.trim();
	if (!UPLOADED.test(path)) {
		throw new DranglerError('bastion', 'the server did not create a private upload file');
	}
	try {
		await use(path);
	} finally {
		await remote(ctx, target, `rm -f '${path}'`);
	}
}

/**
 * Adds a site to a bastion server, or deploys a new version to one it already serves.
 *
 * The project is built on this machine and everything on the server is bastion's own CLI over ssh,
 * so drangler holds no credential for the box and the box needs no wrangler. Vars and bindings come
 * from the project's `wrangler.jsonc`; secrets are bastion's, set on the server.
 */
export async function runBastionDeploy(
	ctx: Context,
	host: string,
	opts: BastionDeployOptions
): Promise<void> {
	const site = host.toLowerCase();
	if (!HOSTNAME.test(site)) throw new UsageError(`not a hostname: ${host}`);
	if (opts.on === undefined) {
		throw new UsageError('--on <user@server> names the machine bastion runs on');
	}
	const target = parseTarget(opts.on, '/', opts.identity);
	if (opts.tenant !== undefined && !NAME.test(opts.tenant)) {
		throw new UsageError(`--tenant ${opts.tenant} is not a plain name`);
	}
	for (const [flag, value] of [
		['--bastion-config', opts.bastionConfig],
		['--bundle', opts.bundle]
	] as const) {
		if (value !== undefined && !URL_OR_PATH.test(value)) {
			throw new UsageError(`${flag} takes an https URL or an absolute path on the server`);
		}
	}
	if (opts.checksum !== undefined && !/^(sha256:)?[0-9a-f]{64}$/.test(opts.checksum)) {
		throw new UsageError('--checksum takes a sha256 digest');
	}
	if (opts.bundle !== undefined && opts.project !== undefined) {
		throw new UsageError('--bundle and --project each say what to deploy; pass one');
	}
	const bastion = `bastion --json${opts.bastionConfig === undefined ? '' : ` --config '${opts.bastionConfig}'`}`;
	// only the drupflare worker sets the boot header its probe profile looks for
	const probe =
		opts.project === undefined && opts.bundle === undefined ? ' --probe drupflare' : '';

	if (opts.globals.dryRun) {
		const bundle = opts.bundle ?? '<the archive built here and uploaded>';
		const plan = [
			...(opts.bundle === undefined
				? [`build ${opts.project ?? 'the drupflare workspace'} with wrangler`]
				: []),
			'bastion --version',
			`${bastion} site list`,
			`new site: ${bastion} site add '${site}' --tenant '${opts.tenant ?? '<name>'}' --bundle '${bundle}'${probe}`,
			`existing site: ${bastion} deploy '${site}' '${bundle}'`,
			`${bastion} reload --if-running`
		];
		emit(ctx.io, opts.globals.json, { site, server: destination(target), plan }, () => plan);
		return;
	}
	if (!opts.globals.yes) {
		throw new UsageError('this changes a live server; add --yes, or --dry-run to see the plan');
	}

	await requireBastion(ctx, target);
	const listed = JSON.parse(await remote(ctx, target, `${bastion} site list`)) as {
		sites?: { host?: string }[];
	};
	const exists = (listed.sites ?? []).some((s) => s.host === site);
	if (!exists && opts.tenant === undefined) {
		throw new UsageError(
			`${site} is not on that server yet, so --tenant <name> says whose it is`
		);
	}
	const checksum = opts.checksum === undefined ? '' : ` --checksum '${opts.checksum}'`;
	const ship = (bundle: string) =>
		remote(
			ctx,
			target,
			exists
				? `${bastion} deploy '${site}' '${bundle}'${checksum}`
				: `${bastion} site add '${site}' --tenant '${opts.tenant}' --bundle '${bundle}'${probe}${checksum}`
		);

	let source = opts.bundle ?? '';
	if (opts.bundle !== undefined) await ship(opts.bundle);
	else {
		const built = await buildBundle(ctx, site, opts);
		source = built.project;
		await withUpload(ctx, target, built.archive, ship);
	}

	const reloaded = JSON.parse(await remote(ctx, target, `${bastion} reload --if-running`)) as {
		changed?: string[];
		applied?: string[] | null;
	};
	// something changed and nothing took it up: bastion is not running
	const running = (reloaded.changed ?? []).length === 0 || (reloaded.applied ?? []).length > 0;

	const then = exists ? `drangler status ${site}` : `drangler site claim ${site}`;
	const report = {
		site,
		server: destination(target),
		action: exists ? 'deployed' : 'added',
		from: source,
		running,
		next: running ? then : `bastion up on ${destination(target)}, then ${then}`
	};
	emit(ctx.io, opts.globals.json, report, () =>
		kv([
			['site', report.site],
			['server', report.server],
			['action', report.action],
			['from', report.from],
			['next', report.next]
		])
	);
}
