import type { Context } from '../context';
import { DranglerError, UsageError } from '../errors';
import { ownerCall, replyError, type OwnerTarget } from '../owner';

interface Remote {
	repo?: unknown;
	branch?: unknown;
}

/** a site connected to git takes its code from there and nowhere else */
export function refuseGitSource(remotes: readonly Remote[]): void {
	if (remotes.length === 0) return;
	const names = remotes.map((r) => `${String(r.repo)}@${String(r.branch)}`).join(', ');
	throw new DranglerError(
		'push-refused',
		`this site takes its code from git (${names}), so a folder cannot be pushed to it; ` +
			'commit there and the site pulls it'
	);
}

/**
 * A package is sent whole and the site removes what is not in it, so one that cannot take every
 * mountable file is not sent at all.
 */
export function refusePartial(
	name: string,
	refused: readonly { path: string; why: string }[]
): void {
	if (refused.length === 0) return;
	throw new UsageError(
		`${name} cannot be sent whole, so nothing was sent; the site would delete what was left out:\n` +
			refused.map((file) => `  ${file.path}: ${file.why}`).join('\n')
	);
}

/** what the site itself says it pulls from, on its owner route */
export async function siteRemotes(ctx: Context, owner: OwnerTarget): Promise<Remote[]> {
	const reply = await ownerCall(ctx, owner, '/git', { params: { action: 'list' } });
	// a worker with no git route has no remotes
	if (reply.status === 404) return [];
	if (reply.status >= 400) {
		throw new DranglerError('modify', replyError(reply, 'the site did not list its remotes'));
	}
	const remotes = reply.body['remotes'];
	return Array.isArray(remotes) ? (remotes as Remote[]) : [];
}
