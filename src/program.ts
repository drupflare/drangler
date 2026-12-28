import { Command, Option } from 'commander';
import { join, resolve } from 'node:path';
import { runAudit } from './commands/audit';
import { runBastionDeploy } from './commands/bastion';
import { runCpu, runWhoami, runWorkers } from './commands/cf';
import {
	runAssets,
	runBindings,
	runDelete,
	runDeploy,
	runFork,
	runPlane,
	runRollback,
	runSecret,
	runSettings,
	runVersions
} from './commands/cf-worker';
import { runConfigCheck, runConfigLevers, runConfigWhere } from './commands/config';
import { runWhoami as runDashboardWhoami, runLogin, runLogout } from './commands/dashboard-auth';
import {
	runBackupsCreate,
	runBackupsExport,
	runBackupsList,
	runBackupsRestore,
	runBackupsVerify,
	runBudgetGet,
	runBudgetSet,
	runConfigGet,
	runConfigHistory,
	runConfigRevert,
	runConfigSet,
	runDomainsHandoff,
	runDomainsList,
	runEnvironmentsCreate,
	runEnvironmentsDelete,
	runEnvironmentsList,
	runKeysList,
	runModulesAction,
	runModulesCheck,
	runModulesSearch,
	runModulesThemeDefault,
	runPreviewsCreate,
	runPreviewsList,
	runRemotesList,
	runRemotesPull,
	runRepairsList,
	runRepairsRun,
	runRepairsUndo,
	runRestorePointsList,
	runRestorePointsRestore,
	runSitesAdminPassword,
	runSitesCleanup,
	runSitesRename,
	runUsage
} from './commands/dashboard-owner';
import {
	runSitesLink,
	runSitesRevert,
	runSitesRevertPrevious,
	runSitesRevisions,
	runSitesUnlink,
	runWorkerDeploy
} from './commands/dashboard-push';
import {
	runOpsList,
	runOpsRetry,
	runOpsWatch,
	runSitesCreate,
	runSitesHealth,
	runSitesInfo,
	runSitesList,
	runSitesRollback,
	runSitesUpgrade
} from './commands/dashboard-sites';
import { runDoctor } from './commands/doctor';
import { runDomainAdd, runDomainList, runDomainRemove } from './commands/domain';
import { runEligibility } from './commands/eligibility';
import { runHeal } from './commands/heal';
import { runHealth } from './commands/health';
import { runInit } from './commands/init';
import {
	runConvertCommand,
	runCutoverCommand,
	runDeltaCommand,
	runExportCommand,
	runFilesCommand,
	runInstallCommand,
	runPlanCommand,
	runRestoreCommand,
	runSurveyCommand
} from './commands/migrate';
import {
	releaseCommit,
	runModifyActivate,
	runModifyCheck,
	runModifyDiff,
	runModifyDrop,
	runModifyEnable,
	runModifyInit,
	runModifyList,
	runModifyRelease,
	runModifyRequire,
	runModifyRevisions,
	runModifyRollback,
	runModifyStatus
} from './commands/modify';
import { previewSite, runPreviewCommand } from './commands/preview';
import { runFleetCommand } from './commands/preview-fleet';
import { runProjectBuild } from './commands/project';
import { dashboardBound, runPush, type PushOptions } from './commands/push';
import { runReconcile } from './commands/reconcile';
import { runRecover } from './commands/recover';
import { runRecoverToken } from './commands/recover-token';
import { runSecretsScan } from './commands/secrets';
import { runSetupCloudflare, runSetupIdentity, runSetupMail } from './commands/setup';
import {
	runSiteAdminPassword,
	runSiteClaim,
	runSiteInvalidate,
	runSiteUpdb,
	runSiteUpgrade
} from './commands/site';
import { runStatus } from './commands/status';
import { runSweep } from './commands/sweep';
import { runUpdateCommand } from './commands/update';
import {
	runBuildCommand,
	runDeployCommand,
	runDevCommand,
	runValidateCommand
} from './commands/workspace';
import { resolveGlobals, withVerbosity, type GlobalOptions } from './config/globals';
import { approveChange, confirmChange, isLocalSite } from './consent';
import type { Context } from './context';
import { applyLink, siteRef } from './dashboard/link';
import {
	BRANCHED,
	locate,
	ONLY_WITH,
	REFUSED,
	RELAYED,
	relayFor,
	type Place,
	type Relay
} from './dashboard/place';
import { throughRelay } from './dashboard/relay';
import type { DashboardFlags } from './dashboard/session';
import { UsageError } from './errors';
import { preloadKeychain } from './owner-token';
import { VERSION } from './version';
import { isWorkerCheckout } from './workspace/layout';
import { edgeBranch } from './workspace/source';

export { VERSION };

const DESCRIPTION =
	'Start, maintain and migrate a drupflare site. Read-only apart from the commands that say ' +
	'what they write: build, dev, deploy, update and migrate install write to a local workspace ' +
	'or your own Cloudflare account; site, heal --release, modify, reconcile --run and sweep --run ' +
	'write to a live site and each needs the owner token; bastion deploy writes to your own ' +
	'server over ssh.';

/** every command that works on a local checkout takes the same three, so they are declared once */
function withSource(command: Command): Command {
	return command
		.option('--source <path-or-url>', 'where to clone the worker from; a local path is fine')
		.option('--ref <ref>', 'branch or tag to clone')
		.option('--edge [branch]', EDGE_HELP);
}

const EDGE_HELP =
	'build from a branch (master when bare) and take its rolling payload from the CDN ' +
	'instead of a release; a prerelease build that can change on the next push';

const dashboardUrlOption = [
	'--dashboard-url <url>',
	'the dashboard to talk to; also read from DRUPFLARE_DASHBOARD_URL (default https://app.drupflare.com)'
] as const;

/** the three flags every dashboard command shares; `--token` and `--account` are taken */
const withDashboard = (command: Command): Command =>
	command
		.option(...dashboardUrlOption)
		.option(
			'--dashboard-key <key>',
			'a dashboard API key; also read from DRUPFLARE_API_KEY, then the keychain'
		)
		.option(
			'--org <id>',
			'the organization to act on; a key made by `login` already knows its own'
		);

/** the polling flags of every command that starts an operation */
const withWait = (command: Command): Command =>
	command
		.option('--wait', 'follow the operation until it ends')
		.option('--wait-timeout <ms>', 'with --wait, how long to follow it (default: 600000)')
		.option('--interval <ms>', 'with --wait, the first pause between reads (default: 2000)');

/** every command that reads a module project finds it the same way */
const withProject = (command: Command): Command =>
	command
		.option('--dir <path>', 'the project directory; defaults to the working directory')
		.option('--package <name>', 'which package, when the project holds several');

/** `--edge`, or `DRANGLER_WORKER_EDGE`, as the resolved branch ready to spread into options */
function edgeOf(flag: string | boolean | undefined, ctx: Context): { edge?: string } {
	const edge = edgeBranch(flag, ctx.env);
	return edge === undefined ? {} : { edge };
}

/**
 * The flags every command inherits.
 *
 * Declared once and read through `optsWithGlobals()`, so no command re-declares one and no two
 * commands can disagree about what `--json`, `--timeout` or `--site` means. `--site` used to be the
 * Durable Object identity on three commands and a deployment origin on a fourth; it is always an
 * origin now, and `--site-name` is the identity.
 */
function withGlobals(program: Command): Command {
	return program
		.option('--json', 'stdout is one JSON object, the same one the text is built from')
		.option('-q, --quiet', 'suppress progress on stderr; the report still prints')
		.option('-v, --verbose', 'every subprocess argv and every request line, on stderr')
		.option('--site <origin>', 'the site to act on, as an origin')
		.option('--site-name <name>', 'the Durable Object identity inside that site')
		.option('--profile <name>', 'which config block to read')
		.option('--config-file <path>', 'a config file, which replaces the search')
		.option('-y, --yes', 'confirm a change to something live without being asked')
		.option('--dry-run', 'print the plan, execute nothing')
		.option('--timeout <ms>', 'per-request timeout', '15000')
		.option('--token <token>', 'site owner token; also read from DRUPFLARE_OWNER_TOKEN')
		.option('--workspace <dir>', 'the drupflare/worker checkout to work in')
		.option('--account <id>', 'the Cloudflare account to act on');
}

/**
 * Builds the whole command tree against one context.
 *
 * Exported rather than assembled in `cli.ts` so a spec drives the real parser -- flag names,
 * defaults and help text included -- instead of calling the handlers directly and leaving the
 * wiring untested.
 */
