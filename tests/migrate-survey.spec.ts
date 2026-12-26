import {
	parseTarget,
	SSH_ATTEMPTS,
	surveyPlan,
	type Transcript
} from '@drupflare/buildsmith/migrate';
import { describe, expect, it } from 'vitest';
import { runSurveyCommand, selectTransport } from '../src/commands/migrate';
import { EXIT, TransportError, UsageError } from '../src/errors';
import { memoryFiles } from '../src/host/files';
import { sshTransport } from '../src/migrate/transport';
import { run } from '../src/run';
import { fail, ok, testContext } from './helpers';

// the survey plan, the parsers and runSurvey are tested in buildsmith

const PLAN = surveyPlan('/var/www/html');
const step = (id: string) => PLAN.find((s) => s.id === id)?.command as string;

const transcript = (): Transcript => ({
	[step('php-version')]: ok('PHP 8.2.15 (cli) (built: Jan 1 2026)\nCopyright (c) The PHP Group'),
	[step('php-modules')]: ok(
		'[PHP Modules]\ncurl\nzip\npdo_mysql\n\n[Zend Modules]\nZend OPcache'
	),
	[step('drush-version')]: ok('Drush Commandline Tool 12.5.1'),
	[step('drush-status')]: ok(
		JSON.stringify({
			'drupal-version': '10.3.1',
			'db-driver': 'mysql',
			'db-name': 'drupal',
			uri: 'https://old.example',
			'install-profile': 'standard'
		})
	),
	[step('modules')]: ok(JSON.stringify({ node: {}, views: {}, redis: {} })),
	[step('files-kb')]: ok('40960\t/var/www/html/sites/default/files'),
	[step('files-count')]: ok('    1200\n'),
	[step('db-bytes')]: ok('SUM(data_length + index_length)\n104857600'),
	[step('db-bytes-pg')]: fail(1, 'ERROR 1305 (42000): FUNCTION pg_database_size does not exist'),
	[step('db-alive')]: ok('1\n1'),
	[step('file-rows')]: ok('COUNT(*)\n1200'),
	[step('nodes')]: ok('COUNT(*)\n2000'),
	[step('image-styles')]: ok('COUNT(*)\n6'),
	[step('redis-keys')]: ok(
		[
			'drupal.redis.11.abc:data:cid1',
			'drupal.redis.11.abc:page:cid2',
			'unsubscribe_token_9f2c4a7b1d3e5f60'
		].join('\n')
	)
});

describe('selectTransport', () => {
	it('gives a dry run a transport that refuses everything', async () => {
		const transport = selectTransport(testContext(), { dryRun: true }, parseTarget('h', '/x'));
		await expect(transport.exec('php -v')).rejects.toThrow(/dry run/);
	});

	it('gives a replay run the transcript', async () => {
		const ctx = testContext({
			files: memoryFiles({ '/t.json': JSON.stringify({ 'php -v': ok('PHP 8.3.0') }) })
		});
		const transport = selectTransport(ctx, { replay: '/t.json' }, parseTarget('h', '/x'));
		expect((await transport.exec('php -v')).stdout).toBe('PHP 8.3.0');
	});

	it('refuses a missing or malformed transcript', () => {
		const ctx = testContext({ files: memoryFiles({ '/bad.json': '{' }) });
		expect(() => selectTransport(ctx, { replay: '/none' }, parseTarget('h', '/x'))).toThrow(
			UsageError
		);
		expect(() => selectTransport(ctx, { replay: '/bad.json' }, parseTarget('h', '/x'))).toThrow(
			/not a transcript/
		);
	});
});

