import { readDashboardLink } from '../config/file';
import type { GlobalOptions } from '../config/globals';
import type { Context } from '../context';
import { UsageError } from '../errors';
import type { DashboardFlags } from './session';

/**
 * Fills the dashboard and organization from the project link, below every explicit setting.
 *
 * The dashboard address is the flag, then `DRUPFLARE_DASHBOARD_URL`, then the link, then the
 * default. The organization is `--org`, then the link, then the one stored beside the key.
 */
export function applyLink<T extends DashboardFlags>(
	ctx: Pick<Context, 'env'>,
	globals: GlobalOptions,
	opts: T
): T {
	const found = readDashboardLink(globals.config);
	if (found === null) return opts;
	const { link } = found;
	const urlSet =
		(opts.dashboardUrl ?? '').trim() !== '' ||
		(ctx.env.DRUPFLARE_DASHBOARD_URL ?? '').trim() !== '';
	return {
		...opts,
		...(!urlSet && link.url !== undefined ? { dashboardUrl: link.url } : {}),
		...((opts.org ?? '').trim() === '' && link.organization !== undefined
			? { org: link.organization }
			: {})
	};
}

/** the site a command acts on: the one named, else the one this project is linked to */
export function siteRef(globals: GlobalOptions, ref: string | undefined): string {
	if (ref !== undefined && ref.trim() !== '') return ref.trim();
	const linked = readDashboardLink(globals.config)?.link.site;
	if (linked !== undefined) return linked;
	throw new UsageError(
		'name a site, or link this project to one with `drangler sites link <site>`'
	);
}
