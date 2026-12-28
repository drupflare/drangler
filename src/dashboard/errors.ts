import { DranglerError, EXIT, type ErrorFacts } from '../errors';

interface CodeFacts {
	exit: number;
	retryable: boolean;
	next: string | null;
}

/**
 * Every code the dashboard commands raise.
 *
 * Kept beside `errors.ts` rather than in it, because that file is vendored into the dashboard. The
 * facts are passed to the base class on every raise, so nothing here depends on its table.
 */
export const DASHBOARD_CODES = {
	'dashboard-no-credential': { exit: EXIT.USAGE, retryable: false, next: 'drangler login' },
	'dashboard-auth': { exit: EXIT.FAILED, retryable: false, next: 'drangler login' },
	'dashboard-expired': { exit: EXIT.FAILED, retryable: false, next: 'drangler login' },
	'dashboard-forbidden': { exit: EXIT.FAILED, retryable: false, next: 'drangler whoami' },
	'dashboard-browser-only': { exit: EXIT.FINDING, retryable: false, next: null },
	'dashboard-not-found': { exit: EXIT.USAGE, retryable: false, next: null },
	'dashboard-invalid': { exit: EXIT.USAGE, retryable: false, next: null },
	'dashboard-conflict': { exit: EXIT.FAILED, retryable: false, next: null },
	'dashboard-unprocessable': { exit: EXIT.FAILED, retryable: false, next: null },
	'dashboard-contract': { exit: EXIT.FAILED, retryable: false, next: null },
	'dashboard-rate-limited': { exit: EXIT.FAILED, retryable: true, next: null },
	'dashboard-server': { exit: EXIT.FAILED, retryable: true, next: null },
	'dashboard-transport': { exit: EXIT.FAILED, retryable: true, next: null },
	'dashboard-protocol': { exit: EXIT.FAILED, retryable: false, next: null },
	'dashboard-login-denied': { exit: EXIT.FAILED, retryable: false, next: 'drangler login' },
	'dashboard-login-timeout': { exit: EXIT.FAILED, retryable: true, next: 'drangler login' },
	'dashboard-login-state': { exit: EXIT.FAILED, retryable: false, next: 'drangler login' },
	'dashboard-login-failed': { exit: EXIT.FAILED, retryable: false, next: 'drangler login' },
	'dashboard-operation-failed': { exit: EXIT.FAILED, retryable: false, next: null },
	'dashboard-operation-timeout': { exit: EXIT.FINDING, retryable: true, next: null },
	'dashboard-site-unhealthy': { exit: EXIT.FINDING, retryable: true, next: null },
	'dashboard-rollback-refused': { exit: EXIT.FINDING, retryable: false, next: null }
} as const satisfies Record<string, CodeFacts>;

export type DashboardCode = keyof typeof DASHBOARD_CODES;

export interface DashboardErrorFacts extends ErrorFacts {
	status?: number;
	/** the dashboard's own `code` field */
	apiCode?: string;
	requestId?: string;
	details?: Record<string, unknown>;
	/** what the command had in hand when it failed, so `--json` still carries it */
	report?: unknown;
}

export class DashboardError extends DranglerError {
	readonly status: number | null;
	readonly apiCode: string | null;
	readonly requestId: string | null;
	readonly details: Record<string, unknown>;
	report: unknown;

	constructor(code: DashboardCode, message: string, facts: DashboardErrorFacts = {}) {
		const table: CodeFacts = DASHBOARD_CODES[code];
		super(code, message, {
			exitCode: facts.exitCode ?? table.exit,
			retryable: facts.retryable ?? table.retryable,
			next: facts.next === undefined ? table.next : facts.next
		});
		this.status = facts.status ?? null;
		this.apiCode = facts.apiCode ?? null;
		this.requestId = facts.requestId ?? null;
		this.details = facts.details ?? {};
		this.report = facts.report;
	}

	override toJSON(): { ok: false; error: Record<string, unknown> } {
		const base = super.toJSON();
		return {
			ok: false,
			error: {
				...base.error,
				...(this.status === null ? {} : { status: this.status }),
				...(this.apiCode === null ? {} : { apiCode: this.apiCode }),
				...(this.requestId === null ? {} : { requestId: this.requestId }),
				...(this.report === undefined ? {} : { report: this.report })
			}
		};
	}
}

export type RefusalReason = 'session-only' | 'step-up';

/** an action the key can never perform, with the page where a person can do it */
/** the key was accepted and may not do this; a rejected key is a 401 and a different code */
export const isForbidden = (e: unknown): boolean =>
	e instanceof DashboardError && e.code === 'dashboard-forbidden';

export class DashboardRefusal extends DashboardError {
	readonly reason: RefusalReason;
	readonly url: string;

	/** `what` names the action, so the sentence says what the key could not do */
	constructor(
		reason: RefusalReason,
		url: string,
		facts: DashboardErrorFacts = {},
		what?: string
	) {
		const lead = what === undefined ? 'this' : what;
		super(
			'dashboard-browser-only',
			reason === 'step-up'
				? `${lead} needs a fresh sign-in, which a key cannot give; do it in the dashboard: ${url}`
				: what === undefined
					? `a key cannot do this; do it in the dashboard: ${url}`
					: `${what} is not available to a key; do it in the dashboard: ${url}`,
			facts
		);
		this.reason = reason;
		this.url = url;
	}
}

