import { randomBytes } from 'node:crypto';
import type { FetchLike } from '../health/probe';
import { pause } from '../owner';
import { VERSION } from '../version';
import { apiError, DashboardError } from './errors';
import { knownRefusal, pageFor } from './handoff';

/** the contract the API negotiates under, as the dashboard names it */
export const CONTRACT = 'common=1.0';

const RATE_RETRIES = 3;
const NETWORK_RETRIES = 2;
const NETWORK_BACKOFF_MS = 250;
const RETRY_AFTER_CAP_MS = 60_000;

export interface DashboardClientOptions {
	fetch: FetchLike;
	/** the dashboard origin, with no path */
	origin: string;
	key: string;
	/** where the key came from, for the sentence a 401 produces */
	keyFrom: string;
	timeoutMs: number;
	now: () => Date;
	sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	/** a raw body sent as is, with `contentType`; used by the bundle upload, which is not JSON */
	bytes?: Uint8Array;
	contentType?: string;
	/** required on any call that creates an operation; one per logical action */
	idempotencyKey?: string;
	/** the page to name when the dashboard says a key cannot do this */
	browserUrl?: string;
}

/** 8 to 128 characters of letters, digits, `_` and `-`, which is what the dashboard accepts */
export function newIdempotencyKey(): string {
	return `drangler-${randomBytes(16).toString('base64url')}`;
}

/** where a person does an action a key cannot; the table lives in `handoff.ts` */
export const browserUrlFor = pageFor;

/** seconds or an HTTP date, as milliseconds; null when it is neither */
function retryAfterMs(header: string | null, now: Date): number | null {
	if (header === null) return null;
	const text = header.trim();
	if (/^\d{1,6}$/.test(text)) return Number(text) * 1000;
	const at = Date.parse(text);
	return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

export class DashboardClient {
	readonly origin: string;
	private readonly opts: DashboardClientOptions;
	private readonly sleep: (ms: number) => Promise<void>;

	constructor(opts: DashboardClientOptions) {
		this.opts = opts;
		this.origin = opts.origin;
		this.sleep = opts.sleep ?? pause;
	}

	url(path: string, query: RequestOptions['query'] = {}): string {
		const url = new URL(`${this.origin}${path}`);
		for (const [name, value] of Object.entries(query)) {
			if (value !== undefined) url.searchParams.set(name, String(value));
		}
		return url.toString();
	}

	/**
	 * One call, and what to do when it does not go through.
	 *
	 * A 429 is retried after its `Retry-After`, up to three times and for any method, because the
	 * limiter answers before the request runs. A network error is retried twice on a GET only: a
	 * write that died in flight may have run, and the caller decides what to do about that. The
	 * idempotency key is fixed for the call, so a retried write is the same write.
	 */
	async request(path: string, opts: RequestOptions = {}): Promise<unknown> {
		const method =
			opts.method ?? (opts.body === undefined && opts.bytes === undefined ? 'GET' : 'POST');
		const url = this.url(path, opts.query);
		const browserUrl = opts.browserUrl ?? browserUrlFor(this.origin, path);
		const known = knownRefusal(method, path);
		let rateLimited = 0;
		let networkFailures = 0;

		for (;;) {
			let response: Response;
			try {
				response = await this.opts.fetch(url, {
					method,
					redirect: 'error',
					headers: {
						accept: 'application/json',
						authorization: `Bearer ${this.opts.key}`,
						'drupflare-contract': CONTRACT,
						'user-agent': `drangler/${VERSION}`,
						...(opts.body === undefined && opts.bytes === undefined
							? {}
							: { 'content-type': opts.contentType ?? 'application/json' }),
						...(opts.idempotencyKey === undefined
							? {}
							: { 'idempotency-key': opts.idempotencyKey })
					},
					...(opts.bytes !== undefined
						? { body: new Blob([opts.bytes as unknown as ArrayBuffer]) }
						: opts.body === undefined
							? {}
							: { body: JSON.stringify(opts.body) }),
					signal: AbortSignal.timeout(this.opts.timeoutMs)
				});
			} catch (e) {
				if (method === 'GET' && networkFailures < NETWORK_RETRIES) {
					await this.sleep(NETWORK_BACKOFF_MS * 2 ** networkFailures);
					networkFailures++;
					continue;
				}
				const reason = e instanceof Error ? e.message : String(e);
				throw new DashboardError(
					'dashboard-transport',
					`could not reach ${this.origin} (${reason})${
						method === 'GET'
							? ''
							: '; the request may or may not have run, so read the state before sending it again'
					}`
				);
			}

			const text = await response.text();

			if (response.status === 429) {
				const wait = retryAfterMs(response.headers.get('retry-after'), this.opts.now());
				const delay = wait ?? 1000 * 2 ** rateLimited;
				if (rateLimited < RATE_RETRIES && delay <= RETRY_AFTER_CAP_MS) {
					rateLimited++;
					await this.sleep(delay);
					continue;
				}
				throw apiError({
					status: 429,
					body: parseJson(text),
					browserUrl,
					keyFrom: this.opts.keyFrom,
					retryAfterSeconds: wait === null ? null : Math.ceil(wait / 1000)
				});
			}

			if (response.status >= 400) {
				throw apiError({
					status: response.status,
					body: parseJson(text),
					browserUrl,
					keyFrom: this.opts.keyFrom,
					known,
					lapses: path.endsWith('/admin-password')
				});
			}

			if (response.status === 204 || text === '') return null;
			const parsed = parseJson(text);
			if (parsed === undefined) {
				throw new DashboardError(
					'dashboard-protocol',
					`${this.origin} answered ${response.status} with something that is not JSON`
				);
			}
			return parsed;
		}
	}

	get(path: string, query?: RequestOptions['query']): Promise<unknown> {
		return this.request(path, { method: 'GET', ...(query === undefined ? {} : { query }) });
	}

	put(path: string, body: unknown, idempotencyKey?: string): Promise<unknown> {
		return this.request(path, {
			method: 'PUT',
			body,
			...(idempotencyKey === undefined ? {} : { idempotencyKey })
		});
	}

	/** a non-JSON body; no idempotency key, since the one route that takes it refuses one */
	postBytes(
		path: string,
		bytes: Uint8Array,
		contentType: string,
		query?: RequestOptions['query']
	): Promise<unknown> {
		return this.request(path, {
			method: 'POST',
			bytes,
			contentType,
			...(query === undefined ? {} : { query })
		});
	}

	delete(path: string, idempotencyKey?: string): Promise<unknown> {
		return this.request(path, {
			method: 'DELETE',
			...(idempotencyKey === undefined ? {} : { idempotencyKey })
		});
	}

	post(path: string, body: unknown, idempotencyKey?: string): Promise<unknown> {
		return this.request(path, {
			method: 'POST',
			...(body === undefined ? {} : { body }),
			...(idempotencyKey === undefined ? {} : { idempotencyKey })
		});
	}
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
