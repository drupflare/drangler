import type { FetchLike } from '../health/probe';

export const ACCESS_ID_ENV = 'CF_ACCESS_CLIENT_ID';
export const ACCESS_SECRET_ENV = 'CF_ACCESS_CLIENT_SECRET';

/**
 * Adds the Access service-token headers to calls that go to the dashboard's own origin and to no
 * other host. Both variables must be set; one alone sends nothing, so a half-set pair never leaks
 * an id by itself.
 */
export function accessCtx<T extends { fetch: FetchLike; env: NodeJS.ProcessEnv }>(
	ctx: T,
	origin: string
): T {
	return { ...ctx, fetch: withAccess(ctx.fetch, ctx.env, origin) };
}

export function withAccess(fetch: FetchLike, env: NodeJS.ProcessEnv, origin: string): FetchLike {
	const id = env[ACCESS_ID_ENV];
	const secret = env[ACCESS_SECRET_ENV];
	if (!id || !secret) return fetch;
	return ((input: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]) => {
		const url = input instanceof Request ? input.url : String(input);
		if (new URL(url).origin !== origin) return fetch(input, init);
		const headers = new Headers(init?.headers);
		headers.set('cf-access-client-id', id);
		headers.set('cf-access-client-secret', secret);
		return fetch(input, { ...init, headers });
	}) as FetchLike;
}
