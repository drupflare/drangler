// the real ssh binary behind buildsmith's transport interface; node only

import {
	destination,
	SSH_ATTEMPTS,
	sshArgs,
	type CommandResult,
	type SshTarget,
	type Transport
} from '@drupflare/buildsmith/migrate';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { TransportError } from '../errors';
import type { CommandRunner } from '../host/exec';

async function checksum(path: string): Promise<string | null> {
	const hash = createHash('sha256');
	try {
		for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	} catch {
		return null;
	}
	return hash.digest('hex');
}

/**
 * A transport that runs the real `ssh` binary through the injected runner.
 *
 * Constructing one opens nothing; the first `exec()` is the first contact. That is what lets
 * `migrate survey --dry-run` build the whole command plan against a live target and print it without
 * a connection.
 *
 * ssh exits 255 for everything from a refused connection to a dropped session, but it also exits 255
 * after the remote command has started, and the command may have run to completion. So a retry is
 * not proof that nothing happened, and what it leaves behind is an `unknown` record: how many
 * attempts, the checksum of whatever the first one wrote, and whether the accepted capture matches
 * it. Any exit code other than 255 means the command ran and its result is the answer, whatever the
 * answer was. Attempts that all end in 255 are a `TransportError` that says the command may have run.
 */
export function sshTransport(runner: CommandRunner, target: SshTarget): Transport {
	const gaveUp = (last: { stderr: string }, first: string | null) =>
		new TransportError(
			`ssh could not connect to ${destination(target)} in ${SSH_ATTEMPTS} attempts: ${last.stderr.trim() || 'no detail'}; the outcome of the command is unknown and it may have run${first === null ? '' : ` (the first attempt left ${first})`}`
		);
	return {
		label: destination(target),
		async exec(command) {
			let last: CommandResult = { code: 255, stdout: '', stderr: '' };
			for (let attempt = 1; attempt <= SSH_ATTEMPTS; attempt++) {
				last = await runner.run('ssh', sshArgs(target, command), { timeoutMs: 120_000 });
				if (last.code !== 255) {
					return attempt === 1
						? last
						: {
								...last,
								unknown: { attempts: attempt, firstSha256: null, agreed: null }
							};
				}
			}
			throw gaveUp(last, null);
		},
		async download(command, out) {
			let last = { code: 255, stderr: '', bytes: 0 };
			let first: string | null = null;
			for (let attempt = 1; attempt <= SSH_ATTEMPTS; attempt++) {
				last = await runner.runToFile('ssh', sshArgs(target, command), out, {
					timeoutMs: 6 * 60 * 60_000
				});
				if (last.code !== 255) {
					if (attempt === 1) return last;
					const sha256 = await checksum(out);
					return {
						...last,
						...(sha256 === null ? {} : { sha256 }),
						unknown: {
							attempts: attempt,
							firstSha256: first,
							agreed: first === null || sha256 === null ? null : first === sha256
						}
					};
				}
				if (attempt === 1) first = await checksum(out);
			}
			throw gaveUp(last, first);
		}
	};
}
