import { describe, expect, it } from 'vitest';
import { scriptedRunner } from '../src/host/exec';
import { memoryFiles } from '../src/host/files';
import { run } from '../src/run';
import { fakeFetch, testContext } from './helpers';

const SITE = ['--site', 'https://my-site.example', '--token', 't'.repeat(32)];
const LOCAL = ['--site', 'http://localhost:8787', '--token', 't'.repeat(32)];

/** every command that changes something live, and that had no gate of its own */
const GATED = [
	['deploy'],
	['update', 'my-worker'],
	['build', '--project', '.'],
	['site', 'claim', ...SITE],
	['site', 'updb', '--step', ...SITE],
	['site', 'invalidate', ...SITE],
	['site', 'upgrade', ...SITE],
	['reconcile', '--run', ...SITE],
	['sweep', '--run', ...SITE],
	['recover-token', ...SITE],
	['setup', 'cloudflare', '--disconnect', ...SITE],
	['setup', 'mail', '--apply', ...SITE],
	['setup', 'identity', '--clear', ...SITE],
	['domain', 'add', 'www.example.org', ...SITE],
	['domain', 'remove', 'www.example.org', ...SITE],
	['modify', 'upload', ...SITE],
	['push', ...SITE],
	['sites', 'push', ...SITE],
	// a dashboard site is live however local --site looks
	['push', '--to', 'news', ...LOCAL],
	['modify', 'release', '--tag', 'v1', ...SITE],
	['modify', 'require', 'drupal/key', ...SITE],
	['modify', 'enable', 'key', ...SITE],
	['ops', 'retry', 'op_1'],
	['cf', 'deploy', 'w'],
	['cf', 'delete', 'w'],
	['cf', 'fork', 'a', 'b'],
	['cf', 'secret', 'w', 'put', 'NAME'],
	['cf', 'secret', 'w', 'delete', 'NAME'],
	['cf', 'assets', 'w'],
	['cf', 'rollback', 'w', 'v1']
];

/** these had no `--dry-run` handling at all, so the flag changed the live thing anyway */
const DRY = GATED.filter(([a]) => a === 'deploy' || a === 'cf');

function harness(answer: string | null = null) {
	const runner = scriptedRunner({});
	const fetch = fakeFetch(() => new Response('{}', { status: 200 }));
	const asked: string[] = [];
	const ctx = testContext({
		runner,
		fetch,
		files: memoryFiles({}),
		ask: async (question) => {
			asked.push(question);
			return answer;
		}
	});
	const touched = () => runner.calls.length + fetch.urls.length;
	return { ctx, asked, touched };
}

describe('a change to something live', () => {
	it.each(GATED)('%s %s is refused in a script without --yes', async (...argv) => {
		const { ctx, touched } = harness(null);
		const code = await run(ctx, argv.filter(Boolean) as string[]);
		expect(code).toBe(2);
		expect(ctx.io.stderr.join('\n')).toContain('pass --yes');
		expect(touched()).toBe(0);
	});

	it.each(GATED)('%s %s does nothing when the answer is no', async (...argv) => {
		const { ctx, asked, touched } = harness('n');
		const code = await run(ctx, argv.filter(Boolean) as string[]);
		expect(code).toBe(2);
		expect(asked).toHaveLength(1);
		expect(ctx.io.stderr.join('\n')).toContain('nothing was changed');
		expect(touched()).toBe(0);
	});

	it.each(DRY)('%s %s changes nothing under --dry-run, even with --yes', async (...argv) => {
		const { ctx, asked, touched } = harness();
		const code = await run(ctx, [
			...(argv.filter(Boolean) as string[]),
			'--dry-run',
			'--yes',
			'--json'
		]);
		expect(code).toBe(0);
		expect(asked).toEqual([]);
		expect(touched()).toBe(0);
		expect(ctx.io.json<{ dryRun: boolean }>().dryRun).toBe(true);
	});

	it('goes ahead on a yes answer', async () => {
		const { ctx, asked, touched } = harness('y');
		await run(ctx, ['site', 'invalidate', ...SITE]);
		expect(asked[0]).toContain('purge the site cache');
		expect(touched()).toBeGreaterThan(0);
	});

	it('asks nothing for a dev site on this machine', async () => {
		const { ctx, asked, touched } = harness();
		await run(ctx, ['site', 'invalidate', ...LOCAL]);
		expect(asked).toEqual([]);
		expect(touched()).toBeGreaterThan(0);
	});

	it('asks nothing to push to a dev site, under either name', async () => {
		for (const argv of [['push'], ['modify', 'upload']]) {
			const { ctx, asked } = harness();
			await run(ctx, [...argv, ...LOCAL]);
			expect(asked, argv.join(' ')).toEqual([]);
			expect(ctx.io.stderr.join('\n'), argv.join(' ')).not.toContain('pass --yes');
		}
	});

	it('asks nothing to only read', async () => {
		for (const argv of [['reconcile'], ['sweep'], ['site', 'updb'], ['setup', 'mail']]) {
			const { ctx, asked } = harness();
			await run(ctx, [...argv, ...SITE]);
			expect(asked, argv.join(' ')).toEqual([]);
		}
	});

	it.each([['activate', 'abc'], ['rollback'], ['drop', 'abc']])(
		'modify %s changes nothing under --dry-run',
		async (...argv) => {
			const { ctx, touched } = harness();
			const files = memoryFiles({
				'/ws/worker/mod/mod.info.yml':
					'name: Mod\ntype: module\ncore_version_requirement: ^11\n'
			});
			const code = await run({ ...ctx, files }, [
				'modify',
				...(argv.filter(Boolean) as string[]),
				'--dir',
				'mod',
				...SITE,
				'--dry-run',
				'--yes'
			]);
			expect(code).toBe(0);
			expect(touched()).toBe(0);
			expect(ctx.io.stdout.join('\n')).toContain('dry run');
		}
	);
});
