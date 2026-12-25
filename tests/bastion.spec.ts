import { describe, expect, it } from 'vitest';
import { BASTION_VARS } from '../src/commands/bastion';
import {
	nodeRunner,
	scriptedRunner,
	type CommandResult,
	type ScriptedRunner
} from '../src/host/exec';
import { memoryFiles } from '../src/host/files';
import { run } from '../src/run';
import { fakeFetch, testContext } from './helpers';

const DIGEST = 'a'.repeat(64);
const BUNDLE =
	'https://github.com/drupflare/worker/releases/download/v1.0.5/drupflare-box-bundle-1.0.5.tar.gz';
const HOST = 'www.example.org';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

interface Box extends ScriptedRunner {
	sites: { host: string; bindings?: Record<string, string> }[];
}

/**
 * A server that keeps its sites the way bastion does.
 *
 * `released` is bastion 1.0.1, whose `site add` has no `--vars-file`; a real run against it is what
 * found that.
 */
function box(
	options: { hosts?: string[]; failing?: string; released?: boolean; stopped?: boolean } = {}
): Box & ScriptedRunner {
	const script = scriptedRunner({});
	const sites: Box['sites'] = (options.hosts ?? []).map((host) => ({
		host,
		bindings: { ...BASTION_VARS }
	}));
	return {
		sites,
		calls: script.calls,
		spawn: script.spawn,
		runToFile: script.runToFile,
		async run(file, args, opts = {}) {
			script.calls.push({
				file,
				args: [...args],
				mode: 'run',
				...(opts.input === undefined ? {} : { input: opts.input })
			});
			if (file === 'git') return ok('abc\trefs/tags/v1.0.5\n');
			const command = args.at(-1) ?? '';
			if (options.failing !== undefined && command.includes(options.failing)) {
				return { code: 2, stdout: '', stderr: 'bundle_invalid' };
			}
			if (options.stopped === true && command.endsWith(' reload')) {
				return {
					code: 2,
					stdout: '{"error":{"message":"bastion is not running, so there is nothing to reload"}}',
					stderr: ''
				};
			}
			if (command.includes('mktemp')) return ok('/tmp/drangler-Ab12Cd34Ef');
			if (command.endsWith('site add --help')) {
				return ok(options.released ? '--tenant --bundle' : '--tenant --vars-file <path>');
			}
			if (command.endsWith('site list')) return ok(JSON.stringify({ sites }));
			if (command.includes('site add ')) {
				sites.push({
					host: HOST,
					...(command.includes('--vars-file') ? { bindings: { ...BASTION_VARS } } : {})
				});
			}
			if (command.endsWith('config get tenants')) {
				return ok(JSON.stringify({ value: [{ name: 'acme', sites }] }));
			}
			if (command.endsWith('config set tenants "$(cat)"')) {
				const [tenant] = JSON.parse(opts.input!) as [{ sites: Box['sites'] }];
				sites.splice(0, sites.length, ...tenant.sites);
			}
			return ok();
		}
	};
}

const sums = () =>
	fakeFetch(
		() => new Response(`${DIGEST}  drupflare-box-bundle-1.0.5.tar.gz\n`, { status: 200 })
	);

const remote = (runner: ScriptedRunner) =>
	runner.calls.filter((c) => c.file === 'ssh').map((c) => c.args.at(-1)!);

const deploy = (...args: string[]) => ['bastion', 'deploy', HOST, ...args];

const NEW = ['--on', 'box.example.com', '--tenant', 'acme', '--yes'];

