import { describe, expect, it } from 'vitest';
import { runFilesCommand } from '../src/commands/migrate';
import { FindingError, UsageError } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import { testContext, testGlobals } from './helpers';

/** a chunk row as the worker's export writes it: hex, because uploads carry NUL on nearly every row */
const hex = (bytes: readonly number[]) =>
	`x'${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}'`;

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function dump(rows: string[]): string {
	return [
		'CREATE TABLE cfw_file_chunk (uri TEXT, seq INTEGER, data BLOB);',
		...rows.map((values) => `INSERT INTO cfw_file_chunk (uri, seq, data) VALUES (${values});`)
	].join('\n');
}

describe('migrate files --from-dump', () => {
	const SQL = '/work/worker.sql';

	it('writes the tree and reports what it wrote', () => {
		const files = memoryFiles({
			[SQL]: dump([
				`'public://images/logo.png', 0, ${hex(PNG_HEAD)}`,
				`'private://invoices/1.pdf', 0, ${hex([0x25, 0x50, 0x44, 0x46])}`
			])
		});
		const ctx = testContext({ files, cwd: '/work' });
		runFilesCommand(ctx, {
			fromDump: SQL,
			out: '/work/files',
			globals: testGlobals({ json: true }, ctx)
		});
		const report = ctx.io.json<{ written: string[]; totalBytes: number }>();
		expect(report.written).toEqual([
			'/work/files/private/invoices/1.pdf',
			'/work/files/public/images/logo.png'
		]);
		expect([...files.readBytes('/work/files/public/images/logo.png')]).toEqual(PNG_HEAD);
		expect(report.totalBytes).toBe(12);
	});

	it('writes nothing without --out, and nothing under --dry-run', () => {
		const files = memoryFiles({ [SQL]: dump([`'public://a.bin', 0, ${hex([1])}`]) });
		const ctx = testContext({ files, cwd: '/work' });
		runFilesCommand(ctx, { fromDump: SQL, globals: testGlobals({ json: true }, ctx) });
		expect(ctx.io.json<{ written: string[] }>().written).toEqual([]);

		const dry = testContext({ files, cwd: '/work' });
		runFilesCommand(dry, {
			fromDump: SQL,
			out: '/work/files',
			globals: testGlobals({ json: true, dryRun: true }, dry)
		});
		expect(files.exists('/work/files/public/a.bin')).toBe(false);
	});

	it('exits 3 on a truncated dump rather than writing a partial tree', () => {
		const files = memoryFiles({
			[SQL]: dump([`'public://a.bin', 1, ${hex([2])}`])
		});
		const ctx = testContext({ files, cwd: '/work' });
		expect(() =>
			runFilesCommand(ctx, {
				fromDump: SQL,
				out: '/work/files',
				globals: testGlobals({}, ctx)
			})
		).toThrow(FindingError);
		expect(ctx.io.text()).toContain('truncated');
	});

	it('refuses a dump that is not there', () => {
		const ctx = testContext({ files: memoryFiles({}), cwd: '/work' });
		expect(() =>
			runFilesCommand(ctx, { fromDump: SQL, globals: testGlobals({}, ctx) })
		).toThrow(UsageError);
	});
});
