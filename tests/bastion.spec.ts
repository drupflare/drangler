import { describe, expect, it } from 'vitest';
import {
	nodeRunner,
	scriptedRunner,
	type CommandResult,
	type ScriptedRunner
} from '../src/host/exec';
import { memoryFiles } from '../src/host/files';
import { run } from '../src/run';
import { testContext } from './helpers';

const HOST = 'www.example.org';
const UPLOAD = '/tmp/drangler-Ab12Cd34Ef.tar.gz';
const WORK = '/ws/worker/.drangler/bastion/www.example.org/20260814T000000000Z';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

/** a Worker project the way a framework build leaves it: a redirect to the generated config */
const PROJECT = {
	'/ws/app/wrangler.jsonc': '{}',
	'/ws/app/.wrangler/deploy/config.json': '{"configPath":"../../.output/server/wrangler.json"}',
	'/ws/app/.output/server/wrangler.json': JSON.stringify({
		main: 'index.mjs',
		assets: { directory: '../public', binding: 'ASSETS' },
		vars: { A: 'b' },
		alias: { x: 'y' },
		minify: true
	})
};

interface Server {
	hosts?: string[];
	version?: string;
	failing?: string;
	stopped?: boolean;
}

/** a server with bastion on it, and a local wrangler and tar */
function machines(
	options: Server = {}
): ScriptedRunner & { files: ReturnType<typeof memoryFiles> } {
	const script = scriptedRunner({});
	const files = memoryFiles({ ...PROJECT });
	return {
		files,
		calls: script.calls,
		spawn: script.spawn,
		runToFile: script.runToFile,
		async run(file, args, opts = {}) {
			script.calls.push({
				file,
				args: [...args],
				mode: 'run',
				...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
				...(opts.input === undefined ? {} : { input: opts.input })
			});
			if (file === 'bunx') {
				files.writeText(`${WORK}/out/index.js`, 'built');
				return ok('wrangler said things');
			}
			if (file === 'tar') {
				files.writeText(args[1]!, 'archive-bytes');
				return ok();
			}
			const command = args.at(-1) ?? '';
			if (options.failing !== undefined && command.includes(options.failing)) {
				return { code: 2, stdout: '', stderr: 'bundle_invalid' };
			}
			if (command === 'bastion --version') return ok(`${options.version ?? '1.1.0'}\n`);
			if (command.includes('mktemp')) return ok(UPLOAD);
			if (command.endsWith('site list')) {
				return ok(
					JSON.stringify({
						sites: (options.hosts ?? []).map((host) => ({ host }))
					})
				);
			}
			if (command.endsWith('reload --if-running')) {
				const applied = options.stopped ? [] : ['acme'];
				return ok(JSON.stringify({ changed: ['acme'], applied }));
			}
			return ok();
		}
	};
}

const ssh = (runner: ScriptedRunner) =>
	runner.calls.filter((c) => c.file === 'ssh').map((c) => c.args.at(-1)!);

const deploy = (...args: string[]) => ['bastion', 'deploy', HOST, ...args];

const NEW = ['--on', 'box.example.com', '--tenant', 'acme', '--project', '/ws/app', '--yes'];

const go = async (argv: string[], options: Server = {}, runner = machines(options)) => {
	const ctx = testContext({ runner, files: runner.files });
	const code = await run(ctx, argv);
	return { runner, ctx, code };
};

