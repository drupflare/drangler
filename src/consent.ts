import type { GlobalOptions } from './config/globals';
import type { Context } from './context';
import { UsageError } from './errors';
import { emit } from './format';
import { siteOriginOf } from './owner';

/** a `wrangler dev` site on this machine, which nobody visits */
export function isLocalSite(globals: GlobalOptions, target?: string): boolean {
	try {
		const { hostname } = new URL(siteOriginOf(globals, target));
		return /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/.test(hostname);
	} catch {
		// no usable site; the command reports that itself
		return false;
	}
}

/**
 * The gate in front of a change to something live.
 *
 * `--yes` passes it. A terminal is asked. A script is refused, so nothing live changes because a
 * flag was forgotten. A dry run passes, so only call this for a command that honours `--dry-run`.
 */
export async function confirmChange(
	ctx: Context,
	globals: GlobalOptions,
	what: string,
	local = false
): Promise<void> {
	if (globals.dryRun || globals.yes || local) return;
	const answer = await ctx.ask(`This will ${what}. Continue? [y/n]`, ['y', 'n']);
	if (answer === 'y') return;
	throw new UsageError(
		answer === null
			? `this would ${what}; pass --yes to go ahead, or --dry-run to change nothing`
			: 'not confirmed, so nothing was changed'
	);
}

/**
 * {@link confirmChange} for a command with no dry run of its own.
 *
 * False means `--dry-run` was passed and has been reported, so the caller must do nothing.
 */
export async function approveChange(
	ctx: Context,
	globals: GlobalOptions,
	what: string
): Promise<boolean> {
	if (globals.dryRun) {
		emit(ctx.io, globals.json, { dryRun: true, would: what }, () => [
			`dry run: would ${what}; nothing was changed`
		]);
		return false;
	}
	await confirmChange(ctx, globals, what);
	return true;
}