export interface ApiFailure {
	status: number;
	body: unknown;
	/** the page to point at when the action is browser-only */
	browserUrl: string;
	/** how the key was supplied, so a 401 says where to look */
	keyFrom: string;
	retryAfterSeconds?: number | null;
	/** set when the route is one the dashboard refuses for every key, so an unmarked 403 still says so */
	known?: { reason: RefusalReason; what: string } | null;
	/** a permission a key keeps only while it is in use, so a step-up answer means sign in again */
	lapses?: boolean;
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** a dashboard sentence, with control characters removed and a cap on its length */
function clean(text: unknown, max = 300): string {
	if (typeof text !== 'string') return '';
	return text
		.replace(/[\u0000-\u001f\u007f]+/g, ' ')
		.trim()
		.slice(0, max);
}

function issuesOf(details: Record<string, unknown>): string[] {
	const issues = details['issues'];
	if (!Array.isArray(issues)) return [];
	return issues.slice(0, 5).map((issue) => {
		const item = record(issue);
		const path = Array.isArray(item['path']) ? item['path'].join('.') : '';
		const message = clean(item['message'], 120);
		return path === '' ? message : `${path}: ${message}`;
	});
}

/** the typed error for a non-2xx answer; the body is the dashboard's `{ code, message, details }` */
export function apiError(failure: ApiFailure): DashboardError {
	const body = record(failure.body);
	const details = record(body['details']);
	const apiCode = clean(body['code'], 60) || `http_${failure.status}`;
	const message = clean(body['message']) || `HTTP ${failure.status}`;
	const requestId = clean(body['requestId'], 80);
	const facts: DashboardErrorFacts = {
		status: failure.status,
		apiCode,
		details,
		...(requestId === '' ? {} : { requestId })
	};
	const tail = requestId === '' ? '' : ` (request ${requestId})`;

	switch (failure.status) {
		case 401:
			return new DashboardError(
				'dashboard-auth',
				`the dashboard rejected the key from ${failure.keyFrom}; it may have expired or been revoked${tail}`,
				facts
			);
		case 403: {
			const requires = details['requires'];
			const what = failure.known?.what;
			if (requires === 'step-up' && failure.lapses === true) {
				return new DashboardError(
					'dashboard-expired',
					`this key lost that permission after an hour without use; run \`drangler login\` again${tail}`,
					facts
				);
			}
			if (requires === 'step-up') {
				return new DashboardRefusal('step-up', failure.browserUrl, facts, what);
			}
			if (
				apiCode === 'session_only' ||
				details['reason'] === 'session_only' ||
				requires === 'session'
			) {
				return new DashboardRefusal('session-only', failure.browserUrl, facts, what);
			}
			const unmarked = requires === undefined && details['reason'] === undefined;
			if (unmarked && failure.known != null) {
				return new DashboardRefusal(
					failure.known.reason,
					failure.browserUrl,
					facts,
					failure.known.what
				);
			}
			const why =
				requires === 'policy'
					? 'a policy group blocks it'
					: requires === 'entitlement'
						? 'the plan does not include it'
						: requires === 'budget'
							? 'the change budget for it is used up'
							: 'the key may lack the scope, your role may not allow it, or the key may belong to another organization';
			return new DashboardError(
				'dashboard-forbidden',
				`the dashboard refused this: ${why}${tail}. If it is an action keys cannot do, use ${failure.browserUrl}`,
				facts
			);
		}
		case 404:
			return new DashboardError('dashboard-not-found', `not found: ${message}${tail}`, facts);
		case 400: {
			const issues = issuesOf(details);
			return new DashboardError(
				'dashboard-invalid',
				`the dashboard did not accept the request: ${message}${issues.length === 0 ? '' : ` (${issues.join('; ')})`}${tail}`,
				facts
			);
		}
		case 409:
		case 412:
			return new DashboardError('dashboard-conflict', `${message}${tail}`, facts);
		case 422:
			return new DashboardError('dashboard-unprocessable', `${message}${tail}`, facts);
		case 426:
			return new DashboardError(
				'dashboard-contract',
				`this version of drangler is outside the contract range the dashboard accepts; update drangler${tail}`,
				facts
			);
		case 429:
			return new DashboardError(
				'dashboard-rate-limited',
				`the dashboard is rate limiting this key${
					failure.retryAfterSeconds == null
						? ''
						: `; try again in ${failure.retryAfterSeconds} seconds`
				}${tail}`,
				facts
			);
		case 501:
			return new DashboardError('dashboard-server', `${message}${tail}`, {
				...facts,
				retryable: false
			});
		default:
			return new DashboardError(
				failure.status >= 500 ? 'dashboard-server' : 'dashboard-invalid',
				`the dashboard answered ${failure.status}: ${message}${tail}`,
				facts
			);
	}
}
