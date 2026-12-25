import { isAbsolute, resolve } from 'node:path';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { DranglerError, UsageError } from '../errors';
import { emit, kv } from '../format';
import { destination, parseTarget, type SshTarget } from '../migrate/target';
import { sshArgs } from '../migrate/transport';
import { pinRelease, resolveSource } from '../workspace/source';

export interface BastionDeployOptions {
	globals: GlobalOptions;
	on?: string;
	identity?: string;
	tenant?: string;
	bundle?: string;
	checksum?: string;
	vars?: string;
	bastionConfig?: string;
}

/** what a drupflare payload needs bound; a bundle carries no wrangler config to say so */
export const BASTION_VARS: Readonly<Record<string, string>> = {
	CMS: 'drupal',
	LAZY_MOUNT: '1',
	LAZY_FS_BUDGET_BYTES: '4194304',
	GEN_BUCKET_MS: '5000',
	ASSET_AGGREGATES: '1'
};

const RELEASES = 'https://github.com/drupflare/worker/releases/download';
/** a box may download up to 256 MiB before it answers */
const SSH_TIMEOUT_MS = 15 * 60_000;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// these end up in remote command text, so nothing a shell would read is allowed
const URL_OR_PATH = /^(https:\/\/|\/)[A-Za-z0-9._~:/?&=%+-]*$/;

interface Release {
	bundle: string;
	checksum: string | null;
}

/**
 * The newest worker release's box bundle and its published digest.
 *
 * NOT `drupflare-worker-<v>.tar.gz`: that is the payload a checkout hydrates from, holding assets
 * and a manifest with no JavaScript, and bastion accepts it and then cannot start the tenant.
 */
async function latestBundle(ctx: Context, timeoutMs: number): Promise<Release> {
	const source = await pinRelease(ctx.runner, resolveSource(ctx.env), false);
	const version = /^v(\d+\.\d+\.\d+)$/.exec(source.ref)?.[1];
	if (version === undefined) {
		throw new DranglerError(
			'bastion',
			'could not find a worker release; pass --bundle <url or path on the server>'
		);
	}
	const name = `drupflare-box-bundle-${version}.tar.gz`;
	const sums = await ctx.fetch(`${RELEASES}/${source.ref}/SHA256SUMS`, {
		signal: AbortSignal.timeout(timeoutMs)
	});
	const line = sums.ok
		? (await sums.text()).split('\n').find((l) => l.endsWith(name))
		: undefined;
	const checksum = /^[0-9a-f]{64}/.exec(line ?? '')?.[0] ?? null;
	if (checksum === null) {
		throw new DranglerError(
			'bastion',
			`release ${source.ref} has no box bundle (${name}), which is what bastion runs; pass --bundle <url or path on the server> with one`
		);
	}
	return { bundle: `${RELEASES}/${source.ref}/${name}`, checksum };
}

/** the vars file text, from the defaults plus an optional local file */
function varsJson(ctx: Context, path: string | undefined): string {
	let extra: Record<string, unknown> = {};
	if (path !== undefined) {
		const file = isAbsolute(path) ? path : resolve(ctx.cwd, path);
		if (!ctx.files.exists(file)) throw new UsageError(`${file} does not exist`);
		try {
			extra = JSON.parse(ctx.files.readText(file)) as Record<string, unknown>;
		} catch {
			throw new UsageError(`${file} is not a JSON object`);
		}
	}
	const vars = { ...BASTION_VARS, ...extra };
	for (const [key, value] of Object.entries(vars)) {
		const scalar = ['string', 'number', 'boolean'].includes(typeof value);
		if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || !scalar) {
			throw new UsageError(`--vars cannot carry ${key}`);
		}
	}
	return JSON.stringify(vars);
}

