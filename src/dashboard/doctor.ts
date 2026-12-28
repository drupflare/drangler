import { readDashboardLink, type ResolvedConfig } from '../config/file';
import type { Context } from '../context';
import { withAccess } from './access';
import { DashboardClient } from './client';
import {
	dashboardOrigin,
	describeSource,
	isExpired,
	resolveCredential,
	type ResolvedCredential
} from './credentials';
import { DashboardError, isForbidden } from './errors';

export interface DashboardCheck {
	origin: string;
	signedIn: boolean;
	/** where the key came from; never the key */
	keyFrom: string | null;
	organization: string | null;
	expiresAt: string | null;
	expired: boolean;
	/** null when nothing was asked, because there was no usable key */
	reachable: boolean | null;
	/** `accepted`, `rejected` (the dashboard answered 426) or null when it was not asked */
	contract: 'accepted' | 'rejected' | null;
	findings: string[];
}

/**
 * The dashboard half of `doctor`: signed in, key still good, organization, reachable, contract.
 *
 * Not being signed in is a state, not a finding, so a machine that never used the dashboard
 * reports the same exit code as before. A key that is expired, refused, or sent to a dashboard
 * that cannot be reached is a finding. The one request is `GET /api/v1/me`, which every key can
 * make.
 */
export async function checkDashboard(
	ctx: Context,
	config: ResolvedConfig | undefined,
	timeoutMs: number,
	sleep?: (ms: number) => Promise<void>
): Promise<DashboardCheck> {
	const link = config === undefined ? null : readDashboardLink(config)?.link;
	const origin = dashboardOrigin(ctx, link?.url);
	const base: DashboardCheck = {
		origin,
		signedIn: false,
		keyFrom: null,
		organization: null,
		expiresAt: null,
		expired: false,
		reachable: null,
		contract: null,
		findings: []
	};

	let credential: ResolvedCredential;
	try {
		credential = await resolveCredential(ctx, { dashboardUrl: link?.url });
	} catch (e) {
		if (e instanceof DashboardError && e.code === 'dashboard-no-credential') return base;
		if (e instanceof DashboardError && e.code === 'dashboard-expired') {
			return {
				...base,
				signedIn: true,
				expired: true,
				findings: [`the stored key expired; run \`drangler login\``]
			};
		}
		throw e;
	}

	const check: DashboardCheck = {
		...base,
		signedIn: true,
		keyFrom: describeSource(credential),
		organization: credential.organization ?? link?.organization ?? null,
		expiresAt: credential.expiresAt,
		expired: isExpired(credential, ctx.now())
	};
	const client = new DashboardClient({
		fetch: withAccess(ctx.fetch, ctx.env, credential.origin),
		origin: credential.origin,
		key: credential.key,
		keyFrom: describeSource(credential),
		timeoutMs,
		now: ctx.now,
		...(sleep === undefined ? {} : { sleep })
	});
	try {
		await client.get('/api/v1/me');
		return { ...check, reachable: true, contract: 'accepted' };
	} catch (e) {
		if (!(e instanceof DashboardError)) throw e;
		// the key was taken; reading the account is one permission it may not hold
		if (isForbidden(e)) return { ...check, reachable: true, contract: 'accepted' };
		if (e.code === 'dashboard-transport') {
			return {
				...check,
				reachable: false,
				findings: [`${origin} could not be reached`]
			};
		}
		if (e.code === 'dashboard-contract') {
			return {
				...check,
				reachable: true,
				contract: 'rejected',
				findings: [
					'this drangler is outside the contract range the dashboard accepts; update it'
				]
			};
		}
		if (e.code === 'dashboard-auth') {
			return {
				...check,
				reachable: true,
				contract: 'accepted',
				findings: ['the dashboard rejected the key; it may have expired or been revoked']
			};
		}
		return {
			...check,
			reachable: true,
			findings: [`the dashboard answered with an error: ${e.code}`]
		};
	}
}

export function renderDashboard(check: DashboardCheck): string[] {
	if (!check.signedIn) {
		return [`dashboard: not signed in to ${check.origin}; \`drangler login\` signs in`];
	}
	return [
		`dashboard: ${check.origin}${check.organization === null ? '' : ` as organization ${check.organization}`}, key from ${check.keyFrom}`,
		`  key expires: ${check.expiresAt ?? 'never'}${check.expired ? ' (expired)' : ''}`,
		`  reachable: ${check.reachable === null ? 'not asked' : check.reachable ? 'yes' : 'no'}; contract: ${check.contract ?? 'not asked'}`,
		...check.findings.map((f) => `  finding: ${f}`)
	];
}
