import { describe, expect, it } from 'vitest';
import { runCutoverCommand, runDeltaCommand } from '../src/commands/migrate';
import { memoryFiles } from '../src/host/files';
import { testContext, testGlobals } from './helpers';

// the table set and the ordered steps are tested in buildsmith

describe('the commands', () => {
	const ctxFor = () => testContext({ files: memoryFiles({}) });

	it('prints the set, what was left behind, and the re-seed', () => {
		const ctx = ctxFor();
		runDeltaCommand(ctx, { globals: testGlobals({}, ctx) });
		const said = ctx.io.text();
		expect(said).toContain('left behind on purpose');
		expect(said).toContain('sessions:');
		expect(said).toContain('UPDATE sequences');
	});

	it("puts drangler's commands on the install and replay steps", () => {
		const ctx = ctxFor();
		runDeltaCommand(ctx, { globals: testGlobals({ json: true }, ctx) });
		const { steps } = ctx.io.json<{ steps: { id: string; command: string }[] }>();
		const commands = Object.fromEntries(steps.map((s) => [s.id, s.command]));
		expect(commands['install']).toContain('drangler migrate install');
		expect(commands['replay']).toBe('drangler site upgrade --no-deploy');
	});

	// a checklist that reports its own items done is a checklist nobody reads
	it('the cutover checklist ticks nothing and reaches no verdict', () => {
		const ctx = ctxFor();
		runCutoverCommand(ctx, { checklist: true, globals: testGlobals({}, ctx) });
		const said = ctx.io.text();
		expect(said).toContain('[ ]');
		expect(said).not.toContain('[x]');
		expect(said).toContain('what no mechanism catches');
		expect(said).toContain('a checklist that ticks itself');
	});

	it('names the three things nothing catches, under --json too', () => {
		const ctx = ctxFor();
		runCutoverCommand(ctx, { globals: testGlobals({ json: true }, ctx) });
		const report = ctx.io.json<{ unsafe: { id: string }[]; verdict: null }>();
		expect(report.unsafe.map((u) => u.id)).toEqual([
			'writes-after-the-last-read',
			'a-visitor-mid-form',
			'cron-part-way'
		]);
		expect(report.verdict).toBeNull();
	});
});