describe('bastion deploy', () => {
	it('adds a new site on a released bastion and binds the default vars', async () => {
		const runner = box({ released: true });
		const ctx = testContext({ runner, fetch: sums() });
		const code = await run(ctx, deploy(...NEW));

		expect(code).toBe(0);
		expect(remote(runner).slice(0, 3)).toEqual([
			'bastion --json site list',
			`bastion --json site add '${HOST}' --tenant 'acme' --bundle '${BUNDLE}' --probe drupflare --checksum '${DIGEST}'`,
			'bastion --json config get tenants'
		]);
		expect(remote(runner).at(-1)).toBe('bastion --json reload');
		expect(runner.sites[0]!.bindings).toEqual(BASTION_VARS);
		expect(ctx.io.stdout.join('\n')).toContain(`drangler site claim ${HOST}`);
	});

	it('deploys a new version and leaves bound vars alone', async () => {
		const runner = box({ hosts: [HOST] });
		const code = await run(
			testContext({ runner }),
			deploy('--on', 'box.example.com', '--bundle', '/srv/payload.tar.gz', '--yes')
		);

		expect(code).toBe(0);
		expect(remote(runner)).toEqual([
			'bastion --json site list',
			`bastion --json deploy '${HOST}' '/srv/payload.tar.gz'`,
			'bastion --json config get tenants',
			'bastion --json reload'
		]);
	});

	it('binds what a half-finished run left out, without replacing what is set', async () => {
		const runner = box({ hosts: [HOST] });
		runner.sites[0]!.bindings = { CMS: 'wordpress', API_TOKEN: "it's-mine" };
		const ctx = testContext({ runner });
		await run(
			ctx,
			deploy('--on', 'box.example.com', '--bundle', '/srv/p.tar.gz', '--yes', '--verbose')
		);

		expect(runner.sites[0]!.bindings!['LAZY_MOUNT']).toBe('1');
		expect(runner.sites[0]!.bindings!['CMS']).toBe('wordpress');
		// the server's own values go back over stdin: in no argument list and no log, even verbose
		expect([...ctx.io.stderr, ...ctx.io.stdout].join('\n')).not.toContain('mine');
		expect(remote(runner).join('\n')).not.toContain('mine');
		expect(runner.sites[0]!.bindings!['API_TOKEN']).toBe("it's-mine");
	});

	it('sends your own vars only in a private file, and removes it', async () => {
		const runner = box();
		const files = memoryFiles({ '/ws/worker/vars.json': '{"API_TOKEN":"s3cret-value"}' });
		const ctx = testContext({ runner, files, fetch: sums() });
		const code = await run(ctx, deploy(...NEW, '--vars', 'vars.json'));

		expect(code).toBe(0);
		const sent = remote(runner);
		expect(sent.join('\n')).not.toContain('s3cret-value');
		const write = runner.calls.find((c) => c.input?.includes('s3cret-value'))!;
		expect(write.args.at(-1)).toMatch(/^umask 077; f=\$\(mktemp/);
		expect(sent.join('\n')).toContain(`--vars-file '/tmp/drangler-Ab12Cd34Ef'`);
		expect(sent).toContain(`rm -f '/tmp/drangler-Ab12Cd34Ef'`);
		expect([...ctx.io.stderr, ...ctx.io.stdout].join('\n')).not.toContain('s3cret-value');
	});

	it('removes the private file when site add fails', async () => {
		const runner = box({ failing: '--bundle' });
		const files = memoryFiles({ '/ws/worker/vars.json': '{"API_TOKEN":"s3cret-value"}' });
		const ctx = testContext({ runner, files, fetch: sums() });
		const code = await run(ctx, deploy(...NEW, '--vars', 'vars.json'));

		expect(code).toBe(1);
		expect(remote(runner).at(-1)).toBe(`rm -f '/tmp/drangler-Ab12Cd34Ef'`);
		expect([...ctx.io.stderr, ...ctx.io.stdout].join('\n')).not.toContain('s3cret-value');
	});

	it('says to start bastion when it is not running, rather than failing', async () => {
		const runner = box({ released: true, stopped: true });
		const ctx = testContext({ runner, fetch: sums() });
		const code = await run(ctx, deploy(...NEW));

		expect(code).toBe(0);
		expect(ctx.io.stdout.join('\n')).toContain('bastion up');
		expect(runner.sites[0]!.bindings).toEqual(BASTION_VARS);
	});

	it('refuses --vars on a bastion with no --vars-file, before writing anything', async () => {
		const runner = box({ released: true });
		const files = memoryFiles({ '/ws/worker/vars.json': '{"API_TOKEN":"s3cret-value"}' });
		const ctx = testContext({ runner, files, fetch: sums() });
		const code = await run(ctx, deploy(...NEW, '--vars', 'vars.json'));

		expect(code).toBe(2);
		expect(remote(runner)).toEqual([
			'bastion --json site list',
			'bastion --json site add --help'
		]);
	});

	it('gives a real child process what it is handed on stdin', async () => {
		const result = await nodeRunner().run('cat', [], { input: "a 'quoted' $(value)" });
		expect(result).toMatchObject({ code: 0, stdout: "a 'quoted' $(value)" });
	});

	it('refuses to touch the server without --yes', async () => {
		const runner = box();
		const code = await run(testContext({ runner }), deploy('--on', 'box.example.com'));
		expect(code).toBe(2);
		expect(runner.calls).toEqual([]);
	});

	it('prints the plan and contacts nothing under --dry-run', async () => {
		const runner = box();
		const ctx = testContext({ runner });
		const code = await run(ctx, deploy('--on', 'box.example.com', '--dry-run'));
		expect(code).toBe(0);
		expect(runner.calls).toEqual([]);
		expect(ctx.io.stdout.join('\n')).toContain('bastion --json reload');
	});

	it('needs a tenant for a site the server does not have', async () => {
		const runner = box();
		const code = await run(testContext({ runner }), deploy('--on', 'box.example.com', '--yes'));
		expect(code).toBe(2);
		expect(remote(runner)).toEqual(['bastion --json site list']);
	});

	it('refuses text a remote shell would read', async () => {
		const runner = box();
		for (const args of [
			['--tenant', "a'; reboot #"],
			['--bundle', '/srv/$(reboot).tar.gz'],
			['--bundle', 'http://example.com/p.tar.gz'],
			['--checksum', 'nope']
		]) {
			const code = await run(
				testContext({ runner }),
				deploy('--on', 'box.example.com', '--yes', ...args)
			);
			expect(code, args.join(' ')).toBe(2);
		}
		expect(runner.calls).toEqual([]);
	});

	it('reports what bastion said when a step fails and runs nothing after it', async () => {
		const runner = box({ hosts: [HOST], failing: 'deploy' });
		const ctx = testContext({ runner });
		const code = await run(
			ctx,
			deploy('--on', 'box.example.com', '--bundle', '/srv/p.tar.gz', '--yes')
		);
		expect(code).toBe(1);
		expect(ctx.io.stderr.join('\n')).toContain('bundle_invalid');
		expect(remote(runner).at(-1)).toContain('deploy');
	});

	/** v1.0.5 ships only the hydrate payload, which bastion records and then cannot start */
	it('writes nothing when the release has no box bundle', async () => {
		const runner = box();
		const payloadOnly = fakeFetch(
			() => new Response(`${DIGEST}  drupflare-worker-1.0.5.tar.gz\n`, { status: 200 })
		);
		const ctx = testContext({ runner, fetch: payloadOnly });
		const code = await run(ctx, deploy(...NEW));

		expect(code).toBe(1);
		expect(ctx.io.stderr.join('\n')).toContain('has no box bundle');
		expect(remote(runner)).toEqual(['bastion --json site list']);
	});
});
