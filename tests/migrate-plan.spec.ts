import { emptySurvey, type SiteSurvey } from '@drupflare/buildsmith/migrate';
import { describe, expect, it } from 'vitest';
import { parseDirection, runPlanCommand } from '../src/commands/migrate';
import { EXIT, FindingError, UsageError } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import { run } from '../src/run';
import { testContext } from './helpers';

// the rules and the plan are tested in buildsmith; this file drives the command

function survey(over: Partial<SiteSurvey> = {}): SiteSurvey {
	return { ...emptySurvey('me@old.example', '/var/www/html'), ...over };
}

const drupal = (version: string) => ({ version, profile: null, uri: null, root: null });

describe('parseDirection', () => {
	it('accepts the spellings the CLI and the rules use', () => {
		expect(parseDirection('workers')).toBe('to-worker');
		expect(parseDirection('worker')).toBe('to-worker');
		expect(parseDirection('vps')).toBe('to-vps');
		expect(parseDirection('to-vps')).toBe('to-vps');
	});

	it('refuses anything else', () => {
		expect(() => parseDirection('cloud')).toThrow(UsageError);
	});
});

describe('plan command', () => {
	it('plans from a written survey', async () => {
		const ctx = testContext({
			files: memoryFiles({ '/s.json': JSON.stringify(survey({ nodes: 10 })) })
		});
		await runPlanCommand(ctx, { survey: '/s.json', to: 'workers' });
		expect(ctx.io.text()).toContain('me@old.example');
	});

	it('plans with no survey at all, reporting everything as unmeasured', async () => {
		const ctx = testContext();
		await runPlanCommand(ctx, { to: 'workers', json: true });
		expect(ctx.io.json<{ unknowns: string[] }>().unknowns).toHaveLength(9);
	});

	it("puts drangler's commands on the steps and findings of the plan", async () => {
		const measured = survey({ database: { driver: 'mysql', name: 'd', bytes: null } });
		const ctx = testContext({
			files: memoryFiles({ '/s.json': JSON.stringify(measured) })
		});
		expect(await run(ctx, ['migrate', 'plan', '--survey', '/s.json', '--json'])).toBe(EXIT.OK);
		const plan = ctx.io.json<{
			findings: { id: string; detail: string }[];
			steps: { id: string; command: string }[];
		}>();
		expect(plan.findings.find((f) => f.id === 'db-driver')?.detail).toContain(
			'see `drangler migrate convert --from <driver> --to sqlite`'
		);
		const commands = Object.fromEntries(plan.steps.map((s) => [s.id, s.command]));
		expect(commands['scan']).toMatch(/^drangler secrets scan /);
		expect(commands['convert']).toMatch(/^drangler migrate convert /);
		expect(commands['verify']).toMatch(/^drangler health /);
	});

	it('exits with a finding when a blocker is present', async () => {
		const ctx = testContext({
			files: memoryFiles({
				'/s.json': JSON.stringify(survey({ modules: ['mongodb', 'mongodb_storage'] }))
			})
		});
		await expect(runPlanCommand(ctx, { survey: '/s.json', to: 'workers' })).rejects.toThrow(
			FindingError
		);
	});

	it('refuses a survey path that does not exist', async () => {
		await expect(
			runPlanCommand(testContext(), { survey: '/none', to: 'workers' })
		).rejects.toThrow(UsageError);
	});
});

describe('plan --code', () => {
	it('reads modules, the lock and settings from a local tree', async () => {
		const ctx = testContext({
			files: memoryFiles({
				'/s.json': JSON.stringify(
					survey({ drupal: drupal('10.3.1'), modules: ['old_mod'] })
				),
				'/site/modules/contrib/old_mod/old_mod.info.yml':
					'name: Old\ncore_version_requirement: ^10\n',
				'/site/modules/contrib/old_mod/composer.json': JSON.stringify({
					name: 'drupal/old_mod',
					require: { 'ext-calendar': '*' }
				}),
				'/site/sites/default/settings.php':
					"<?php\n$settings['memcache']['servers'] = [];\n$settings['redis.connection']['host'] = 'r';\n"
			})
		});
		await runPlanCommand(ctx, { survey: '/s.json', to: 'workers', code: '/site', json: true });
		const ids = ctx.io.json<{ findings: { id: string }[] }>().findings.map((f) => f.id);
		expect(ids).toEqual(
			expect.arrayContaining([
				'module-core-compat',
				'extensions-declared',
				'settings-memcache',
				'settings-redis'
			])
		);
		expect(ctx.io.text()).not.toContain('redis://');
	});

	it('refuses a directory that does not exist', async () => {
		await expect(
			runPlanCommand(testContext(), { to: 'workers', code: '/none' })
		).rejects.toThrow(UsageError);
	});
});
