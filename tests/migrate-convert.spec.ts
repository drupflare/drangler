import { describe, expect, it } from 'vitest';
import { runConvertCommand } from '../src/commands/migrate';
import { FindingError, UsageError } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import { run } from '../src/run';
import { testContext } from './helpers';

// the converter itself is tested in buildsmith's tests/db

describe('convert command', () => {
	const dump = 'CREATE TABLE `t` (`a` int(11) NOT NULL);\nINSERT INTO `t` VALUES (1),(2);';

	it('writes the converted dump and reports the counts', async () => {
		const files = memoryFiles({ '/in.sql': dump });
		const ctx = testContext({ files });
		await runConvertCommand(ctx, {
			in: '/in.sql',
			out: '/out.sql',
			from: 'mysql',
			to: 'sqlite'
		});
		expect(files.written.get('/out.sql')).toContain('CREATE TABLE "t"');
		expect(ctx.io.text()).toMatch(/written to\s+\/out\.sql/);
	});

	it('never puts the converted SQL into the JSON report', async () => {
		const ctx = testContext({ files: memoryFiles({ '/in.sql': dump }) });
		await runConvertCommand(ctx, { in: '/in.sql', from: 'mysql', to: 'sqlite', json: true });
		expect(ctx.io.json<{ sql?: string; rows: number }>()).not.toHaveProperty('sql');
		expect(ctx.io.json<{ rows: number }>().rows).toBe(2);
	});

	it('accepts mariadb as a spelling of mysql', async () => {
		const ctx = testContext({ files: memoryFiles({ '/in.sql': dump }) });
		await runConvertCommand(ctx, { in: '/in.sql', from: 'mariadb', to: 'sqlite' });
		expect(ctx.io.text()).toContain('mysql');
	});

	it('reaches the pgsql converter from the command, under every spelling drush and people use', async () => {
		const pg = 'CREATE TABLE public.t (a integer NOT NULL);\nINSERT INTO public.t VALUES (1);';
		for (const from of ['pgsql', 'postgres', 'postgresql']) {
			const files = memoryFiles({ '/in.sql': pg });
			const ctx = testContext({ files });
			await runConvertCommand(ctx, { in: '/in.sql', out: '/out.sql', from, to: 'sqlite' });
			expect(files.written.get('/out.sql')).toContain('CREATE TABLE "t"');
		}
	});

	it('refuses an unknown dialect and a missing input', async () => {
		const ctx = testContext({ files: memoryFiles({ '/in.sql': dump }) });
		await expect(
			runConvertCommand(ctx, { in: '/in.sql', from: 'oracle', to: 'sqlite' })
		).rejects.toThrow(/unknown dialect/);
		await expect(
			runConvertCommand(ctx, { in: '/none.sql', from: 'mysql', to: 'sqlite' })
		).rejects.toThrow(UsageError);
	});

	it('keeps the convert code and next step on a statement buildsmith refuses', async () => {
		const ctx = testContext({
			files: memoryFiles({ '/in.sql': 'CREATE VIEW v AS SELECT 1;' })
		});
		const args = ['migrate', 'convert', '--from', 'mysql', '--to', 'sqlite', '--in', '/in.sql'];
		expect(await run(ctx, [...args, '--json'])).toBe(1);
		expect(ctx.io.json<{ error: { code: string; next: string } }>().error).toMatchObject({
			code: 'convert',
			next: 'drangler migrate convert --skip-unsupported'
		});
	});

	it('exits with a finding when statements were skipped', async () => {
		const ctx = testContext({
			files: memoryFiles({ '/in.sql': 'CREATE VIEW v AS SELECT 1;' })
		});
		await expect(
			runConvertCommand(ctx, {
				in: '/in.sql',
				from: 'mysql',
				to: 'sqlite',
				skipUnsupported: true
			})
		).rejects.toThrow(FindingError);
		expect(ctx.io.text()).toContain('skipped');
	});

	it('reports the lossy conversions in the text render', async () => {
		const ctx = testContext({
			// a plain TEXT column is no longer lossy on its own; being INDEXED is what costs something
			files: memoryFiles({ '/in.sql': 'CREATE TABLE "t" ("a" TEXT PRIMARY KEY);' })
		});
		await runConvertCommand(ctx, { in: '/in.sql', from: 'sqlite', to: 'mysql' });
		expect(ctx.io.text()).toContain('lossy');
		expect(ctx.io.text()).toContain('191');
	});
});
