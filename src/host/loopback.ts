import { createServer as nodeCreateServer } from 'node:http';

export const CALLBACK_PATH = '/callback';

/** the one request the browser makes back to this machine */
export interface CallbackRequest {
	query: URLSearchParams;
	/** answers the browser, once; the page says whether sign-in finished */
	reply(outcome: 'done' | 'failed'): void;
}

export interface LoopbackListener {
	readonly port: number;
	/** the first request to the callback path, or null when the time runs out */
	accept(timeoutMs: number): Promise<CallbackRequest | null>;
	close(): void;
}

/**
 * A one-shot web server on this machine's loopback address, for an OAuth redirect.
 *
 * A seam on the context so no spec opens a socket. It binds to 127.0.0.1 and nothing else, takes the
 * callback path once, and answers every other request with a 404.
 */
export interface LoopbackHost {
	listen(): Promise<LoopbackListener>;
}

const PAGES = {
	done: 'Signed in. You can close this tab and go back to your terminal.',
	failed: 'Sign-in did not finish. Go back to your terminal for the reason.'
} as const;

/** the slice of `http.Server` this file uses, so a spec supplies a fake */
export interface ServerLike {
	once(event: 'error', listener: (e: Error) => void): unknown;
	off(event: 'error', listener: (e: Error) => void): unknown;
	listen(port: number, host: string, ready: () => void): unknown;
	address(): { port: number } | string | null;
	close(): unknown;
}

type Handler = (
	req: { method?: string; url?: string; headers: { host?: string | undefined } },
	res: {
		writeHead(status: number, headers: Record<string, string>): unknown;
		end(body?: string): unknown;
	}
) => void;

export function nodeLoopback(
	create: (handler: Handler) => ServerLike = (handler) =>
		nodeCreateServer(handler as Parameters<typeof nodeCreateServer>[0]) as unknown as ServerLike
): LoopbackHost {
	return {
		listen: () =>
			new Promise((resolve, reject) => {
				let port = 0;
				let taken = false;
				let waiting: ((r: CallbackRequest) => void) | null = null;
				let early: CallbackRequest | null = null;

				const server = create((req, res) => {
					const plain = (status: number) => {
						res.writeHead(status, {
							'content-type': 'text/plain',
							connection: 'close'
						});
						res.end();
					};
					// a request that names another host is a rebinding attempt, not the browser
					if (req.headers.host !== `127.0.0.1:${port}`) return plain(400);
					const url = new URL(req.url ?? '/', 'http://127.0.0.1');
					if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH || taken) {
						return plain(404);
					}
					taken = true;
					const request: CallbackRequest = {
						query: url.searchParams,
						reply: (outcome) => {
							res.writeHead(outcome === 'done' ? 200 : 400, {
								'content-type': 'text/html; charset=utf-8',
								'cache-control': 'no-store',
								'referrer-policy': 'no-referrer',
								connection: 'close'
							});
							res.end(
								`<!doctype html><meta charset="utf-8"><title>drangler</title><p>${PAGES[outcome]}</p>`
							);
						}
					};
					if (waiting === null) early = request;
					else waiting(request);
				});

				const fail = (e: Error) => reject(e);
				server.once('error', fail);
				server.listen(0, '127.0.0.1', () => {
					server.off('error', fail);
					const address = server.address();
					port = typeof address === 'object' && address !== null ? address.port : 0;
					resolve({
						port,
						accept: (timeoutMs) =>
							new Promise((done) => {
								if (early !== null) return done(early);
								const timer = setTimeout(() => {
									waiting = null;
									done(null);
								}, timeoutMs);
								waiting = (request) => {
									clearTimeout(timer);
									done(request);
								};
							}),
						close: () => {
							// close() also drops idle connections on Node 19+, and leaves the reply being sent
							server.close();
						}
					});
				});
			})
	};
}

/** a host that refuses, which is what a spec that never expected a listener should see */
export function unavailableLoopback(reason: string): LoopbackHost {
	return {
		listen: async () => {
			throw new Error(reason);
		}
	};
}
