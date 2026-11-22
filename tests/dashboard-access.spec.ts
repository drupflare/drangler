import { describe, expect, it } from 'vitest';
import { ACCESS_ID_ENV, ACCESS_SECRET_ENV, accessCtx, withAccess } from '../src/dashboard/access';

const ORIGIN = 'https://app.example.test';
const ID = 'id-1234.access';
const SECRET = 'secret-value-not-printed';

function recorder() {
	const calls: { url: string; headers: Headers }[] = [];
	const fetch = (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), headers: new Headers(init?.headers) });
		return new Response('{}');
	}) as typeof globalThis.fetch;
	return { calls, fetch };
}

describe('Access service-token headers', () => {
	it('adds both headers to a call to the dashboard origin', async () => {
		const { calls, fetch } = recorder();
		const wrapped = withAccess(
			fetch,
			{ [ACCESS_ID_ENV]: ID, [ACCESS_SECRET_ENV]: SECRET },
			ORIGIN
		);
		await wrapped(`${ORIGIN}/api/v1/me`, { headers: { authorization: 'Bearer dfk_x' } });
		expect(calls[0]!.headers.get('cf-access-client-id')).toBe(ID);
		expect(calls[0]!.headers.get('cf-access-client-secret')).toBe(SECRET);
		expect(calls[0]!.headers.get('authorization')).toBe('Bearer dfk_x');
	});

	it('sends nothing to another host', async () => {
		const { calls, fetch } = recorder();
		const wrapped = withAccess(
			fetch,
			{ [ACCESS_ID_ENV]: ID, [ACCESS_SECRET_ENV]: SECRET },
			ORIGIN
		);
		await wrapped('https://api.cloudflare.com/client/v4/user');
		expect(calls[0]!.headers.get('cf-access-client-id')).toBeNull();
		expect(calls[0]!.headers.get('cf-access-client-secret')).toBeNull();
	});

	it('sends nothing when only one of the pair is set', async () => {
		for (const env of [{ [ACCESS_ID_ENV]: ID }, { [ACCESS_SECRET_ENV]: SECRET }, {}]) {
			const { calls, fetch } = recorder();
			await withAccess(fetch, env, ORIGIN)(`${ORIGIN}/api/v1/me`);
			expect(calls[0]!.headers.get('cf-access-client-id')).toBeNull();
			expect(calls[0]!.headers.get('cf-access-client-secret')).toBeNull();
		}
	});

	it('wraps the fetch on a copy of the context and leaves the original alone', async () => {
		const { calls, fetch } = recorder();
		const ctx = { fetch, env: { [ACCESS_ID_ENV]: ID, [ACCESS_SECRET_ENV]: SECRET }, other: 1 };
		const next = accessCtx(ctx, ORIGIN);
		expect(next.other).toBe(1);
		expect(next.fetch).not.toBe(ctx.fetch);
		await ctx.fetch(`${ORIGIN}/x`);
		expect(calls[0]!.headers.get('cf-access-client-id')).toBeNull();
	});
});