/** `shown` stands in for a command that carries values, which are never printed */
async function remote(
	ctx: Context,
	target: SshTarget,
	command: string,
	{ shown = command, input }: { shown?: string; input?: string } = {}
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

/**
 * Writes the vars to a private file the server names, for the one call that reads it.
 *
 * The host runs other tenants, so the name is unpredictable, the mode is owner-only and the file is
 * removed whether or not the call succeeds.
 */
async function withVarsFile(
	ctx: Context,
	target: SshTarget,
	vars: string,
	use: (file: string) => Promise<unknown>
): Promise<void> {
	// over stdin, so a value is in no argument list, here or on the server
	const out = await remote(
		ctx,
		target,
		`umask 077; f=$(mktemp /tmp/drangler-XXXXXXXXXX) && cat > "$f" && printf '%s' "$f"`,
		{ input: vars }
	);
	const file = out.trim();
	if (!/^\/tmp\/drangler-[A-Za-z0-9]+$/.test(file)) {
		throw new DranglerError('bastion', 'the server did not create a private vars file');
	}
	try {
		await use(file);
	} finally {
		await remote(ctx, target, `rm -f '${file}'`);
	}
}

interface TenantConfig {
	sites?: { host?: string; bindings?: Record<string, string> }[];
}

/**
 * Binds any default var the site lacks, never replacing one that is set.
 *
 * Through `config get` and `config set` on the whole `tenants` key: every released bastion has them,
 * 1.0.1 has no `--vars-file`, and `config set` cannot address into a list, nor read stdin. So the
 * block is an argument on the server for the length of one command. It holds nothing a local user
 * cannot already read: bastion writes `bastion.yml` with default permissions and keeps secrets out
 * of it. The values are never printed or logged here.
 */
async function ensureVars(
	ctx: Context,
	target: SshTarget,
	bastion: string,
	site: string
): Promise<void> {
	const read = await remote(ctx, target, `${bastion} config get tenants`);
	const { value } = JSON.parse(read) as { value?: TenantConfig[] };
	const found = (value ?? []).flatMap((t) => t.sites ?? []).find((s) => s.host === site);
	if (found === undefined) {
		throw new DranglerError('bastion', `the server's config has no site ${site} to bind to`);
	}
	const missing = Object.keys(BASTION_VARS).filter((k) => found.bindings?.[k] === undefined);
	if (missing.length === 0) return;
	found.bindings = { ...BASTION_VARS, ...found.bindings };
	ctx.io.err(`binding ${missing.join(', ')} for ${site}`);
	// read from stdin by the server's shell; a shell never re-reads what `$(cat)` expands to
	await remote(ctx, target, `${bastion} config set tenants "$(cat)"`, {
		input: JSON.stringify(value)
	});
}

/**
 * Adds a site to a bastion server, or deploys a new version to one it already serves.
 *
 * Everything on the server is bastion's own CLI over ssh, so drangler holds no credential for the
 * box and reimplements none of its delivery.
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
	for (const [flag, value] of [
		['--tenant', opts.tenant],
		['--bastion-config', opts.bastionConfig]
	] as const) {
		if (value !== undefined && !(flag === '--tenant' ? NAME : URL_OR_PATH).test(value)) {
			throw new UsageError(`${flag} ${value} is not a plain name or path`);
		}
	}
	if (opts.bundle !== undefined && !URL_OR_PATH.test(opts.bundle)) {
		throw new UsageError('--bundle takes an https URL or an absolute path on the server');
	}
	if (opts.checksum !== undefined && !/^(sha256:)?[0-9a-f]{64}$/.test(opts.checksum)) {
		throw new UsageError('--checksum takes a sha256 digest');
	}
	const vars = varsJson(ctx, opts.vars);
	const bastion = `bastion --json${opts.bastionConfig === undefined ? '' : ` --config '${opts.bastionConfig}'`}`;

	if (opts.globals.dryRun) {
		const bundle = opts.bundle ?? '<box bundle of the latest worker release>';
		const plan = [
			`${bastion} site list`,
			`new site: ${bastion} site add '${site}' --tenant '${opts.tenant ?? '<name>'}' --bundle '${bundle}' --probe drupflare`,
			`existing site: ${bastion} deploy '${site}' '${bundle}'`,
			`${bastion} reload`
		];
		emit(ctx.io, opts.globals.json, { site, server: destination(target), plan }, () => plan);
		return;
	}
	if (!opts.globals.yes) {
		throw new UsageError('this changes a live server; add --yes, or --dry-run to see the plan');
	}

	const listed = JSON.parse(await remote(ctx, target, `${bastion} site list`)) as {
		sites?: { host?: string }[];
	};
	const exists = (listed.sites ?? []).some((s) => s.host === site);
	if (!exists && opts.tenant === undefined) {
		throw new UsageError(
			`${site} is not on that server yet, so --tenant <name> says whose it is`
		);
	}

	// asked before anything is written; a command line is readable by others on a shared server,
	// so a user's own vars only ever travel in a private file
	if (!exists && opts.vars !== undefined) {
		const help = await remote(ctx, target, `${bastion} site add --help`);
		if (!help.includes('--vars-file')) {
			throw new UsageError(
				'the bastion on that server has no --vars-file, so --vars would have to go on a command line other users can read; upgrade bastion or leave --vars out'
			);
		}
	}

	const release =
		opts.bundle === undefined
			? await latestBundle(ctx, opts.globals.timeoutMs)
			: { bundle: opts.bundle, checksum: opts.checksum ?? null };
	const sum = opts.checksum ?? release.checksum;
	const checksum = sum === null || sum === undefined ? '' : ` --checksum '${sum}'`;

	const add =
		`${bastion} site add '${site}' --tenant '${opts.tenant}' --bundle '${release.bundle}'` +
		` --probe drupflare${checksum}`;
	if (exists) {
		await remote(ctx, target, `${bastion} deploy '${site}' '${release.bundle}'${checksum}`);
	} else if (opts.vars === undefined) {
		await remote(ctx, target, add);
	} else {
		await withVarsFile(ctx, target, vars, (file) =>
			remote(ctx, target, `${add} --vars-file '${file}'`)
		);
	}
	// after a deploy too, so a site a half-finished run left without them is repaired
	await ensureVars(ctx, target, bastion, site);
	// a bastion that was never started has nothing to reload, and the config is already written
	let running = true;
	try {
		await remote(ctx, target, `${bastion} reload`);
	} catch (e) {
		if (!(e instanceof DranglerError && e.message.includes('bastion is not running'))) throw e;
		running = false;
	}

	const then = exists ? `drangler status ${site}` : `drangler site claim ${site}`;
	const report = {
		site,
		server: destination(target),
		action: exists ? 'deployed' : 'added',
		running,
		bundle: release.bundle,
		next: running ? then : `bastion up on ${destination(target)}, then ${then}`
	};
	emit(ctx.io, opts.globals.json, report, () =>
		kv([
			['site', report.site],
			['server', report.server],
			['action', report.action],
			['bundle', report.bundle],
			['next', report.next]
		])
	);
}