describe('bastion deploy', () => {
	it('builds the project, uploads one archive and adds the site from it', async () => {
		const { runner, ctx, code } = await go(deploy(...NEW));

		expect(code).toBe(0);
		expect(ssh(runner)).toEqual([
			'bastion --version',
			'bastion --json site list',
			expect.stringContaining('mktemp /tmp/drangler-XXXXXXXXXX'),
			`bastion --json site add '${HOST}' --tenant 'acme' --bundle '${UPLOAD}'`,
			`rm -f '${UPLOAD}'`,
			'bastion --json reload --if-running'
		]);
		const upload = runner.calls.find((c) => c.input !== undefined)!;
		expect(new TextDecoder().decode(upload.input as Uint8Array)).toBe('archive-bytes');
		expect(ctx.io.stdout.join('\n')).toContain(`drangler site claim ${HOST}`);
		// wrangler's own output stays off stdout
		expect(ctx.io.stdout.join('\n')).not.toContain('wrangler said things');
	});

	it('ships a config naming the built entry and the assets folder beside it', async () => {
		const { runner } = await go(deploy(...NEW));
		const shipped = JSON.parse(runner.files.readText(`${WORK}/out/wrangler.jsonc`));

		expect(shipped).toEqual({
			main: 'index.js',
			assets: { directory: 'public', binding: 'ASSETS' },
			vars: { A: 'b' }
		});
		const tar = runner.calls.find((c) => c.file === 'tar')!;
		expect(tar.args).toEqual([
			'-czf',
			`${WORK}/bundle.tar.gz`,
			'-C',
			`${WORK}/out`,
			'.',
			'-C',
			'/ws/app/.output',
			'public'
		]);
	});

	it('copies each database migration folder into the archive and names it', async () => {
		const runner = machines();
		runner.files.writeText(
			'/ws/app/.output/server/wrangler.json',
			JSON.stringify({
				main: 'index.mjs',
				d1_databases: [{ binding: 'DB', migrations_dir: 'sql' }, { binding: 'EMPTY' }]
			})
		);
		runner.files.writeText('/ws/app/.output/server/sql/0001_first.sql', 'CREATE TABLE a (id);');
		runner.files.writeText('/ws/app/.output/server/sql/README.md', 'no');
		const { code } = await go(deploy(...NEW), {}, runner);

		expect(code).toBe(0);
		const out = `${WORK}/out`;
		expect(runner.files.readText(`${out}/migrations-0/0001_first.sql`)).toContain('CREATE');
		expect(runner.files.exists(`${out}/migrations-0/README.md`)).toBe(false);
		expect(JSON.parse(runner.files.readText(`${out}/wrangler.jsonc`)).d1_databases).toEqual([
			{ binding: 'DB', migrations_dir: 'migrations-0' },
			{ binding: 'EMPTY' }
		]);
	});

	it('deploys a new version to a site the server already has', async () => {
		const { runner, code } = await go(
			deploy('--on', 'box.example.com', '--bundle', '/srv/app.tar.gz', '--yes'),
			{ hosts: [HOST] }
		);

		expect(code).toBe(0);
		expect(ssh(runner)).toEqual([
			'bastion --version',
			'bastion --json site list',
			`bastion --json deploy '${HOST}' '/srv/app.tar.gz'`,
			'bastion --json reload --if-running'
		]);
		expect(runner.calls.some((c) => c.file === 'bunx')).toBe(false);
	});

	it('says to start bastion when it is not running', async () => {
		const { ctx, code } = await go(deploy(...NEW), { stopped: true });
		expect(code).toBe(0);
		expect(ctx.io.stdout.join('\n')).toContain('bastion up');
	});

	it('refuses a bastion too old to read a project, before building', async () => {
		const { runner, ctx, code } = await go(deploy(...NEW), { version: '1.0.1' });

		expect(code).toBe(1);
		expect(ctx.io.stderr.join('\n')).toContain('1.1.0 or later');
		expect(ssh(runner)).toEqual(['bastion --version']);
		expect(runner.calls.some((c) => c.file === 'bunx')).toBe(false);
	});

	it.each(['1.1.0', '1.2.0', '2.0.0'])('accepts bastion %s', async (version) => {
		const { code } = await go(deploy(...NEW), { version });
		expect(code).toBe(0);
	});

	it('removes the upload when the server refuses it, and reloads nothing', async () => {
		const { runner, ctx, code } = await go(deploy(...NEW), { failing: 'site add' });

		expect(code).toBe(1);
		expect(ctx.io.stderr.join('\n')).toContain('bundle_invalid');
		expect(ssh(runner).at(-1)).toBe(`rm -f '${UPLOAD}'`);
	});

	it('gives a real child process the bytes it is handed on stdin', async () => {
		const input = new TextEncoder().encode("a 'quoted' $(value)");
		const result = await nodeRunner().run('cat', [], { input });
		expect(result).toMatchObject({ code: 0, stdout: "a 'quoted' $(value)" });
	});

	it('refuses to touch the server without --yes', async () => {
		const { runner, code } = await go(deploy('--on', 'box.example.com'));
		expect(code).toBe(2);
		expect(runner.calls).toEqual([]);
	});

	it('prints the plan and runs nothing under --dry-run', async () => {
		const { runner, ctx, code } = await go(deploy('--on', 'box.example.com', '--dry-run'));
		expect(code).toBe(0);
		expect(runner.calls).toEqual([]);
		expect(ctx.io.stdout.join('\n')).toContain('reload --if-running');
	});

	it('needs a tenant for a site the server does not have', async () => {
		const { runner, code } = await go(deploy('--on', 'box.example.com', '--yes'));
		expect(code).toBe(2);
		expect(ssh(runner)).toEqual(['bastion --version', 'bastion --json site list']);
	});

	it.each([
		['--tenant', "a'; reboot #"],
		['--bundle', '/srv/$(reboot).tar.gz'],
		['--bundle', 'http://example.com/p.tar.gz'],
		['--checksum', 'nope']
	])('refuses %s %s, which a remote shell would read or bastion would not', async (...args) => {
		const { runner, code } = await go(deploy('--on', 'box.example.com', '--yes', ...args));
		expect(code).toBe(2);
		expect(runner.calls).toEqual([]);
	});
});
