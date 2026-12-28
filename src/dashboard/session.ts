import type { Context } from '../context';
import { UsageError } from '../errors';
import { withAccess } from './access';
import { DashboardClient } from './client';
import {
	describeSource,
	resolveCredential,
	type CredentialFlags,
	type ResolvedCredential
} from './credentials';
import { isForbidden } from './errors';
import { arr, rec, str } from './shape';

export interface DashboardFlags extends CredentialFlags {
	org?: string | undefined;
}

export interface Session {
	client: DashboardClient;
	credential: ResolvedCredential;
	origin: string;
	org: string;
}

export function makeClient(
	ctx: Context,
	credential: ResolvedCredential,
	timeoutMs: number,
	sleep?: (ms: number) => Promise<void>
): DashboardClient {
	return new DashboardClient({
		fetch: withAccess(ctx.fetch, ctx.env, credential.origin),
		origin: credential.origin,
		key: credential.key,
		keyFrom: describeSource(credential),
		timeoutMs,
		now: ctx.now,
		...(sleep === undefined ? {} : { sleep })
	});
}

export interface OrgChoice {
	id: string;
	name: string;
	role: string;
}

export async function listOrganizations(client: DashboardClient): Promise<OrgChoice[]> {
	const body = rec(await client.get('/api/v1/me/organizations'), 'organizations');
	return arr(body['items'], 'organizations.items').map((item, i) => {
		const org = rec(item, `organizations.items[${i}]`);
		return {
			id: str(org['id'], 'organization.id'),
			name: str(org['name'], 'organization.name'),
			role: str(org['role'], 'organization.role')
		};
	});
}

/**
 * The organization to act on: `--org`, then the one stored beside the key, then the only one the key
 * reaches. A key is bound to one organization, so the last step settles it for any key made by
 * `login`; a key pasted in from elsewhere may reach several, and the command says which.
 */
export async function resolveOrg(
	client: DashboardClient,
	credential: ResolvedCredential,
	flag: string | undefined
): Promise<string> {
	if (flag !== undefined && flag.trim() !== '') return flag.trim();
	if (credential.organization !== null) return credential.organization;
	const orgs = await listOrganizations(client).catch((e: unknown) => {
		if (!isForbidden(e)) throw e;
		throw new UsageError('this key cannot list its organizations; pass --org <id>');
	});
	if (orgs.length === 1 && orgs[0] !== undefined) return orgs[0].id;
	throw new UsageError(
		orgs.length === 0
			? 'this key reaches no organization'
			: `this key reaches ${orgs.length} organizations; pass --org with one of: ${orgs.map((o) => o.id).join(', ')}`
	);
}

export async function openSession(
	ctx: Context,
	flags: DashboardFlags,
	timeoutMs: number,
	sleep?: (ms: number) => Promise<void>
): Promise<Session> {
	const credential = await resolveCredential(ctx, flags);
	const client = makeClient(ctx, credential, timeoutMs, sleep);
	const org = await resolveOrg(client, credential, flags.org);
	return { client, credential, origin: credential.origin, org };
}
