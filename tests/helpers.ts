import { cloudflare, workforce } from '@drupflare/workforce';
import type { CloudflareTarget } from '../src/cloudflare/client';
import { resolveConfig, type ConfigDiscovery } from '../src/config/file';
import { DEFAULT_TIMEOUT_MS, type GlobalOptions } from '../src/config/globals';
import type { Context } from '../src/context';
import type { FetchLike } from '../src/health/probe';
import { scriptedRunner, type CommandResult } from '../src/host/exec';
import { memoryFiles } from '../src/host/files';
import { unavailableKeychain } from '../src/host/keychain';
import { unavailableLoopback } from '../src/host/loopback';
import { bufferIo, type BufferIo } from '../src/io';

export interface TestContext extends Context {
	io: BufferIo;
}

/** A context with every seam replaced; no spec reaches a process, a socket or the filesystem. */
export function testContext(over: Partial<Context> = {}): TestContext {
	return {
		io: bufferIo(),
		files: memoryFiles(),
		runner: scriptedRunner({}),
		fetch: fakeFetch(() => new Response('', { status: 200 })),
		// no terminal by default, so a spec that reaches a prompt fails the way a pipe does
		ask: async () => null,
		// refuses by default, so a spec that reaches the keychain sees the headless-Linux path
		keychain: unavailableKeychain('no keychain in the gate lane'),
		dashboardKeychain: unavailableKeychain('no keychain in the gate lane'),
		// a spec that signs in supplies its own listener
		loopback: unavailableLoopback('no listener in the gate lane'),
		env: {},
		cwd: '/ws/worker',
		now: () => new Date('2026-08-14T00:00:00.000Z'),
		...over
	} as TestContext;
}

/**
 * The inherited flags, resolved, so a spec calling a command directly does not assemble them.
 *
 * The config comes from whichever context is passed, so a spec seeding a `drangler.json` in
 * `memoryFiles` gets it resolved here the same way the parser would.
 */
export function testGlobals(
	over: Partial<GlobalOptions> = {},
	ctx: Context = testContext(),
	discovery: ConfigDiscovery = {}
): GlobalOptions {
	return {
		json: false,
		quiet: false,
		verbose: false,
		yes: false,
		dryRun: false,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		config: resolveConfig(ctx, discovery),
		...over
	};
}

/** Wraps a handler as a `fetch`, recording every URL it was asked for. */
export function fakeFetch(
	handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): FetchLike & { urls: string[] } {
	const urls: string[] = [];
	const fn = async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		urls.push(url);
		return await handler(url, init);
	};
	return Object.assign(fn, { urls }) as unknown as FetchLike & { urls: string[] };
}

/** A Cloudflare target backed by a stubbed fetch, so no `cf` spec reaches the network. */
export function fakeTarget(fetch: FetchLike, account = 'acct'): CloudflareTarget {
	return {
		account,
		client: workforce({ plane: cloudflare({ accountId: account, token: 'tok', fetch }) })
	};
}

export const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });
export const fail = (code: number, stderr = ''): CommandResult => ({ code, stdout: '', stderr });

/** the workspace path every workspace spec builds against; matches `testContext().cwd` */
export const WORKSPACE = '/ws/worker';

/** the canonical config, cut down to what drangler reads out of it */
export const WORKER_CONFIG = JSON.stringify({
	name: 'drupflare',
	main: 'src/site.ts',
	compatibility_date: '2026-08-01',
	compatibility_flags: ['nodejs_compat'],
	vars: { PLAN: 'free' },
	durable_objects: { bindings: [{ name: 'SITE', class_name: 'SitePhpDurableObject' }] },
	migrations: [{ tag: 'v1', new_sqlite_classes: ['SitePhpDurableObject'] }],
	assets: { directory: './assets', binding: 'ASSETS' },
	triggers: { crons: ['*/5 * * * *'] },
	alias: { './runtime/php-binary.js': './src/runtime/php-binary-raw.ts' }
});

/** the path the alias above points at, which is what the artifact checks read the seam from */
export const WORKER_SEAM_PATH = 'src/runtime/php-binary-raw.ts';

/**
 * The shipping binary seam, whose `from` specifiers are what names the interpreter files.
 *
 * A raw `CompiledWasm` import of the whole binary. The zstd frame and its decoder went when
 * Cloudflare removed the compressed bundle limit on 2026-09-04, so a fixture carrying them models
 * a seam nothing deploys.
 */
export const WORKER_SEAM = [
	"import PHPFactory from '../../.interp/php8.5-worker.tuned.mjs';",
	"import wasmModule from '../../.interp/php8.5.wasm';"
].join('\n');

/**
 * A hydrated `drupflare/worker` checkout, as far as drangler ever looks at one.
 *
 * Only the paths a check reads: the package name, the config, the binary seam, and every generated
 * artifact. A fixture that mirrored the whole 3.9 GB tree would assert nothing extra and rot on the
 * first file the worker adds.
 */
export function workerTree(over: Record<string, string> = {}): Record<string, string> {
	return {
		[`${WORKSPACE}/package.json`]: JSON.stringify({ name: '@drupflare/worker' }),
		[`${WORKSPACE}/.git/HEAD`]: 'ref: refs/heads/master',
		[`${WORKSPACE}/node_modules/.bin/wrangler`]: '#!/bin/sh',
		[`${WORKSPACE}/wrangler.jsonc`]: WORKER_CONFIG,
		[`${WORKSPACE}/${WORKER_SEAM_PATH}`]: WORKER_SEAM,
		[`${WORKSPACE}/assets/robots.txt`]: 'User-agent: *\n',
		[`${WORKSPACE}/assets/driver.json`]: '{}',
		[`${WORKSPACE}/assets/spool-sw.js`]: '// spool',
		[`${WORKSPACE}/assets/.spool/client.js`]: '// spool client',
		[`${WORKSPACE}/assets/prefill.json`]: '{}',
		[`${WORKSPACE}/assets/core/misc/drupal.js`]: 'asset',
		[`${WORKSPACE}/assets/modules/system/system.css`]: 'asset',
		[`${WORKSPACE}/assets/drupal-pf/core.pf.json`]: '{}',
		[`${WORKSPACE}/assets/drupal-pf/core.pf.bin`]: 'packed',
		[`${WORKSPACE}/assets/drupal-sql/manifest.json`]: '{"chunks":79}',
		[`${WORKSPACE}/assets/drupal/twig-bake.json`]: '{}',
		[`${WORKSPACE}/.interp/php8.5-worker.tuned.mjs`]: 'glue',
		[`${WORKSPACE}/.interp/php8.5.wasm`]: 'binary',
		...over
	};
}

/** PHP serialize() for the shapes config uses, so a fixture is the bytes Drupal would store */
export function phpSerialize(value: unknown): string {
	if (value === null) return 'N;';
	if (typeof value === 'boolean') return `b:${value ? 1 : 0};`;
	if (typeof value === 'number') return `i:${value};`;
	if (typeof value === 'string') return `s:${Buffer.byteLength(value, 'latin1')}:"${value}";`;
	const entries = Object.entries(value as Record<string, unknown>);
	return `a:${entries.length}:{${entries.map(([k, v]) => phpSerialize(k) + phpSerialize(v)).join('')}}`;
}
