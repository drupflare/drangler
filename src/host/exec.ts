import { execFile, spawn as spawnProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** What a subprocess produced. A non-zero `code` is data, not an exception. */
export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	/** written to the child's stdin, for a value that must not appear in an argument list; `run` only */
	input?: string | Uint8Array;
	/** SIGTERM the child when this aborts, then SIGKILL it after a grace period; `spawn` only */
	signal?: AbortSignal;
}

const KILL_GRACE_MS = 3_000;

/**
 * The one seam every subprocess in drangler goes through.
 *
 * `git`, `ssh` and `wrangler` are all reached this way, so a spec injects one fake and covers all
 * three without a process, a network or a login.
 */
export interface CommandRunner {
	run(file: string, args: readonly string[], opts?: RunOptions): Promise<CommandResult>;
	/**
	 * Hands the terminal over to a subprocess and waits for its exit code.
	 *
	 * The split from `run` is about what the OUTPUT is for. `run` captures because the caller parses
	 * it -- `git status --porcelain`, wrangler's gzip line. `spawn` inherits because the caller wants
	 * the user to watch it: `wrangler dev` never exits on its own and `bun run hydrate` downloads
	 * 15 MB, so both would sit silent behind a buffer and a timeout.
	 */
	spawn(file: string, args: readonly string[], opts?: RunOptions): Promise<number>;
	/**
	 * Runs a command with its stdout written straight to `out`, as bytes.
	 *
	 * For a database dump or a tar stream: neither fits a string buffer, and a tar is not text, so
	 * decoding it the way `run` does would corrupt it.
	 */
	runToFile(
		file: string,
		args: readonly string[],
		out: string,
		opts?: RunOptions
	): Promise<{ code: number; stderr: string; bytes: number }>;
}

/** Real subprocesses. `execFile`, never a shell, so no argument is ever word-split. */
export function nodeRunner(): CommandRunner {
	return {
		spawn(file, args, opts = {}) {
			return new Promise((resolve) => {
				const child = spawnProcess(file, [...args], {
					cwd: opts.cwd,
					env: opts.env ?? process.env,
					stdio: 'inherit'
				});
				let killer: NodeJS.Timeout | undefined;
				const stop = () => {
					child.kill('SIGTERM');
					killer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
				};
				const finish = (code: number) => {
					clearTimeout(killer);
					opts.signal?.removeEventListener('abort', stop);
					resolve(code);
				};
				if (opts.signal?.aborted) stop();
				else opts.signal?.addEventListener('abort', stop, { once: true });
				// a signalled child reports code null; 128+SIGTERM is what a shell would report
				child.on('close', (code, signal) => finish(code ?? (signal === null ? 1 : 143)));
				child.on('error', () => finish(127));
			});
		},
		runToFile(file, args, out, opts = {}) {
			mkdirSync(dirname(out), { recursive: true });
			const fd = openSync(out, 'w');
			return new Promise((resolve) => {
				const child = spawnProcess(file, [...args], {
					cwd: opts.cwd,
					env: opts.env ?? process.env,
					stdio: ['ignore', fd, 'pipe']
				});
				let stderr = '';
				child.stderr?.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf8');
				});
				const done = (code: number) => {
					closeSync(fd);
					resolve({ code, stderr, bytes: statSync(out).size });
				};
				child.on('close', (code, signal) => done(code ?? (signal === null ? 1 : 143)));
				child.on('error', () => done(127));
			});
		},
		run(file, args, opts = {}) {
			return new Promise((resolve) => {
				const child = execFile(
					file,
					[...args],
					{
						cwd: opts.cwd,
						env: opts.env ?? process.env,
						timeout: opts.timeoutMs ?? 60_000,
						maxBuffer: 64 * 1024 * 1024,
						encoding: 'utf8'
					},
					(error, stdout, stderr) => {
						const code =
							error && typeof (error as { code?: unknown }).code === 'number'
								? (error as unknown as { code: number }).code
								: error
									? 127
									: 0;
						resolve({ code, stdout: String(stdout), stderr: String(stderr) });
					}
				);
				if (opts.input !== undefined) {
					// a child that exits early closes the pipe, and its exit code is the answer
					child.stdin?.on('error', () => {});
					child.stdin?.end(opts.input);
				}
			});
		}
	};
}

/** One recorded invocation, for a spec asserting on argv rather than on output. */
export interface RecordedCall {
	file: string;
	args: string[];
	/** which seam it came through, so a spec can assert step ORDER across both */
	mode: 'run' | 'spawn';
	cwd?: string;
	input?: string | Uint8Array;
}

export interface ScriptedRunner extends CommandRunner {
	readonly calls: RecordedCall[];
}

/**
 * A runner backed by a lookup table, keyed by the full command line.
 *
 * An unmatched command resolves to exit 127 rather than throwing: a missing binary is what the
 * caller has to handle anyway, and a spec that wants the throw asserts on the code.
 */
export function scriptedRunner(
	script: Record<string, CommandResult | ((args: readonly string[]) => CommandResult)>
): ScriptedRunner {
	const calls: RecordedCall[] = [];
	const lookup = (
		mode: 'run' | 'spawn',
		file: string,
		args: readonly string[],
		cwd?: string,
		input?: string | Uint8Array
	): CommandResult => {
		calls.push({
			file,
			args: [...args],
			mode,
			...(cwd === undefined ? {} : { cwd }),
			...(input === undefined ? {} : { input })
		});
		const key = [file, ...args].join(' ');
		const hit = script[key];
		if (hit === undefined) {
			return { code: 127, stdout: '', stderr: `scripted runner has no entry for: ${key}` };
		}
		return typeof hit === 'function' ? hit(args) : hit;
	};
	return {
		calls,
		async run(file, args, opts = {}) {
			return lookup('run', file, args, opts.cwd, opts.input);
		},
		async spawn(file, args, opts = {}) {
			return lookup('spawn', file, args, opts.cwd).code;
		},
		async runToFile(file, args, _out, opts = {}) {
			const result = lookup('run', file, args, opts.cwd);
			return { code: result.code, stderr: result.stderr, bytes: result.stdout.length };
		}
	};
}