export function buildProgram(ctx: Context): Command {
	const program = new Command();
	withGlobals(program)
		.name('drangler')
		.description(DESCRIPTION)
		.version(VERSION)
		.showHelpAfterError()
		.exitOverride()
		.configureOutput({
			writeOut: (str) => ctx.io.out(str.replace(/\n$/, '')),
			writeErr: (str) => ctx.io.err(str.replace(/\n$/, ''))
		});

	/** `push` and its aliases: confirmed here, then sent */
	const push = async (
		bound: { ctx: Context; globals: GlobalOptions },
		path: string | undefined,
		opts: Omit<PushOptions, 'globals'> & { message?: string }
	): Promise<void> => {
		await confirmChange(
			bound.ctx,
			bound.globals,
			'replace the code the site runs',
			!dashboardBound(bound.globals, opts.to) && isLocalSite(bound.globals)
		);
		await runPush(bound.ctx, path, {
			...opts,
			note: opts.message ?? opts.note,
			globals: bound.globals
		});
	};

	/** resolves the inherited flags for one invocation and applies `--quiet` / `--verbose` */
	const bind = (command: Command): { ctx: Context; globals: GlobalOptions } => {
		const globals = resolveGlobals(ctx, command.optsWithGlobals(), keychainTokens);
		if (relay === null) return { ctx: withVerbosity(ctx, globals), globals };
		return {
			ctx: withVerbosity({ ...ctx, fetch: relay.fetch }, globals),
			globals: throughRelay(globals, relay.origin)
		};
	};
	// the dashboard's record of the site this command is about, when it has one
	let place: Place | null = null;
	// set when that command's owner calls go through the dashboard
	let relay: Relay | null = null;

	// the keychain lookup is async and `bind` is not, so it is read once before any action runs
	let keychainTokens: Record<string, string> = {};
	program.hook('preAction', async (_program, action) => {
		const first =
			action.registeredArguments[0]?.name() === 'target' ? action.args[0] : undefined;
		keychainTokens = await preloadKeychain(ctx, action.optsWithGlobals(), first);

		place = null;
		relay = null;
		const names: string[] = [];
		for (let c: Command | null = action; c?.parent; c = c.parent) names.unshift(c.name());
		const command = names.join(' ');
		if (!RELAYED.has(command) && !BRANCHED.has(command) && !Object.hasOwn(REFUSED, command)) {
			return;
		}
		const flags = action.opts<{ local?: boolean; url?: string }>();
		const needs = ONLY_WITH[command];
		// a --local domain mapping only touches the dev store
		if ((needs !== undefined && action.opts()[needs] === undefined) || flags.local === true) {
			return;
		}
		const bound = bind(action);

		const at = action.registeredArguments.findIndex((a) => a.name() === 'target');
		const target = at === -1 ? undefined : (action.processedArgs[at] as string | undefined);
		place = await locate(bound.ctx, bound.globals, target ?? flags.url);
		if (place === null) return;
		const reason = REFUSED[command];
		if (reason !== undefined) {
			throw new UsageError(
				`${place.site.name} is in the dashboard, and ${reason}; \`drangler ${command}\` does not apply`
			);
		}
		if (RELAYED.has(command)) {
			relay = relayFor(bound.ctx, place);
			// the relay has only the chunked export
			if (command === 'migrate export') action.setOptionValue('chunked', true);
		}
	});

	program
		.command('init')
		.description('Connect this machine to a site and write down where the answers went')
		.addOption(
			new Option('--intent <what>', 'what you came here to do').choices([
				'local',
				'deploy',
				'connect',
				'module'
			])
		)
		.addOption(
			new Option('--write <where>', 'where the answers land').choices([
				'project',
				'global',
				'none'
			])
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runInit(bound.ctx, {
				...(opts.intent === undefined ? {} : { intent: opts.intent }),
				...(opts.write === undefined ? {} : { write: opts.write }),
				globals: bound.globals
			});
		});

	program
		.command('status')
		.argument('[target]', 'the deployed site origin; defaults to --site or the config')
		.description(
			'Report what is deployed: plan, generation, header contract, claim state, diagnostics'
		)
		.option('--path <path>', 'the Drupal path to read the identity from', '/')
		.option('--config <file>', 'a wrangler config to read the deploy name from')
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runStatus(bound.ctx, target ?? bound.globals.config.site.value, {
				path: opts.path,
				site: bound.globals.config.siteName.value,
				timeoutMs: bound.globals.timeoutMs,
				json: bound.globals.json,
				token: bound.globals.config.token.value,
				...(opts.config === undefined ? {} : { config: opts.config })
			});
		});

	program
		.command('doctor')
		.description('Preflight the toolchain, the credential, and optionally a source or a site')
		.option('--source <ssh-target>', 'also survey a VPS and score what came back')
		.option('--root <path>', 'the Drupal root on that host', '/var/www/html')
		.option('--identity <file>', 'ssh private key, passed to ssh as -i')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler doctor',
				'  drangler doctor --source deploy@old.example --root /var/www/html',
				'  drangler doctor --site https://mysite.example'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			const globals = bound.globals;
			await runDoctor(bound.ctx, {
				json: globals.json,
				config: globals.config,
				timeoutMs: globals.timeoutMs,
				...(opts.source === undefined ? {} : { source: opts.source }),
				...(opts.root === undefined ? {} : { root: opts.root }),
				...(opts.identity === undefined ? {} : { identity: opts.identity }),
				...(globals.config.site.value === null ? {} : { site: globals.config.site.value }),
				...(globals.config.siteName.value === null
					? {}
					: { siteName: globals.config.siteName.value }),
				...(globals.config.token.value === null
					? {}
					: { token: globals.config.token.value }),
				...(globals.config.workspace.value === null
					? {}
					: { workspace: globals.config.workspace.value })
			});
		});

	withSource(program.command('build'))
		.description('Clone drupflare/worker and build it into a deployable tree')
		.option(
			'--from <tarball>',
			'hydrate from a local release payload instead of downloading one'
		)
		.option(
			'--from-source',
			'rebuild the artifacts in the checkout; needs PHP, composer, node 24+, zstd and Docker'
		)
		.option(
			'--payload-only',
			'fail when no release payload exists, rather than building the artifacts from source'
		)
		.option('--refresh', 'fetch and fast-forward an existing checkout; refuses on a dirty tree')
		.option('--force', 'redo the install and hydrate steps even when their output is present')
		.option(
			'--project <dir>',
			'build a composer project instead of the worker: run composer natively, then upload what the pack lacks'
		)
		.option(
			'--shipped-lock <file>',
			'with --project: the worker composer.lock to diff against, instead of the checkout or the published one'
		)
		.option(
			'--composer <where>',
			'with --project: docker (the composer:2 image) or host',
			'docker'
		)
		.option('--image <ref>', 'with --project: the composer image', 'composer:2')
		.option(
			'--no-install',
			'with --project: read the project as it stands, do not run composer'
		)
		.option('--no-core', 'with --project: leave patched core files out of the upload')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler build --workspace ~/drupflare',
				'  drangler build --project ../mysite --dry-run',
				'  drangler build --project ../mysite --site https://mysite.example'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			if (opts.project !== undefined) {
				if (opts.composer !== 'docker' && opts.composer !== 'host') {
					throw new UsageError('--composer takes docker or host');
				}
				await confirmChange(
					bound.ctx,
					bound.globals,
					'upload the project to the site',
					isLocalSite(bound.globals)
				);
				await runProjectBuild(bound.ctx, {
					project: opts.project,
					composer: opts.composer,
					install: opts.install,
					core: opts.core,
					...(opts.shippedLock === undefined ? {} : { shippedLock: opts.shippedLock }),
					...(opts.image === undefined ? {} : { image: opts.image }),
					...(opts.ref === undefined ? {} : { ref: opts.ref }),
					...(bound.globals.config.workspace.value === null
						? {}
						: { workspace: bound.globals.config.workspace.value }),
					globals: bound.globals
				});
				return;
			}
			await runBuildCommand(bound.ctx, {
				...opts,
				...edgeOf(opts.edge, bound.ctx),
				globals: bound.globals
			});
		});

	program
		.command('update')
		.argument('[worker]', 'a deployed worker to update; omit to update the local checkout')
		.description('Move a checkout to another drupflare version, and the worker running it')
		.option('--source <path-or-url>', 'where to fetch the worker from; a local path is fine')
		.option('--to <ref>', 'the version to move to: a tag, a branch or a sha')
		.option('--config <file>', 'the wrangler config to deploy, workspace-relative')
		.option('--skip-validate', 'deploy without the gate')
		.action(async (worker: string | undefined, opts, command) => {
			const bound = bind(command);
			if (worker !== undefined) {
				await confirmChange(bound.ctx, bound.globals, `deploy to the worker ${worker}`);
			}
			await runUpdateCommand(bound.ctx, worker, {
				...opts,
				...(bound.globals.config.account.value === null
					? {}
					: { account: bound.globals.config.account.value }),
				globals: bound.globals
			});
		});

	program
		.command('validate')
		.description('Everything that has to hold before dev or deploy will work')
		.option(
			'--config <file>',
			'the wrangler config to score, workspace-relative',
			'wrangler.jsonc'
		)
		.option(
			'--only <checks>',
			'a comma-separated subset: workspace,artifacts,config,scrub,bundle'
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runValidateCommand(bound.ctx, { ...opts, globals: bound.globals });
		});

	withSource(program.command('dev'))
		.argument('[wrangler-args...]', 'passed through to wrangler, after a `--`')
		.description('Build if needed, validate, then run a local Drupal under `wrangler dev`')
		.option(
			'--config <file>',
			'the wrangler config to run, workspace-relative',
			'wrangler.jsonc'
		)
		.option(
			'--from <tarball>',
			'hydrate from a local release payload instead of downloading one'
		)
		.option(
			'--from-source',
			'rebuild the artifacts in the checkout; needs PHP, composer, node 24+, zstd and Docker'
		)
		.option(
			'--payload-only',
			'fail when no release payload exists, rather than building the artifacts from source'
		)
		.option('--no-build', 'fail rather than building a workspace that is not ready')
		.option('--skip-validate', 'run wrangler without the gate')
		.option(
			'--modify <dir>',
			'mount a local module project into the dev site; repeatable',
			(value: string, all: string[] = []) => [...all, value]
		)
		.option('--no-watch', 'upload each --modify tree once instead of on every change')
		.option('--interval <ms>', 'how long between change polls under --modify')
		.option('--port <n>', 'the port wrangler listens on')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler dev',
				'  drangler dev --modify . --port 8788',
				'  drangler dev -- --local'
			].join('\n')
		)
		.action(async (extra: string[], opts, command) => {
			const bound = bind(command);
			await runDevCommand(bound.ctx, extra ?? [], {
				...opts,
				...edgeOf(opts.edge, bound.ctx),
				globals: bound.globals
			});
		});

	withWait(withDashboard(withSource(program.command('deploy'))))
		.argument('[wrangler-args...]', 'passed through to wrangler, after a `--`')
		.description(
			'Deploy to your own Cloudflare account, or a Worker project to a dashboard site'
		)
		.option(
			'--to <site>',
			'send the Worker project here to this dashboard site, or the linked one, as a bundle'
		)
		.option('--project <dir>', 'the Worker project to send (default: the current directory)')
		.option(
			'--config <file>',
			'the wrangler config to deploy, workspace-relative',
			'wrangler.jsonc'
		)
		.option(
			'--from <tarball>',
			'hydrate from a local release payload instead of downloading one'
		)
		.option(
			'--from-source',
			'rebuild the artifacts in the checkout; needs PHP, composer, node 24+, zstd and Docker'
		)
		.option(
			'--payload-only',
			'fail when no release payload exists, rather than building the artifacts from source'
		)
		.option('--no-build', 'fail rather than building a workspace that is not ready')
		.option('--skip-validate', 'deploy without the gate')
		.action(async (extra: string[], opts, command) => {
			const bound = bind(command);
			const dir = resolve(bound.ctx.cwd, opts.project ?? '.');
			// the drupflare worker checkout goes to your own account even from a linked folder
			const project =
				['wrangler.jsonc', 'wrangler.json'].some((name) =>
					bound.ctx.files.exists(join(dir, name))
				) && !isWorkerCheckout(bound.ctx.files, dir);
			if (project && dashboardBound(bound.globals, opts.to)) {
				await confirmChange(bound.ctx, bound.globals, 'replace the code the site runs');
				await runWorkerDeploy(bound.ctx, dir, { ...opts, globals: bound.globals });
				return;
			}
			if (opts.to !== undefined || opts.project !== undefined) {
				throw new UsageError(
					project
						? 'name the dashboard site with --to, or link one with `drangler sites link`'
						: `${dir} is not a Worker project with a wrangler.jsonc`
				);
			}
			const what = 'deploy to your Cloudflare account';
			if (!(await approveChange(bound.ctx, bound.globals, what))) return;
			await runDeployCommand(bound.ctx, extra ?? [], {
				...opts,
				...edgeOf(opts.edge, bound.ctx),
				globals: bound.globals
			});
		});

	const withPreview = (command: Command): Command =>
		command
			.description(
				'Make a working duplicate of a VPS site on drupflare, with read-only commands on the VPS'
			)
			.requiredOption('--host <target>', 'ssh destination, as [user@]host[:port]')
			.option(
				'--root <path>',
				'absolute Drupal docroot on that host; found from the web server config when omitted'
			)
			.option('--site <hostname>', 'which site to take when the host serves several')
			.option(
				'--all-sites',
				'preview every site the docroot serves, one duplicate each, and finish when each is verified by workflow'
			)
			.option(
				'--login <user>',
				'sign in as this user on the duplicate and drive create, edit, upload twice and logout; the password is read from DRANGLER_PREVIEW_PASSWORD'
			)
			.option(
				'--expect-uuid <uuid>',
				'refuse unless the source site has this UUID, before anything is carried'
			)
			.option(
				'--workspace-from <dir>',
				'with --all-sites, a hydrated worker checkout copied for each site instead of building one'
			)
			.option('--identity <file>', 'ssh private key, passed to ssh as -i')
			.option('--out <dir>', 'where the dump, files and preview workspace land')
			.option('--full', 'run every step after one typed confirmation')
			.option(
				'--confirm <host>',
				'run every step without a prompt; the value must name the host, as typing it would'
			)
			.option(
				'--check <path...>',
				'pages to compare against the source beside / and the login page'
			)
			.option(
				'--follow <module=repository...>',
				'keep a module current from a git repository once the duplicate is up, as mantle2=owner/repo'
			)
			.option(
				'--follow-interval <minutes>',
				'minutes between polls of a followed repository (default 5, the least the worker allows)'
			)
			.option(
				'--carry-key <name...>',
				'carry a credential into the duplicate instead of blanking it, by key id (mantle2_api_key), config name or config:leaf'
			)
			.option(
				'--hold-mail',
				'local only: queue the duplicate mail and never send it, so a verification code can be read from the queue'
			)
			.option('--edge [branch]', EDGE_HELP)
			.addOption(
				new Option(
					'--plan <plan>',
					'the Workers plan the duplicate models; detected from the account with --deploy, paid for a local run'
				).choices(['free', 'paid'])
			)
			.option(
				'--deploy',
				'deploy the duplicate as drupflare-preview-<host> instead of running it'
			)
			.option(
				'--access-email <email>',
				'with --deploy, who may open the copy through Access; defaults to the wrangler login'
			)
			.option(
				'--source-url <origin>',
				'the live site, so each checked page must match its status; with --all-sites {host} stands for each site name'
			)
			.option('--port <n>', 'the local port for wrangler dev')
			.option(
				'--target-php <version>',
				'the PHP version the destination runs, if you know it'
			)
			.addHelpText(
				'after',
				[
					'',
					'Examples:',
					'  drangler preview --host deploy@old.example',
					'  drangler preview --host deploy@old.example --root /var/www/html --dry-run',
					'  drangler preview --host deploy@old.example --confirm old.example --deploy',
					'',
					'Every decision has a flag and a DRANGLER_PREVIEW_<NAME> variable (ROOT, SITE, CONFIRM, PLAN,',
					'FOLLOW, FOLLOW_INTERVAL, CHECK, CARRY_KEYS, ACCESS_EMAIL, EDGE, DEPLOY=1, HOLD_MAIL=1); a flag wins.',
					'Anything still open is asked on a terminal and refused without one.'
				].join('\n')
			)
			.action(async (opts, sub: Command) => {
				const bound = bind(sub);
				const site = previewSite(opts.site ?? sub.optsWithGlobals()['site']);
				const run = opts.allSites === true ? runFleetCommand : runPreviewCommand;
				await run(bound.ctx, { ...opts, site, globals: bound.globals });
			});

	withPreview(program.command('preview'));

	program
		.command('health')
		.argument('[target]', 'origin to probe; defaults to --site or the config')
		.description('Probe a deployed worker or a VPS Drupal and report what answered')
		.option('--path <path>', 'the Drupal path to request', '/')
		.addOption(
			new Option('--kind <kind>', 'what to probe')
				.choices(['auto', 'worker', 'vps'])
				.default('auto')
		)
		.option('--skip-edge', 'bypass the edge cache so the probe reaches the object')
		.option('--diagnostics', 'also try /stats, which is PW_DIAGNOSTICS-gated')
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runHealth(bound.ctx, target ?? bound.globals.config.site.value, {
				path: opts.path,
				site: bound.globals.config.siteName.value,
				kind: opts.kind,
				skipEdge: opts.skipEdge === true,
				diagnostics: opts.diagnostics === true,
				timeoutMs: bound.globals.timeoutMs,
				json: bound.globals.json
			});
		});

	const site = program
		.command('site')
		.description('Claim, upgrade and maintain a deployed drupflare site');

	site.command('claim')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Claim a site: mint the administrator password and the owner token')
		.option('--title <name>', 'the Drupal site name to set')
		.option('--admin-pass <pass>', 'set this password instead of one the site mints')
		.option('--admin-mail <address>', "the administrator's email address")
		.option('--force', 'reconfigure a site that is already claimed; needs the owner token')
		.option(
			'--save',
			'also write the owner token to the global config without asking; the system keychain is always tried first'
		)
		.option(
			'--migrated',
			'mint the owner token and leave a migrated administrator and config alone'
		)
		.option('--wait <ms>', "how long to wait for a fresh site's database replay", '600000')
		.addHelpText(
			'after',
			[
				'',
				'The owner token is returned once, by the claim that mints it, and the site keeps only',
				'its hash. On a current worker a repeat claim or --force returns no token, and the one',
				'you hold still works.',
				'A lost token is replaced, not read back, with `drangler recover-token`.',
				'',
				'Examples:',
				'  drangler site claim https://mysite.example',
				'  drangler site claim https://migrated.example --migrated --save',
				'  drangler site claim --title "My Site" --save'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				'claim the site and set its administrator password',
				isLocalSite(bound.globals, target)
			);
			await runSiteClaim(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	site.command('updb')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Read the Drupal update chain, and drive beats of it')
		.option('--step', 'advance exactly one beat before reading the cursor')
		.option('--steps <n>', 'advance at most n beats, stopping on a terminal phase')
		.option('--snapshot <dir>', 'export the database into this directory before the first beat')
		.option('--no-snapshot', 'state that a snapshot was declined')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler site updb',
				'  drangler site updb --step',
				'  drangler site updb --steps 5 --no-snapshot'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.step === true || opts.steps !== undefined) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'run database updates on the site',
					isLocalSite(bound.globals, target)
				);
			}
			await runSiteUpdb(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	site.command('invalidate')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Purge a site cache, by tag or by bumping the generation')
		.option('--tags <list>', 'comma-separated cache tags (default: rendered)')
		.option('--bump', 'bump the generation, which invalidates every edge-cached URL')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler site invalidate --bump',
				'  drangler site invalidate --tags node:12,rendered'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				'purge the site cache',
				isLocalSite(bound.globals, target)
			);
			await runSiteInvalidate(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	const SITE_TARGET =
		'the site origin, or its dashboard id or name; defaults to the configured one';
	/** options for a dashboard operation whose consent was already given */
	const dashboardSite = <T extends object>(
		bound: { ctx: Context; globals: GlobalOptions },
		opts: T
	) => linked({ ctx: bound.ctx, globals: { ...bound.globals, yes: true } }, opts);
	const inDashboard = (what: string): Place => {
		if (place !== null) return place;
		throw new UsageError(
			`${what} needs the site in the dashboard; \`drangler login\`, then name it or link it`
		);
	};

	withDashboard(site.command('upgrade'))
		.argument('[target]', SITE_TARGET)
		.description('Bring a site to the current release and run its database updates')
		.option('--no-deploy', 'wait on a site somebody else deployed')
		.option('--config <file>', 'the wrangler config to deploy, workspace-relative')
		.option('--skip-validate', 'deploy without the gate')
		.option(
			'--wait [ms]',
			'how long to wait; in the dashboard, follow the operation to the end'
		)
		.option('--interval <ms>', 'how long between polls (default: 2000)')
		.addHelpText(
			'after',
			[
				'',
				'A site in the dashboard is upgraded there: it keeps serving, the release is checked, and',
				'the old one comes back if the check fails. Any other site is deployed with your wrangler',
				'login and then updated with its owner token.',
				'',
				'Examples:',
				'  drangler site upgrade',
				'  drangler site upgrade https://mysite.example --no-deploy',
				'  drangler site upgrade campus-news --wait'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				if (opts.deploy === false || opts.config !== undefined || opts.skipValidate) {
					throw new UsageError(
						'the dashboard deploys its own sites; drop --no-deploy, --config and --skip-validate'
					);
				}
				await confirmChange(
					bound.ctx,
					bound.globals,
					'update the site to the current release'
				);
				await runSitesUpgrade(
					bound.ctx,
					place.site.id,
					dashboardSite(bound, {
						...opts,
						wait: opts.wait !== undefined,
						waitTimeout: typeof opts.wait === 'string' ? opts.wait : undefined
					})
				);
				return;
			}
			await confirmChange(
				bound.ctx,
				bound.globals,
				opts.deploy === false
					? 'run database updates on the site'
					: 'deploy to the site and run its database updates'
			);
			await runSiteUpgrade(bound.ctx, target, {
				...opts,
				wait: typeof opts.wait === 'string' ? opts.wait : undefined,
				globals: bound.globals
			});
		});

	withWait(withDashboard(site.command('rollback')))
		.argument('[target]', SITE_TARGET)
		.description('Put the code of an earlier release back; needs --yes')
		.requiredOption('--release <id>', 'the release to go back to')
		.action(async (_target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRollback(
				bound.ctx,
				inDashboard('rolling back a release').site.id,
				linked(bound, opts)
			);
		});

	withDashboard(site.command('health'))
		.argument('[target]', SITE_TARGET)
		.description('Read the health of a site; exits 3 unless it is healthy')
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesHealth(bound.ctx, place.site.id, linked(bound, opts));
				return;
			}
			await runHeal(bound.ctx, target, { globals: bound.globals });
		});

	withProject(withDashboard(site.command('revisions')))
		.argument('[target]', SITE_TARGET)
		.description('The code history of a site, newest first')
		.action(async (_target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesRevisions(bound.ctx, place.site.id, linked(bound, opts));
				return;
			}
			await runModifyRevisions(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(withWait(withDashboard(site.command('revert'))))
		.argument('<revision>', 'a revision id from `site revisions`')
		.argument('[target]', SITE_TARGET)
		.description('Put an earlier revision back; needs --yes')
		.action(async (revision: string, _target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesRevert(bound.ctx, revision, place.site.id, linked(bound, opts));
				return;
			}
			await runModifyActivate(bound.ctx, revision, { ...opts, globals: bound.globals });
		});

	withDashboard(site.command('rename'))
		.argument('<name>', 'the new name')
		.argument('[target]', SITE_TARGET)
		.description('Rename a site found on a box; no other kind can be renamed')
		.action(async (name: string, _target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRename(
				bound.ctx,
				name,
				inDashboard('renaming').site.id,
				linked(bound, opts)
			);
		});

	withWait(withDashboard(site.command('cleanup')))
		.argument('[target]', SITE_TARGET)
		.description('Remove what a failed create left behind; needs --yes')
		.action(async (_target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesCleanup(bound.ctx, inDashboard('cleanup').site.id, linked(bound, opts));
		});

	withDashboard(site.command('admin-password'))
		.argument('[target]', SITE_TARGET)
		.description('Set a new Drupal administrator password and print it once; needs --yes')
		.addHelpText(
			'after',
			[
				'',
				'For a site in the dashboard the key needs site.admin-password.reset; for any other site',
				'it takes the owner token. Nothing stores the password.'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (!bound.globals.dryRun) {
				await confirmChange(bound.ctx, bound.globals, 'replace the administrator password');
			}
			if (place !== null) {
				await runSitesAdminPassword(bound.ctx, place.site.id, dashboardSite(bound, opts));
				return;
			}
			await runSiteAdminPassword(bound.ctx, target, { globals: bound.globals });
		});

	program
		.command('reconcile')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description(
			'What a site still owes the pack that ships today, and drive the steps it owes'
		)
		.option('--run', 'drive one step now')
		.option('--all', 'drive steps until the site drives nothing or one reports failed')
		.addHelpText(
			'after',
			[
				'',
				'The alarm chain drives one step per firing on its own. Use --run or --all when you',
				'want a fix now rather than at the next firing.',
				'',
				'Examples:',
				'  drangler reconcile',
				'  drangler reconcile --run',
				'  drangler reconcile https://mysite.example --all'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.run === true || opts.all === true) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'apply pack updates to the site',
					isLocalSite(bound.globals, target)
				);
			}
			await runReconcile(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	program
		.command('sweep')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('How much of a site has a stored page, and what the sweep governor decided')
		.option('--run', 'force a step now, off the interval the alarm chain waits out')
		.addHelpText(
			'after',
			[
				'',
				'The sweep RUNS unless `SWEEP` is `0`, and it spends at most a declared share of',
				'each daily meter: `SWEEP_ROWS_FRACTION`, clamped 0.01-0.5, and smaller when unasked.',
				'',
				'Examples:',
				'  drangler sweep',
				'  drangler sweep --run',
				'  drangler sweep https://mysite.example --json'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.run === true) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'queue pages to render on the site',
					isLocalSite(bound.globals, target)
				);
			}
			await runSweep(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	program
		.command('audit')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description("Read the site's owner audit log, and check its hash chain")
		.option(
			'--verify',
			'recompute every hash here instead of trusting the site; exit 3 if it breaks'
		)
		.option('--limit <n>', 'how many of the newest entries to list; --json always carries all')
		.addHelpText(
			'after',
			[
				'',
				'Every owner call that changes state or reads a secret is one entry: the route, the',
				'status, and the first 8 hex characters of the SHA-256 of the token that made it',
				'(`proof` for a token recovery). Each entry carries the hash of the one before it.',
				"The site keeps the last 1,000 and writes each entry's seq and hash to Workers",
				'observability, which is the copy to compare when the log itself is in doubt.',
				'',
				'Failed token attempts are a count and never an entry. The log is evidence against',
				'an attacker on the site. Whoever holds the Cloudflare account can edit Durable',
				'Object storage, so it is not evidence against them.',
				'',
				'Examples:',
				'  drangler audit',
				'  drangler audit --verify',
				'  drangler audit https://mysite.example --verify --json'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runAudit(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	// THE SWEEP DEFAULT INVERTED. It runs unless `SWEEP` is `0`, and the help text below said the
	// opposite for as long as it had been wrong.
	program
		.command('recover')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description("Read the platform's 30-day recovery window, or schedule a restore from it")
		.option('--at <when>', 'an ISO timestamp or epoch ms to resolve to a bookmark')
		.option('--bookmark <id>', 'schedule a restore to this bookmark')
		.option('--yes', 'confirm a restore; required, because it replaces the database')
		.addHelpText(
			'after',
			[
				'',
				'Cloudflare keeps a 30-day change log for a Durable Object and exposes it as',
				'bookmarks. There is no wrangler command and no dashboard button for it, which is',
				"why this exists. A restore is applied on the object's NEXT START, and the call",
				'that schedules it is the only place the undo bookmark can be obtained -- keep it.',
				'',
				'`drangler migrate restore` is a different thing: it replays a dump from disk.',
				'',
				'Examples:',
				'  drangler recover',
				'  drangler recover --at 2026-09-10T12:00:00Z',
				'  drangler recover --bookmark 00000001-... --yes'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				const flags = linked(bound, { in: place.site.id });
				const restoring = opts.at !== undefined || opts.bookmark !== undefined;
				await (restoring
					? runRestorePointsRestore(bound.ctx, flags)
					: runRestorePointsList(bound.ctx, flags));
				return;
			}
			await runRecover(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	program
		.command('recover-token')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description(
			'Replace a lost owner token, by proving you can write to its Cloudflare account'
		)
		.option(
			'--store',
			'replace the token in the system keychain and in the global config entry for the site'
		)
		.option(
			'--access-guard <file>',
			"a preview folder's access-guard.json, so the proof can pass the Access app in front of the site"
		)
		.option('--write <file>', 'write the token to this file (mode 600) instead of printing it')
		.option(
			'--kv-namespace <id>',
			'the CONFIG_KV namespace id; found automatically when omitted'
		)
		.option('--wait <ms>', 'how long to wait for the proof to reach the site', '75000')
		.option('--interval <ms>', 'first pause between attempts; each one waits longer', '5000')
		.addHelpText(
			'after',
			[
				'',
				"Writes a one-minute, single-use proof into the site's CONFIG_KV namespace through",
				'wrangler, so it needs a `wrangler login` (or CLOUDFLARE_API_TOKEN) that can edit KV',
				'on the account holding the site. The site checks the proof, deletes it, rotates the',
				'owner token and returns the new one. The previous token stops working at once, so',
				'anything else that holds it (CI secrets, other machines, DRUPFLARE_OWNER_TOKEN or',
				'--token) is stale and the output names each one. The site keeps only a hash, so',
				'this is the only way back to a token.',
				'',
				'Not the same as `drangler recover`, which reads the 30-day database recovery window.',
				'',
				'Examples:',
				'  drangler recover-token https://mysite.example',
				'  drangler recover-token https://mysite.example --store',
				'  drangler recover-token --kv-namespace 0123456789abcdef0123456789abcdef --json'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				'replace the owner token, so the old one stops working'
			);
			await runRecoverToken(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	const setup = program
		.command('setup')
		.description('The three account-level surfaces: Cloudflare, mail and identity');

	setup
		.command('cloudflare')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Whether a Cloudflare account grant is connected, and give it back')
		.option('--disconnect', 'revoke the grant at Cloudflare and clear it here')
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.disconnect === true) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'revoke the Cloudflare grant of the site',
					isLocalSite(bound.globals, target)
				);
			}
			await runSetupCloudflare(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	setup
		.command('mail')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Sending-domain onboarding: what is set up, and take the next step')
		.option('--zone <id>', 'the Cloudflare zone the sending subdomain lives in')
		.option('--name <name>', 'the sending subdomain to create')
		.option('--apply', 'take the next onboarding step rather than only reporting')
		.addHelpText(
			'after',
			[
				'',
				'This needs a connected Cloudflare account; `drangler setup cloudflare` says whether',
				'there is one. Read-only without --apply, so a long DNS wait can be watched.',
				'',
				'Examples:',
				'  drangler setup mail',
				'  drangler setup mail --zone <zone-id> --apply'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.apply === true) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'write the mail sending domain and its DNS records',
					isLocalSite(bound.globals, target)
				);
			}
			await runSetupMail(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	setup
		.command('identity')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('The OpenID Connect provider: read it, set it, or clear it')
		.option('--issuer <url>', 'the provider issuer; saving fetches its discovery document')
		.option('--client-id <id>', 'the client id registered with that provider')
		.option('--clear', 'remove the stored configuration')
		.addHelpText(
			'after',
			[
				'',
				'People sign in at <site>/oidc. That URL is not printed by the provider and was not',
				'printed anywhere else either, which is why a fully configured provider could be',
				'undiscoverable.',
				'',
				'Examples:',
				'  drangler setup identity',
				'  drangler setup identity --issuer https://accounts.example.com --client-id abc',
				'  drangler setup identity --clear'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			if (opts.clear === true || opts.issuer !== undefined) {
				await confirmChange(
					bound.ctx,
					bound.globals,
					'change how people sign in to the site',
					isLocalSite(bound.globals, target)
				);
			}
			await runSetupIdentity(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	const bastion = program.command('bastion').description('Sites on your own bastion server');

	bastion
		.command('deploy')
		.argument('<host>', 'the hostname the site answers on')
		.description('Add a site to a bastion server, or deploy a new version to it; needs --yes')
		.option('--on <user@server>', 'the machine bastion runs on, over ssh')
		.option('--identity <key>', 'the ssh private key')
		.option('--tenant <name>', 'the bastion tenant; required for a new site')
		.option(
			'--project <dir>',
			'a Worker project with a wrangler.jsonc; the drupflare workspace by default'
		)
		.option(
			'--bundle <url-or-path>',
			'a prebuilt bundle on the server or at an https URL, instead of building'
		)
		.option('--checksum <sha256>', 'the digest a --bundle download must hash to')
		.option(
			'--bastion-config <path>',
			"the server's bastion.yml, when it is not found by default"
		)
		.action(async (host: string, opts, command) => {
			const bound = bind(command);
			await runBastionDeploy(bound.ctx, host, { ...opts, globals: bound.globals });
		});

	const domain = program
		.command('domain')
		.description('Hostnames for the site: the host mapping and the Custom Domain route');

	domain
		.command('add')
		.argument('<host>', 'the hostname, with a port for a local `wrangler dev`')
		.argument('[target]', 'the site origin, to read the primary site from; defaults to --site')
		.description('Map a host to the site and add its Custom Domain route')
		.option('--local', "write wrangler dev's local KV and leave the routes alone")
		.option('--persist-to <dir>', 'with --local, the state directory wrangler dev was given')
		.option('--no-route', 'map the host without adding a route')
		.option('--config <file>', 'the wrangler config, workspace-relative')
		.addHelpText(
			'after',
			[
				'',
				'The site is --site-name, or the deployment primary read with the owner token.',
				'The mapping is written with your wrangler login. On a zone in this Cloudflare',
				'account the next deploy creates the DNS record and certificate; a hostname that',
				'already has a DNS record is refused until it is deleted.',
				'',
				'Examples:',
				'  drangler domain add www.example.org https://example.org',
				'  drangler domain add alias.localhost:8787 --local --site-name example.org'
			].join('\n')
		)
		.action(async (host: string, target: string | undefined, opts, command) => {
			const bound = bind(command);
			// a key cannot attach a domain, so the dashboard's page is where this one finishes
			if (place !== null) {
				await runDomainsHandoff(
					bound.ctx,
					'domain-attach',
					linked(bound, { in: place.site.id })
				);
				return;
			}
			if (opts.local !== true) {
				await confirmChange(bound.ctx, bound.globals, `map ${host} to the live site`);
			}
			await runDomainAdd(bound.ctx, host, target, { ...opts, globals: bound.globals });
		});

	domain
		.command('remove')
		.argument('<host>', 'the hostname')
		.description("Remove a host's mapping and its route")
		.option('--local', "write wrangler dev's local KV and leave the routes alone")
		.option('--persist-to <dir>', 'with --local, the state directory wrangler dev was given')
		.option('--no-route', 'leave the routes alone')
		.option('--config <file>', 'the wrangler config, workspace-relative')
		.action(async (host: string, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runDomainsHandoff(
					bound.ctx,
					'domain-release',
					linked(bound, { in: place.site.id })
				);
				return;
			}
			if (opts.local !== true) {
				await confirmChange(bound.ctx, bound.globals, `unmap ${host} from the live site`);
			}
			await runDomainRemove(bound.ctx, host, { ...opts, globals: bound.globals });
		});

	domain
		.command('list')
		.description('Every mapped host and every route')
		.option('--local', "read wrangler dev's local KV")
		.option('--persist-to <dir>', 'with --local, the state directory wrangler dev was given')
		.option('--config <file>', 'the wrangler config, workspace-relative')
		.action(async (opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runDomainsList(bound.ctx, linked(bound, { in: place.site.id }));
				return;
			}
			await runDomainList(bound.ctx, { ...opts, globals: bound.globals });
		});

	program
		.command('heal')
		.argument('[target]', 'the site origin; defaults to --site or the config')
		.description('Report a site repair ladder, and clear a quarantine')
		.option('--watch', 're-read until the site is clean or --wait runs out')
		.option('--wait <ms>', 'how long --watch keeps re-reading (default: 300000)')
		.option('--interval <ms>', 'how long between reads (default: 2000)')
		.option('--release', 'clear the quarantine; needs --yes')
		.option('--replay', 'drive the packed database replay forward')
		.option('--armfill', 're-arm a stalled fill; spends the rows the drain writes')
		.option('--invalidate <tags>', 'invalidate cache tags; spends a render each')
		.option('--bump', 'bump the generation, which re-renders the whole site')
		.option('--unpin <remote>', 'release a preview pin without reaching the remote')
		.option(
			'--auto',
			'perform only what may run unattended, stopping at the first that may not'
		)
		.option('--snapshot <dir>', 'state where your own snapshot is; heal takes none')
		.option('--no-snapshot', 'state that a snapshot was declined')
		.option('--ledger <n>', 'how many ledger rows to read')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler heal',
				'  drangler heal --watch --interval 5000',
				'  drangler heal --auto --yes'
			].join('\n')
		)
		.action(async (target: string | undefined, opts, command) => {
			const bound = bind(command);
			await runHeal(bound.ctx, target, { ...opts, globals: bound.globals });
		});

	const modify = program
		.command('modify')
		.description('Develop a module against a deployed site, one revision at a time');

	withProject(modify.command('init'))
		.argument('[dir]', 'the project directory')
		.description('Link a module project to a site and write down where the answers went')
		.option('--name <package>', 'override the detected package name')
		.option('--global', 'write the link to the global config instead of drangler.json')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify init --site https://mysite.example',
				'  drangler modify init ../mantle2 --name mantle2'
			].join('\n')
		)
		.action(async (dir: string | undefined, opts, command) => {
			const bound = bind(command);
			await runModifyInit(bound.ctx, {
				...opts,
				...(dir === undefined ? {} : { dir }),
				globals: bound.globals
			});
		});

	modify
		.command('list')
		.description(
			'Every module the site keeps current: uploaded packages and followed repositories'
		)
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify list', '  drangler modify list --json'].join('\n')
		)
		.action(async (_opts, command) => {
			const bound = bind(command);
			await runModifyList(bound.ctx, { globals: bound.globals });
		});

	withProject(modify.command('status'))
		.description('What is live on the site, against what is on this disk')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify status', '  drangler modify status --json'].join(
				'\n'
			)
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runModifyStatus(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('diff'))
		.description('What differs between this disk and the site, file by file')
		.option('--name-only', 'paths only, without the counts')
		.option('--against <rev>', 'a stored revision instead of what is mounted')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify diff',
				'  drangler modify diff --name-only',
				'  drangler modify diff --against previous'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runModifyDiff(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('check'))
		.description('Everything that can be known before bytes leave this machine')
		.option('--php <path>', 'a local PHP binary, for `php -l`')
		.option('--deps', 'resolve every declared dependency against /installable')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify check',
				'  drangler modify check --php php --deps'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runModifyCheck(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('upload'))
		.description('The same as `drangler push`, for one module project')
		.option('--message <text>', 'the revision label; defaults to the git subject')
		.option('--php <path>', 'a local PHP binary, for `php -l`')
		.option('--force', 'upload despite a check finding')
		.option(
			'--defer-verify',
			'skip the site boot check on this commit; verify once after the last upload'
		)
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify upload',
				'  drangler modify upload --message "add the streak service"'
			].join('\n')
		)
		.action(async (opts, command) => {
			await push(bind(command), undefined, opts);
		});

	withProject(modify.command('revisions'))
		.description('The stored revisions of a package, newest first')
		.option('--limit <n>', 'how many to list', '20')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify revisions',
				'  drangler modify revisions --limit 5'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesRevisions(bound.ctx, place.site.id, linked(bound, {}));
				return;
			}
			await runModifyRevisions(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('activate'))
		.argument('<rev>', 'the revision to make live')
		.description('Make a stored revision live, with no bytes on the wire')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify activate 9f2c1ab4... --yes'].join('\n')
		)
		.action(async (rev: string, opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesRevert(bound.ctx, rev, place.site.id, linked(bound, {}));
				return;
			}
			await runModifyActivate(bound.ctx, rev, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('rollback'))
		.description('Activate the revision before the active one')
		.addHelpText('after', ['', 'Examples:', '  drangler modify rollback --yes'].join('\n'))
		.action(async (opts, command) => {
			const bound = bind(command);
			if (place !== null) {
				await runSitesRevertPrevious(bound.ctx, place.site.id, linked(bound, {}));
				return;
			}
			await runModifyRollback(bound.ctx, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('drop'))
		.argument('<rev>', 'the revision to delete')
		.description('Delete a stored revision and the blobs nothing else names')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify drop 3d81ee07... --yes'].join('\n')
		)
		.action(async (rev: string, opts, command) => {
			const bound = bind(command);
			await runModifyDrop(bound.ctx, rev, { ...opts, globals: bound.globals });
		});

	withProject(modify.command('release'))
		.description('Upload from a tagged commit, refusing a dirty tree')
		.requiredOption('--tag <tag>', 'the git tag to release from')
		.option('--message <text>', 'the revision label; defaults to the tag')
		.option('--php <path>', 'a local PHP binary, for `php -l`')
		.option('--force', 'upload despite a check finding')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify release --tag v1.2.0'].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				`release ${opts.tag} to the site`,
				isLocalSite(bound.globals)
			);
			if (place !== null) {
				const release = { ...opts, globals: bound.globals };
				const { tag, dir } = await releaseCommit(bound.ctx, release);
				await runPush(bound.ctx, dir, {
					...release,
					to: place.site.id,
					note: opts.message ?? tag
				});
				return;
			}
			await runModifyRelease(bound.ctx, { ...opts, globals: bound.globals });
		});

	modify
		.command('require')
		.argument('<names...>', 'composer or npm package names')
		.description('Install a package from a registry, and optionally turn it on')
		.option('--constraint <constraint>', 'a version constraint, such as ^1.10 or 3.5.0')
		.addOption(
			new Option('--registry <registry>', 'where to fetch it from').choices([
				'composer',
				'npm'
			])
		)
		.option('--enable', 'also enable each package after it installs')
		.option('--force', 'install despite an /installable refusal')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler modify require drupal/key --enable',
				'  drangler modify require drupal/redis --constraint ^1.10'
			].join('\n')
		)
		.action(async (names: string[], opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				`install ${names.join(', ')} on the site`,
				isLocalSite(bound.globals)
			);
			if (place !== null) {
				if (opts.constraint !== undefined || opts.registry !== undefined || opts.force) {
					throw new UsageError(
						'the dashboard picks the version that fits the site; drop --constraint, --registry and --force'
					);
				}
				// each step finishes before the next, since an enable needs the files in place
				const flags = dashboardSite(bound, { in: place.site.id, wait: true });
				for (const name of names) {
					await runModulesAction(bound.ctx, 'install', name, flags);
					if (opts.enable) await runModulesAction(bound.ctx, 'enable', name, flags);
				}
				return;
			}
			await runModifyRequire(bound.ctx, names, {
				...opts,
				version: opts.constraint,
				globals: bound.globals
			});
		});

	modify
		.command('enable')
		.argument('<names...>', 'module machine names')
		.description('Turn modules on, once their files are on the site')
		.addHelpText('after', ['', 'Examples:', '  drangler modify enable mantle2'].join('\n'))
		.action(async (names: string[], opts, command) => {
			const bound = bind(command);
			await confirmChange(
				bound.ctx,
				bound.globals,
				`enable ${names.join(', ')} on the site`,
				isLocalSite(bound.globals)
			);
			if (place !== null) {
				const flags = dashboardSite(bound, { in: place.site.id, wait: true });
				for (const name of names) await runModulesAction(bound.ctx, 'enable', name, flags);
				return;
			}
			await runModifyEnable(bound.ctx, names, { ...opts, globals: bound.globals });
		});

	// `dev` already clones the worker, hydrates it and hands the terminal to wrangler, and mounting
	// a module needs all of that first; a second command would mean a second workspace and two
	// wrangler processes on one port
	modify
		.command('dev')
		.argument('[wrangler-args...]', 'passed through to wrangler, after a `--`')
		.description('Alias for `drangler dev --modify .`')
		.option('--dir <path>', 'the project directory; defaults to the working directory')
		.option('--no-watch', 'upload once instead of on every change')
		.option('--interval <ms>', 'how long between change polls')
		.option('--port <n>', 'the port wrangler listens on')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler modify dev', '  drangler modify dev --port 8788'].join(
				'\n'
			)
		)
		.action(async (extra: string[], opts, command) => {
			const bound = bind(command);
			await runDevCommand(bound.ctx, extra ?? [], {
				...opts,
				modify: [opts.dir ?? bound.ctx.cwd],
				globals: bound.globals
			});
		});

	// #region dashboard
	/** the command's options with the project link filled in under every explicit flag */
	const linked = <T extends object>(
		bound: { ctx: Context; globals: GlobalOptions },
		opts: T
	): T & { globals: GlobalOptions } =>
		applyLink(bound.ctx, bound.globals, {
			...opts,
			globals: bound.globals
		} as T & { globals: GlobalOptions } & DashboardFlags);

	const SITE_ARG = 'a site id or name; the site this project is linked to when omitted';

	const DASHBOARD_NOTE =
		'This talks to the dashboard with an API key. `drangler site` talks to a site directly with its owner token.';

	program
		.command('login')
		.description('Sign in to the Drupflare dashboard, in the browser or with an API key')
		.option(...dashboardUrlOption)
		.option(
			'--api-key <key>',
			'store this key instead of signing in; also read from DRUPFLARE_API_KEY'
		)
		.option('--no-browser', 'print the sign-in address instead of opening it')
		.option('--code', 'sign in from a machine with no browser, by pasting back a code')
		.option('--read', 'ask only to read; --scope adds to it')
		.option(
			'--scope <scope...>',
			'the permissions to ask for, space or comma separated (default: read and change sites)'
		)
		.option('--org <id>', 'the organization to ask for; you choose in the browser')
		.addHelpText(
			'after',
			[
				'',
				'The sign-in is OAuth with PKCE. It makes an API key named for this machine, limited to the',
				'organization and permissions you approve, and keeps it in the system keychain (or a 0600',
				'file in the global config when there is none). Nothing is stored if the sign-in is cancelled',
				'or does not finish.',
				'',
				'CI needs no sign-in: set DRUPFLARE_API_KEY, and every command uses it.',
				'',
				'Examples:',
				'  drangler login',
				'  drangler login --read',
				'  drangler login --code',
				'  drangler login --api-key "$DRUPFLARE_API_KEY"'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runLogin(bound.ctx, { ...opts, globals: bound.globals });
		});

	program
		.command('logout')
		.description('Revoke the stored dashboard key and delete every local copy')
		.option(...dashboardUrlOption)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runLogout(bound.ctx, { dashboardUrl: opts.dashboardUrl, globals: bound.globals });
		});

	program
		.command('whoami')
		.description('Show the dashboard account, organization and key in use')
		.option(...dashboardUrlOption)
		.option('--dashboard-key <key>', 'a dashboard API key; also read from DRUPFLARE_API_KEY')
		.option('--org <id>', 'show this organization instead of the one stored with the key')
		.addHelpText(
			'after',
			['', 'For the Cloudflare credential, use `drangler cf whoami`.'].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runDashboardWhoami(bound.ctx, { ...opts, globals: bound.globals });
		});

	const sites = program
		.command('sites')
		.description('List, create, update and roll back sites through the dashboard')
		.addHelpText('after', ['', DASHBOARD_NOTE].join('\n'));

	withDashboard(sites.command('list'))
		.description('List the sites of the organization')
		.option('--limit <n>', 'stop after this many sites')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runSitesList(bound.ctx, linked(bound, opts));
		});

	withDashboard(sites.command('info'))
		.argument('[site]', SITE_ARG)
		.description('Show one site')
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesInfo(bound.ctx, siteRef(bound.globals, site), linked(bound, opts));
		});

	withWait(withDashboard(sites.command('create')))
		.description('Create a site; the dashboard answers with an operation')
		.requiredOption('--name <name>', 'the site name')
		.addOption(
			new Option('--kind <kind>', 'what to create').choices([
				'drupal',
				'nuxtpress',
				'smoke',
				'mylora',
				'custom'
			])
		)
		.option('--template <id>', 'a Drupal template id')
		.option('--hostname-label <label>', 'the first part of the site address')
		.option('--bundle <id>', 'a custom bundle the organization uploaded, for kind custom')
		.addOption(
			new Option('--plane <plane>', 'where it runs').choices(['managed', 'self-managed'])
		)
		.option(
			'--connection <id>',
			'a Cloudflare connection of the organization, for a self-managed site'
		)
		.option(
			'--custom-host <hostname>',
			'a hostname on a zone the connection can route; needs --zone'
		)
		.option('--zone <id>', 'the zone id for --custom-host')
		.addHelpText(
			'after',
			[
				'',
				DASHBOARD_NOTE,
				'',
				'Examples:',
				'  drangler sites create --name "Campus News" --template news --wait',
				'  drangler sites create --name docs --kind nuxtpress --dry-run'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runSitesCreate(bound.ctx, linked(bound, opts));
		});

	withWait(withDashboard(sites.command('upgrade')))
		.argument('[site]', SITE_ARG)
		.description('Update a site to the current release; needs --yes')
		.addHelpText(
			'after',
			[
				'',
				'The site keeps serving while the dashboard uploads the release and checks it, and puts the',
				'old release back if the check fails. `drangler site upgrade` does the same for a site in',
				'the dashboard, and deploys any other site to your own Cloudflare account.',
				'',
				'Examples:',
				'  drangler sites upgrade campus-news --yes --wait',
				'  drangler sites upgrade site_abc12345 --dry-run'
			].join('\n')
		)
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesUpgrade(bound.ctx, siteRef(bound.globals, site), linked(bound, opts));
		});

	withWait(withDashboard(sites.command('rollback')))
		.argument('[site]', SITE_ARG)
		.description('Put the code of an earlier release back; needs --yes')
		.requiredOption('--release <id>', 'the release to go back to')
		.addHelpText(
			'after',
			[
				'',
				'Only the code goes back; the data stays as it is. The dashboard checks first, and when the',
				'current release changed how the site stores data it refuses and names the options, which',
				'you take in the dashboard.',
				'',
				'Examples:',
				'  drangler sites rollback campus-news --release 2026.10.3 --yes --wait'
			].join('\n')
		)
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRollback(bound.ctx, siteRef(bound.globals, site), linked(bound, opts));
		});

	withDashboard(sites.command('health'))
		.argument('[site]', SITE_ARG)
		.description('Read the health of a site; exits 3 unless it is healthy')
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesHealth(bound.ctx, siteRef(bound.globals, site), linked(bound, opts));
		});

	const ops = program
		.command('ops')
		.description('List, follow and retry dashboard operations')
		.addHelpText('after', ['', DASHBOARD_NOTE].join('\n'));

	withDashboard(ops.command('list'))
		.argument('[site]', `${SITE_ARG}; the dashboard lists operations per site`)
		.description('The operations of a site, newest first')
		.option('--limit <n>', 'how many to list (default: 25)')
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runOpsList(bound.ctx, siteRef(bound.globals, site), linked(bound, opts));
		});

	withDashboard(ops.command('watch'))
		.argument('<id>', 'the operation id')
		.description('Follow an operation until it ends')
		.option('--wait-timeout <ms>', 'how long to follow it (default: 600000)')
		.option('--interval <ms>', 'the first pause between reads (default: 2000)')
		.addHelpText(
			'after',
			[
				'',
				'Exits 0 when it succeeded, 1 when it failed or was rolled back, 3 on timeout.'
			].join('\n')
		)
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await runOpsWatch(bound.ctx, id, linked(bound, opts));
		});

	withWait(withDashboard(ops.command('retry')))
		.argument('<id>', 'the id of a failed operation')
		.description('Start a failed operation again as a new one')
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await confirmChange(bound.ctx, bound.globals, 'run the failed operation again');
			await runOpsRetry(bound.ctx, id, linked(bound, opts));
		});

	// #region dashboard project and owner commands
	/** every command below acts on one site: `--in`, else the one this project is linked to */
	const withIn = (command: Command): Command =>
		withDashboard(command).option('--in <site>', SITE_ARG);

	const withLimit = (command: Command): Command =>
		command.option('--limit <n>', 'stop after this many rows');

	withDashboard(sites.command('link'))
		.argument('<site>', 'a site id or name')
		.description('Link this project to a dashboard site, in drangler.json')
		.addHelpText(
			'after',
			[
				'',
				'Writes the site id and organization to the project drangler.json (and the dashboard address',
				'when it is not the default). Never a key. Every dashboard command then takes this site when',
				'none is named.',
				'',
				'Examples:',
				'  drangler sites link campus-news'
			].join('\n')
		)
		.action(async (site: string, opts, command) => {
			const bound = bind(command);
			await runSitesLink(bound.ctx, site, { ...opts, globals: bound.globals });
		});

	sites
		.command('unlink')
		.description('Remove the dashboard link from drangler.json')
		.action(async (_opts, command) => {
			const bound = bind(command);
			await runSitesUnlink(bound.ctx, { globals: bound.globals });
		});

	const pushOptions = (command: Command): Command =>
		withWait(withDashboard(command))
			.argument('[path]', 'a module, theme or Drupal folder (default: the current directory)')
			.option('--to <site>', 'a dashboard site, instead of the linked one')
			.option('--only <name...>', 'push only these modules, themes or profiles')
			.option(
				'--message <text>',
				'the note kept with the change; defaults to the git subject'
			)
			.option('--note <text>', 'the same as --message')
			.option('--php <path>', 'a local PHP binary, for `php -l` (owner token)')
			.option('--deps', 'resolve declared dependencies first (owner token)')
			.option('--force', 'send despite a check finding (owner token)')
			.option('--defer-verify', 'skip the boot check on each commit (owner token)')
			.action(async (path: string | undefined, opts, command) => {
				await push(bind(command), path, opts);
			});

	pushOptions(program.command('push'))
		.description("Make a site's code match this folder; needs --yes")
		.addHelpText(
			'after',
			[
				'',
				'A project linked to a dashboard site, or --to, goes through the dashboard. Anything else goes',
				'to --site with its owner token. Each module, theme or profile is sent whole: a file of it',
				'that your folder lacks is removed from the site, and one that is not in your folder is left',
				'alone. A site that takes its code from git refuses a push; commit there instead.',
				'',
				'A Worker project is not Drupal code; `drangler deploy --to <site>` sends it.',
				'',
				'Examples:',
				'  drangler push --dry-run',
				'  drangler push --yes',
				'  drangler push --only campus_news --message "Fix the footer" --yes'
			].join('\n')
		);
	pushOptions(sites.command('push')).description('The same as `drangler push`');

	withDashboard(sites.command('revisions'))
		.argument('[site]', SITE_ARG)
		.description('The code history of a site, newest first')
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRevisions(bound.ctx, site, linked(bound, opts));
		});

	withWait(withDashboard(sites.command('revert')))
		.argument('<revision>', 'a revision id from `sites revisions`')
		.argument('[site]', SITE_ARG)
		.description('Put an earlier revision back, an edit or a release; needs --yes')
		.action(async (revision: string, site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRevert(bound.ctx, revision, site, linked(bound, opts));
		});

	withDashboard(sites.command('rename'))
		.argument('<name>', 'the new name')
		.argument('[site]', SITE_ARG)
		.description('Rename a site found on a box; no other kind can be renamed')
		.action(async (name: string, site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesRename(bound.ctx, name, site, linked(bound, opts));
		});

	withWait(withDashboard(sites.command('cleanup')))
		.argument('[site]', SITE_ARG)
		.description('Remove what a failed create left behind; needs --yes')
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesCleanup(bound.ctx, site, linked(bound, opts));
		});

	withDashboard(sites.command('admin-password'))
		.argument('[site]', SITE_ARG)
		.description('Set a new Drupal administrator password and print it once; needs --yes')
		.addHelpText(
			'after',
			[
				'',
				'Needs a key with the site.admin-password.reset permission. Nothing stores the password.'
			].join('\n')
		)
		.action(async (site: string | undefined, opts, command) => {
			const bound = bind(command);
			await runSitesAdminPassword(bound.ctx, site, linked(bound, opts));
		});

	const OWNER_NOTE =
		'The site is --in <site>, or the one this project is linked to. A write needs --yes, and --dry-run shows the request.';

	const backups = program
		.command('backups')
		.description('List, make, test and restore backups of a dashboard site')
		.addHelpText(
			'after',
			['', OWNER_NOTE, 'Downloading a backup needs a signed-in browser session.'].join('\n')
		);

	withLimit(withIn(backups.command('list')))
		.description('The backups of a site, newest first')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runBackupsList(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(backups.command('create')))
		.description('Back up a site; the dump holds no secrets')
		.option('--label <text>', 'a label for the backup')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runBackupsCreate(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(backups.command('verify')))
		.argument('<backup>', 'a backup id')
		.description(
			'Restore a backup into a scratch copy and check it; the live site is untouched'
		)
		.action(async (backup: string, opts, command) => {
			const bound = bind(command);
			await runBackupsVerify(bound.ctx, backup, linked(bound, opts));
		});

	withWait(withIn(backups.command('restore')))
		.argument('<backup>', 'a backup id')
		.requiredOption('--target <site>', 'the site whose database the restore replaces')
		.description('Restore a backup into a site, replacing its database; needs --yes')
		.action(async (backup: string, opts, command) => {
			const bound = bind(command);
			await runBackupsRestore(bound.ctx, backup, linked(bound, opts));
		});

	withIn(backups.command('export'))
		.argument('<backup>', 'a backup id')
		.description(
			'Download a backup; the dashboard needs a browser session, so this prints its link'
		)
		.action(async (_backup: string, opts, command) => {
			const bound = bind(command);
			await runBackupsExport(bound.ctx, linked(bound, opts));
		});

	const restorePoints = program
		.command('restore-points')
		.description('The saved copies of a dashboard site and its point-in-time window')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withLimit(withIn(restorePoints.command('list')))
		.description('Saved copies, newest first, and the recovery window')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runRestorePointsList(bound.ctx, linked(bound, opts));
		});

	withIn(restorePoints.command('restore'))
		.description('Restore to an earlier moment; needs a fresh sign-in, so this prints the link')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runRestorePointsRestore(bound.ctx, linked(bound, opts));
		});

	const repairs = program
		.command('repairs')
		.description('What Drupflare repaired on a dashboard site, and the repairs you can run')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withLimit(withIn(repairs.command('list')))
		.description('Repairs made on the site, newest first')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runRepairsList(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(repairs.command('run')))
		.argument(
			'<repair>',
			'pack.generation_mismatch (built-in repairs), render.empty (clear caches) or memory.highwater_rising (restart PHP)'
		)
		.description('Run a repair on the live site; needs --yes')
		.action(async (repair: string, opts, command) => {
			const bound = bind(command);
			await runRepairsRun(bound.ctx, repair, linked(bound, opts));
		});

	withWait(withIn(repairs.command('undo')))
		.argument('<id>', 'a repair id from `repairs list`')
		.description('Undo a repair; needs --yes')
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await runRepairsUndo(bound.ctx, id, linked(bound, opts));
		});

	const modules = program
		.command('modules')
		.description('Search, check, install, enable and remove Drupal modules on a dashboard site')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withIn(modules.command('search'))
		.argument('[query]', 'part of a machine name or label')
		.description('The module list for a site, with the state of each')
		.addOption(
			new Option('--state <state>', 'only this state').choices([
				'verified',
				'untested',
				'blocked'
			])
		)
		.addOption(new Option('--kind <kind>', 'only this kind').choices(['module', 'theme']))
		.action(async (query: string | undefined, opts, command) => {
			const bound = bind(command);
			await runModulesSearch(bound.ctx, query, linked(bound, opts));
		});

	withIn(modules.command('check'))
		.argument('<name>', 'a composer name such as drupal/pathauto')
		.description('Ask the site whether it can take a module; changes nothing, exits 3 if not')
		.action(async (name: string, opts, command) => {
			const bound = bind(command);
			await runModulesCheck(bound.ctx, name, linked(bound, opts));
		});

	for (const action of ['install', 'enable', 'remove'] as const) {
		withWait(withIn(modules.command(action)))
			.argument('<name>', 'a composer name such as drupal/pathauto')
			.description(
				{
					install: 'Install a module or theme; it is not enabled by this; needs --yes',
					enable: 'Enable an installed module or theme; needs --yes',
					remove: 'Remove a module; refused while another enabled module needs it; needs --yes'
				}[action]
			)
			.option('--confirm', 'confirm a module that has never run on a site')
			.action(async (name: string, opts, command) => {
				const bound = bind(command);
				await runModulesAction(bound.ctx, action, name, linked(bound, opts));
			});
	}

	withWait(withIn(modules.command('theme-default')))
		.argument('<name>', 'an enabled theme')
		.option('--target <which>', 'default or admin (default: default)')
		.description('Make a theme the default or the admin theme; needs --yes')
		.action(async (name: string, opts, command) => {
			const bound = bind(command);
			await runModulesThemeDefault(bound.ctx, name, linked(bound, opts));
		});

	const environments = program
		.command('environments')
		.description('List, create and delete staging and dev copies of a dashboard site')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withIn(environments.command('list'))
		.description('The staging, dev and preview copies of a site')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runEnvironmentsList(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(environments.command('create')))
		.requiredOption('--kind <kind>', 'staging or dev')
		.option('--backup <id>', 'copy this backup (default: the newest restorable one)')
		.description('Make a staging or dev copy; needs --yes')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runEnvironmentsCreate(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(environments.command('delete')))
		.argument('<environment>', 'an environment id')
		.description('Delete an environment; the original site is untouched; needs --yes')
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await runEnvironmentsDelete(bound.ctx, id, linked(bound, opts));
		});

	const previews = program
		.command('previews')
		.description('List, create and delete temporary previews of a dashboard site')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withIn(previews.command('list'))
		.description('The previews of a site, with when each is deleted')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runPreviewsList(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(previews.command('create')))
		.option('--backup <id>', 'copy this backup (default: the newest restorable one)')
		.option(
			'--ttl-hours <n>',
			'delete the preview after this many hours (1 to 336; default 72)'
		)
		.description('Make a temporary preview; needs --yes')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runPreviewsCreate(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(previews.command('delete')))
		.argument('<preview>', 'a preview id')
		.description('Delete a preview now; needs --yes')
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await runEnvironmentsDelete(bound.ctx, id, linked(bound, opts));
		});

	const remotes = program
		.command('remotes')
		.description('The repositories attached to a dashboard site')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withIn(remotes.command('list'))
		.description('Attached repositories and the result of the last pull on each')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runRemotesList(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(remotes.command('pull')))
		.argument('<remote>', 'a remote id from `remotes list`')
		.description('Pull a repository onto the site; needs --yes')
		.action(async (id: string, opts, command) => {
			const bound = bind(command);
			await runRemotesPull(bound.ctx, id, linked(bound, opts));
		});

	const orgWide = (command: Command): Command =>
		command.option('--org-wide', 'the organization instead of a site');

	const budget = program
		.command('budget')
		.description('Read or set the spend budget of a dashboard site or organization')
		.addHelpText(
			'after',
			[
				'',
				OWNER_NOTE,
				'Raising a budget needs a fresh sign-in, which a key cannot give; drangler prints the page.'
			].join('\n')
		);

	orgWide(withIn(budget.command('get')))
		.description('The budget, the allowance and the views counted so far')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runBudgetGet(bound.ctx, linked(bound, opts));
		});

	orgWide(withIn(budget.command('set')))
		.requiredOption('--percent <n>', 'the budget as a percent of the monthly allowance')
		.addOption(
			new Option('--enforcement <mode>', 'what happens at the budget')
				.choices(['block', 'alert'])
				.makeOptionMandatory()
		)
		.description('Set a budget; lowering it needs the billing role; needs --yes')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runBudgetSet(bound.ctx, linked(bound, opts));
		});

	orgWide(withIn(program.command('usage')))
		.description('Views for one month, per day, for a site or the organization')
		.option('--month <YYYY-MM>', 'the month (default: this one)')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runUsage(bound.ctx, linked(bound, opts));
		});

	const domains = program
		.command('domains')
		.description('The custom domains of a dashboard site')
		.addHelpText('after', ['', OWNER_NOTE].join('\n'));

	withIn(domains.command('list'))
		.description('The domains that serve the site and the latest attach')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runDomainsList(bound.ctx, linked(bound, opts));
		});

	withIn(domains.command('attach'))
		.argument('<hostname>', 'the domain to attach')
		.description('Attach a domain; needs a fresh sign-in, so this prints the link')
		.action(async (_hostname: string, opts, command) => {
			const bound = bind(command);
			await runDomainsHandoff(bound.ctx, 'domain-attach', linked(bound, opts));
		});

	withIn(domains.command('release'))
		.argument('<hostname>', 'the domain to release')
		.description('Release a domain; needs a fresh sign-in, so this prints the link')
		.action(async (_hostname: string, opts, command) => {
			const bound = bind(command);
			await runDomainsHandoff(bound.ctx, 'domain-release', linked(bound, opts));
		});

	const keys = program
		.command('keys')
		.description('The API keys of the organization')
		.addHelpText(
			'after',
			[
				'',
				'Making and revoking keys need a signed-in browser session: the API Keys page.'
			].join('\n')
		);

	withLimit(withDashboard(keys.command('list')))
		.description('Keys, their permissions and when each expires; secrets are never shown')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runKeysList(bound.ctx, linked(bound, opts));
		});
	// #endregion

	const config = program
		.command('config')
		.description(
			'Inspect a wrangler configuration, and read or change the settings of a dashboard site'
		);

	withIn(config.command('get'))
		.argument('[setting]', 'one setting, by its key')
		.option('--fresh', 'ask the site instead of using the stored copy')
		.description(
			'The settings this key can read, where each comes from, and where to change it'
		)
		.action(async (setting: string | undefined, opts, command) => {
			const bound = bind(command);
			await runConfigGet(bound.ctx, setting, linked(bound, opts));
		});

	withWait(withIn(config.command('set')))
		.argument('<assignments...>', 'KEY=VALUE, one or more')
		.description(
			'Change runtime settings of a dashboard site; other groups are for the dashboard; needs --yes'
		)
		.action(async (assignments: string[], opts, command) => {
			const bound = bind(command);
			await runConfigSet(bound.ctx, assignments, linked(bound, opts));
		});

	withLimit(withIn(config.command('history')))
		.description('The settings changes made through the dashboard, newest first')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runConfigHistory(bound.ctx, linked(bound, opts));
		});

	withWait(withIn(config.command('revert')))
		.argument('<change>', 'a change id from `config history`')
		.description('Put the settings of one change back to what they held before; needs --yes')
		.action(async (change: string, opts, command) => {
			const bound = bind(command);
			await runConfigRevert(bound.ctx, change, linked(bound, opts));
		});
	config
		.command('check')
		.argument('<file>', 'path to wrangler.jsonc')
		.description(
			'Score a wrangler config against the deployments this project has shipped wrong'
		)
		.addOption(
			new Option('--plan <plan>', 'state the account plan instead of looking it up').choices([
				'free',
				'paid',
				'unknown'
			])
		)
		.action(async (file: string, opts, command) => {
			const bound = bind(command);
			await runConfigCheck(bound.ctx, file, {
				...opts,
				json: bound.globals.json,
				...(bound.globals.config.account.value === null
					? {}
					: { account: bound.globals.config.account.value })
			});
		});
	config
		.command('levers')
		.argument('<file>', 'path to wrangler.jsonc')
		.description('The optional levers a config declares, and the real state of each')
		.option('--check', 'request the origin FILES_PUBLIC_URL names and report what it answered')
		.addHelpText(
			'after',
			[
				'',
				'Every lever here is optional and the site is correct without it, so an unset one is',
				'reported rather than warned about.',
				'',
				'Examples:',
				'  drangler config levers wrangler.jsonc',
				'  drangler config levers wrangler.jsonc --check'
			].join('\n')
		)
		.action(async (file: string, opts, command) => {
			const bound = bind(command);
			await runConfigLevers(bound.ctx, file, {
				...opts,
				json: bound.globals.json,
				timeoutMs: bound.globals.timeoutMs
			});
		});
	config
		.command('where')
		.description('Which file supplied each setting, and which files were searched')
		.action((_opts, command) => {
			const bound = bind(command);
			runConfigWhere(bound.ctx, bound.globals.config, { json: bound.globals.json });
		});

	const cf = program.command('cf').description('Cloudflare account and Worker operations');
	cf.command('whoami')
		.description('Report which Cloudflare credential drangler would use')
		.action(async (_opts, command) => {
			const bound = bind(command);
			await runWhoami(bound.ctx, { json: bound.globals.json });
		});
	cf.command('workers')
		.description('List the account workers, and compare against a saved baseline')
		.option('--save <file>', 'write the current list as a baseline')
		.option('--compare <file>', 'exit 3 when the list differs from this baseline')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runWorkers(bound.ctx, {
				...opts,
				json: bound.globals.json,
				...(bound.globals.config.account.value === null
					? {}
					: { account: bound.globals.config.account.value })
			});
		});
	cf.command('cpu')
		.argument('<capture>', 'a saved `wrangler tail --format json` capture')
		.description('Summarise cpuTime per execution model, and refuse an untrustworthy capture')
		.action(async (capture: string, _opts, command) => {
			const bound = bind(command);
			await runCpu(bound.ctx, capture, { json: bound.globals.json });
		});

	const withAccount = (
		command: Parameters<typeof bind>[0],
		opts: Record<string, unknown> = {}
	) => {
		const bound = bind(command);
		const account = bound.globals.config.account.value;
		return {
			ctx: bound.ctx,
			globals: bound.globals,
			opts: {
				...opts,
				json: bound.globals.json,
				...(account === null ? {} : { account })
			}
		};
	};

	cf.command('plane')
		.description('Report which plane this credential reaches, and what it cannot do')
		.action(async (_opts, command) => {
			const { ctx, opts } = withAccount(command);
			await runPlane(ctx, opts);
		});
	cf.command('deploy')
		.argument('<worker>', 'the worker to upload to')
		.description('Upload a built Worker; the module set is replaced whole')
		.option('--directory <dir>', 'the built Worker to upload', 'dist')
		.option('--compatibility-date <date>', 'the compatibility date to record')
		.action(async (worker: string, o, command) => {
			const { ctx, opts, globals } = withAccount(command, o);
			if (!(await approveChange(ctx, globals, `replace the code of ${worker}`))) return;
			await runDeploy(ctx, worker, opts);
		});
	cf.command('delete')
		.argument('<worker>', 'the worker to remove')
		.description('Delete a Worker from the account')
		.action(async (worker: string, _o, command) => {
			const { ctx, opts, globals } = withAccount(command);
			if (!(await approveChange(ctx, globals, `delete the Worker ${worker}`))) return;
			await runDelete(ctx, worker, opts);
		});
	cf.command('fork')
		.argument('<source>', 'the worker to copy configuration from')
		.argument('<destination>', 'the worker to create')
		.description('Copy a Worker configuration onto a new name')
		.option('--directory <dir>', 'the built Worker to upload', 'dist')
		.option('--durable-objects <mode>', 'fresh or shared', 'fresh')
		.action(async (source: string, destination: string, o, command) => {
			const { ctx, opts, globals } = withAccount(command, o);
			const what = `create or replace the Worker ${destination}`;
			if (!(await approveChange(ctx, globals, what))) return;
			await runFork(ctx, source, destination, opts);
		});
	cf.command('settings')
		.argument('<worker>', 'the worker to read')
		.description('Report a Worker compatibility settings, tags and bindings')
		.action(async (worker: string, _o, command) => {
			const { ctx, opts } = withAccount(command);
			await runSettings(ctx, worker, opts);
		});
	cf.command('bindings')
		.argument('<worker>', 'the worker to read')
		.description('List a Worker bindings')
		.action(async (worker: string, _o, command) => {
			const { ctx, opts } = withAccount(command);
			await runBindings(ctx, worker, opts);
		});
	cf.command('secret')
		.argument('<worker>', 'the worker to act on')
		.argument('<action>', 'list, put or delete')
		.argument('[name]', 'the secret name, for put and delete')
		.description('List, set or remove a Worker secret; values are never printed')
		.option('--value <value>', 'the value to set, instead of being asked')
		.action(async (worker: string, action: string, name: string | undefined, o, command) => {
			const { ctx, opts, globals } = withAccount(command, o);
			if (action === 'put' || action === 'delete') {
				const what = `${action} the secret ${name ?? ''} on ${worker}`;
				if (!(await approveChange(ctx, globals, what))) return;
			}
			await runSecret(ctx, worker, action, name, opts);
		});
	cf.command('assets')
		.argument('<worker>', 'the worker to sync assets onto')
		.description('Upload a whole asset tree; a path left out of it is deleted')
		.option('--directory <dir>', 'the asset tree to upload', 'public')
		.action(async (worker: string, o, command) => {
			const { ctx, opts, globals } = withAccount(command, o);
			if (!(await approveChange(ctx, globals, `replace the assets of ${worker}`))) return;
			await runAssets(ctx, worker, opts);
		});
	cf.command('versions')
		.argument('<worker>', 'the worker to read')
		.description('List the versions the platform still holds')
		.action(async (worker: string, _o, command) => {
			const { ctx, opts } = withAccount(command);
			await runVersions(ctx, worker, opts);
		});
	cf.command('rollback')
		.argument('<worker>', 'the worker to re-point')
		.argument('<version>', 'the version to serve')
		.description('Re-point a Worker at a version it already holds, creating no new version')
		.action(async (worker: string, version: string, _o, command) => {
			const { ctx, opts, globals } = withAccount(command);
			const what = `make ${worker} serve version ${version}`;
			if (!(await approveChange(ctx, globals, what))) return;
			await runRollback(ctx, worker, version, opts);
		});

	const secrets = program
		.command('secrets')
		.description('Credential checks on migration artifacts');
	secrets
		.command('scan')
		.argument('<paths...>', 'files or directories to scan')
		.description('Find credentials in a dump, a settings.php or a tree, without printing them')
		.action(async (paths: string[], _opts, command) => {
			const bound = bind(command);
			await runSecretsScan(bound.ctx, paths, { json: bound.globals.json });
		});

	const migrate = program
		.command('migrate')
		.description('Move a site between a VPS and Cloudflare Workers, in either direction');

	migrate
		.command('survey')
		.description('Read a VPS Drupal over SSH: versions, database, modules, files')
		.requiredOption('--host <target>', 'ssh destination, as [user@]host[:port]')
		.requiredOption('--root <path>', 'absolute Drupal root on that host')
		.option('--identity <file>', 'ssh private key, passed to ssh as -i')
		.option('--replay <file>', 'drive the survey from a recorded transcript')
		.option('--out <file>', 'write the survey as JSON')
		.option('--resume', 're-run only the steps with neither a value nor a recorded error')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler migrate survey --host deploy@old.example --root /var/www/html',
				'  drangler migrate survey --host deploy@old.example --root /var/www/html --dry-run',
				'  drangler migrate survey --host deploy@old.example --root /var/www/html --resume --out survey.json'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runSurveyCommand(bound.ctx, {
				...opts,
				json: bound.globals.json,
				dryRun: bound.globals.dryRun
			});
		});

	withPreview(migrate.command('preview'));

	migrate
		.command('plan')
		.description('Score a survey against the platform limits and order the work')
		.option('--survey <file>', 'a survey written by `migrate survey --out`')
		.option('--target-php <version>', 'the PHP version the destination runs, if you know it')
		.option(
			'--code <dir>',
			'a Drupal root or preview folder; reads modules, composer.lock and settings.php'
		)
		.addOption(
			new Option('--to <where>', 'direction of travel')
				.choices(['workers', 'vps'])
				.default('workers')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runPlanCommand(bound.ctx, {
				...opts,
				json: bound.globals.json,
				...(bound.globals.config.site.value === null
					? {}
					: { site: bound.globals.config.site.value })
			});
		});

	migrate
		.command('eligibility')
		.description('Can this site move in this direction today, and what would have to change')
		.addOption(
			new Option('--to <where>', 'direction of travel')
				.choices(['workers', 'vps'])
				.default('workers')
		)
		.option('--survey <file>', 'a survey written by `migrate survey --out`')
		.option('--target-php <version>', 'the PHP version the destination runs, if you know it')
		.option('--assume-worst', 'score every unmeasured criterion as a blocker')
		.addOption(new Option('--require <verdict>', 'exit 3 below this verdict').choices(['go']))
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler migrate eligibility --survey survey.json',
				'  drangler migrate eligibility --to vps --survey survey.json',
				'  drangler migrate eligibility --survey survey.json --assume-worst'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runEligibility(bound.ctx, { ...opts, globals: bound.globals });
		});

	migrate
		.command('export')
		.description('Pull a deployed site database out through /export')
		.option('--url <origin>', 'the deployed worker origin; defaults to --site or the config')
		.option('--all', 'include the regenerable bins, which are structure-only by default')
		.option('--out <file>', 'write the dump')
		.option('--chunked', 'pull the dump one chunk at a time, recording a cursor as it goes')
		.option('--resume', 'continue from the cursor a previous run recorded')
		.option(
			'--checkpoint <file>',
			'where that cursor lives (default: .drangler/migration.json)'
		)
		.option('--chunk-chars <n>', 'characters per chunk')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler migrate export --out worker.sql',
				'  drangler migrate export --chunked --out worker.sql',
				'  drangler migrate export --resume --out worker.sql'
			].join('\n')
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runExportCommand(bound.ctx, {
				...opts,
				json: bound.globals.json,
				site: bound.globals.config.siteName.value,
				...(opts.url === undefined && bound.globals.config.site.value !== null
					? { url: bound.globals.config.site.value }
					: {}),
				...(bound.globals.config.token.value === null
					? {}
					: { token: bound.globals.config.token.value })
			});
		});

	migrate
		.command('convert')
		.description(
			'Convert a SQL dump between MySQL and SQLite, or a PostgreSQL pg_dump into SQLite'
		)
		.requiredOption('--in <file>', 'the dump to read')
		.addOption(
			new Option('--from <dialect>', 'source dialect')
				.choices(['mysql', 'sqlite', 'pgsql'])
				.makeOptionMandatory()
		)
		.addOption(
			new Option('--to <dialect>', 'target dialect')
				.choices(['mysql', 'sqlite'])
				.makeOptionMandatory()
		)
		.option('--out <file>', 'write the converted dump')
		.option('--skip-unsupported', 'record an unconvertible statement and continue')
		.option('--no-split-rows', 'keep multi-row VALUES lists instead of one INSERT per row')
		.option(
			'--max-statement-chars <n>',
			'refuse a row wider than this; 0 turns the ceiling off (default: 100000 into SQLite)'
		)
		.action(async (opts, command) => {
			const bound = bind(command);
			await runConvertCommand(bound.ctx, {
				...opts,
				json: bound.globals.json,
				...(opts.maxStatementChars === undefined
					? {}
					: { maxStatementChars: Number(opts.maxStatementChars) })
			});
		});

	migrate
		.command('install')
		.description(
			'Land a migrated database or asset in a workspace, backing up what it replaces'
		)
		.option('--db <file>', 'a SQLite database file to install as assets/drupal/site.sqlite')
		.option(
			'--code <docroot>',
			'carry the source modules, themes, profiles and libraries inside the database'
		)
		.option(
			'--asset <from=to>',
			'any other file, with a workspace-relative destination; repeatable',
			(value: string, all: string[] = []) => [...all, value]
		)
		.option('--repack', "run the checkout's SQL pack script afterwards, so --db ships")
		.option(
			'--resume',
			'report the backup set an earlier run took rather than refusing over it'
		)
		.option('--checkpoint <file>', 'where the migration checkpoint lives')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runInstallCommand(bound.ctx, { ...opts, globals: bound.globals });
		});

	migrate
		.command('delta')
		.description('The second dump table set, and the re-seed that fails silently if skipped')
		.option('--survey <file>', 'a survey, so contrib entity tables reach the set')
		.addHelpText('after', ['', 'Examples:', '  drangler migrate delta'].join('\n'))
		.action((opts, command) => {
			const bound = bind(command);
			runDeltaCommand(bound.ctx, { ...opts, globals: bound.globals });
		});

	migrate
		.command('cutover')
		.description('The steps a human confirms, and the three things no mechanism catches')
		.option('--checklist', 'print the checklist; it is the only mode there is')
		.addHelpText(
			'after',
			['', 'Examples:', '  drangler migrate cutover --checklist'].join('\n')
		)
		.action((opts, command) => {
			const bound = bind(command);
			runCutoverCommand(bound.ctx, { ...opts, globals: bound.globals });
		});

	migrate
		.command('files')
		.description('Write the managed files in a dump back onto a filesystem')
		.requiredOption('--from-dump <file>', 'a dump written by `drangler migrate export`')
		.option('--out <dir>', 'where the tree lands')
		.addHelpText(
			'after',
			[
				'',
				'Examples:',
				'  drangler migrate files --from-dump worker.sql --out ./files',
				'  drangler migrate files --from-dump worker.sql --json'
			].join('\n')
		)
		.action((opts, command) => {
			const bound = bind(command);
			runFilesCommand(bound.ctx, { ...opts, globals: bound.globals });
		});

	migrate
		.command('restore')
		.description('Put a backup set taken by `migrate install` back where it came from')
		.requiredOption('--backup <dir>', 'a directory holding backup.json')
		.action(async (opts, command) => {
			const bound = bind(command);
			await runRestoreCommand(bound.ctx, { ...opts, json: bound.globals.json });
		});

	return program;
}