describe('survey command', () => {
	it('prints the command plan and connects to nothing on a dry run', async () => {
		const ctx = testContext();
		await runSurveyCommand(ctx, {
			host: 'me@old.example',
			root: '/var/www/html',
			dryRun: true
		});
		const text = ctx.io.text();
		expect(text).toContain('nothing was executed');
		expect(text).toContain('$ php -v');
		expect(text).toContain('pg_database_size');
		expect(ctx.runner).toBeDefined();
	});

	it('writes the survey when asked, and reports where', async () => {
		const files = memoryFiles({ '/t.json': JSON.stringify(transcript()) });
		const ctx = testContext({ files });
		await runSurveyCommand(ctx, {
			host: 'me@old.example',
			root: '/var/www/html',
			replay: '/t.json',
			out: '/survey.json'
		});
		expect(JSON.parse(files.written.get('/survey.json') as string).drupal.version).toBe(
			'10.3.1'
		);
		expect(ctx.io.text()).toContain('written to /survey.json');
	});

	it('renders the errors it collected', async () => {
		const ctx = testContext({ files: memoryFiles({ '/t.json': '{}' }) });
		await runSurveyCommand(ctx, {
			host: 'me@old.example',
			root: '/var/www/html',
			replay: '/t.json'
		});
		expect(ctx.io.text()).toContain('errors');
	});

	it('exits 2 on a host buildsmith refuses', async () => {
		const ctx = testContext();
		const args = ['migrate', 'survey', '--host', 'a;b', '--root', '/x', '--dry-run', '--json'];
		expect(await run(ctx, args)).toBe(EXIT.USAGE);
		expect(ctx.io.json<{ error: { code: string; message: string } }>().error).toMatchObject({
			code: 'usage',
			message: 'not a hostname or address: a;b'
		});
	});
});

/**
 * ssh exits 255 both when it never connected and when a session dropped, and nothing distinguishes
 * them, so 255 is retried. It is safe to retry because the command set is read-only; any other
 * exit code means the command ran and its result is the answer, whatever the answer was.
 */
describe('the ssh retry', () => {
	const target = parseTarget('me@old.example', '/var/www/html');

	it('retries a transport failure up to the bound and then raises one error', async () => {
		let attempts = 0;
		const refusing = {
			run: async () => {
				attempts++;
				return { code: 255, stdout: '', stderr: 'Connection refused' };
			},
			spawn: async () => 0,
			runToFile: async () => ({ code: 0, stderr: '', bytes: 0 })
		};
		await expect(sshTransport(refusing, target).exec('php -v')).rejects.toThrow(TransportError);
		expect(attempts).toBe(SSH_ATTEMPTS);
	});

	it('stops the moment the step produced output, whatever the exit code was', async () => {
		let attempts = 0;
		const flaky = {
			run: async () => {
				attempts++;
				return attempts === 1
					? { code: 255, stdout: '', stderr: 'kex_exchange_identification' }
					: { code: 0, stdout: 'PHP 8.2.15', stderr: '' };
			},
			spawn: async () => 0,
			runToFile: async () => ({ code: 0, stderr: '', bytes: 0 })
		};
		const result = await sshTransport(flaky, target).exec('php -v');
		expect(result.stdout).toBe('PHP 8.2.15');
		expect(attempts).toBe(2);
	});

	it('retries a download on the same rule and hands back the byte count', async () => {
		let attempts = 0;
		const runner = {
			run: async () => ({ code: 0, stdout: '', stderr: '' }),
			spawn: async () => 0,
			runToFile: async (_f: string, args: readonly string[], out: string) => {
				attempts++;
				expect(args.at(-1)).toBe('tar -cf - -C /var/www/html/sites/default files');
				expect(out).toBe('/tmp/files.tar');
				return attempts === 1
					? { code: 255, stderr: 'Connection reset', bytes: 0 }
					: { code: 0, stderr: '', bytes: 4096 };
			}
		};
		const got = await sshTransport(runner, target).download(
			'tar -cf - -C /var/www/html/sites/default files',
			'/tmp/files.tar'
		);
		// the first attempt left no file, so there is no checksum to compare the retry with
		expect(got).toMatchObject({ code: 0, stderr: '', bytes: 4096 });
		expect(got.unknown).toEqual({ attempts: 2, firstSha256: null, agreed: null });
		expect(attempts).toBe(2);

		const dead = {
			...runner,
			runToFile: async () => ({ code: 255, stderr: 'no route', bytes: 0 })
		};
		await expect(sshTransport(dead, target).download('php -v', '/tmp/x')).rejects.toThrow(
			TransportError
		);
	});

	// a non-zero exit that is not 255 is the command's own answer and must not be retried
	it('does not retry a command that ran and failed', async () => {
		let attempts = 0;
		const runner = {
			run: async () => {
				attempts++;
				return { code: 127, stdout: '', stderr: 'drush: command not found' };
			},
			spawn: async () => 0,
			runToFile: async () => ({ code: 0, stderr: '', bytes: 0 })
		};
		const result = await sshTransport(runner, target).exec('drush status');
		expect(result.code).toBe(127);
		expect(attempts).toBe(1);
	});
});
