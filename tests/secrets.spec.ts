import { describe, expect, it } from 'vitest';
import { runSecretsScan } from '../src/commands/secrets';
import { FindingError, UsageError } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import { testContext } from './helpers';

// the patterns and the walk are tested in buildsmith

const SETTINGS = [
	'<?php',
	"$databases['default']['default'] = [",
	"  'password' => 'hunter2',",
	'];',
	"$settings['hash_salt'] = 'AbCdEf0123456789';"
].join('\n');

const DUMP = "INSERT INTO users_field_data VALUES (1,'$2y$12$" + 'a'.repeat(53) + "');";

describe('secrets scan command', () => {
	it('reports a clean tree and exits normally', async () => {
		const ctx = testContext({ files: memoryFiles({ '/a/index.php': '<?php echo 1;' }) });
		await expect(runSecretsScan(ctx, ['/a'], {})).resolves.toBeUndefined();
		expect(ctx.io.text()).toContain('hits');
	});

	it('exits with a finding and prints the risk, never the value', async () => {
		const ctx = testContext({ files: memoryFiles({ '/settings.php': SETTINGS }) });
		await expect(runSecretsScan(ctx, ['/settings.php'], {})).rejects.toThrow(FindingError);
		expect(ctx.io.text()).toContain('database password');
		expect(ctx.io.text()).not.toContain('hunter2');
	});

	it('lists what it skipped', async () => {
		const ctx = testContext({ files: memoryFiles({}) });
		await runSecretsScan(ctx, ['/nope'], {});
		expect(ctx.io.text()).toContain('does not exist');
	});

	it('emits JSON on request', async () => {
		const ctx = testContext({ files: memoryFiles({ '/dump.sql': DUMP }) });
		await expect(runSecretsScan(ctx, ['/dump.sql'], { json: true })).rejects.toThrow(
			FindingError
		);
		expect(ctx.io.json<{ hits: { kind: string }[] }>().hits[0]?.kind).toBe('password hash');
	});

	it('refuses with no paths at all', async () => {
		await expect(runSecretsScan(testContext(), [], {})).rejects.toThrow(UsageError);
	});
});
