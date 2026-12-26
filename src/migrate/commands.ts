// buildsmith describes each step; these are the drangler commands that do them

import type { DeltaPlan, MigrationPlan } from '@drupflare/buildsmith/migrate';

const PLAN_COMMANDS: Record<string, string> = {
	scan: 'drangler secrets scan /tmp/site.sql sites/default/settings.php',
	convert:
		'drangler migrate convert --from mysql --to sqlite --in /tmp/site.sql --out site.sqlite.sql',
	verify: 'drangler health <worker-url> --skip-edge',
	export: 'drangler migrate export --url <worker-url> --out worker.sql',
	'convert-mysql':
		'drangler migrate convert --from sqlite --to mysql --in worker.sql --out vps.sql'
};

const FINDING_COMMANDS: Record<string, string> = {
	'db-driver': 'drangler migrate convert --from <driver> --to sqlite',
	'drupal-version': 'drangler site updb',
	'source-health': 'drangler doctor --source',
	'export-token': 'drangler recover-token',
	'export-files': 'drangler migrate files --from-dump',
	substitutions: 'drangler migrate eligibility --to vps --json',
	'dialect-out': 'drangler migrate convert --from sqlite --to mysql'
};

const DELTA_COMMANDS: Record<string, string> = {
	install:
		'drangler migrate convert --from mysql --to sqlite && drangler migrate install --db ... --repack && drangler deploy',
	replay: 'drangler site upgrade --no-deploy'
};

/** the plan with drangler's command on every step and finding it can act on */
export function planInCli(plan: MigrationPlan, uri: string | null = null): MigrationPlan {
	const commands: Record<string, string> = {
		...PLAN_COMMANDS,
		'verify-restored': `drangler health ${uri ?? '<site-url>'} --kind vps`
	};
	return {
		...plan,
		findings: plan.findings.map((finding) => {
			const command = FINDING_COMMANDS[finding.id];
			// a source database that needs no conversion has no command
			return command === undefined || finding.title === 'SQLite source database'
				? finding
				: { ...finding, detail: `${finding.detail}; see \`${command}\`` };
		}),
		steps: plan.steps.map((step) => ({ ...step, command: commands[step.id] ?? step.command }))
	};
}

export function deltaInCli(plan: DeltaPlan): DeltaPlan {
	return {
		...plan,
		steps: plan.steps.map((step) => ({
			...step,
			command: DELTA_COMMANDS[step.id] ?? step.command
		}))
	};
}
