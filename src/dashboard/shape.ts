import { DashboardError } from './errors';

/** the guards that check an answer at the boundary; a miss names the field, never the content */
function miss(at: string, wanted: string): never {
	throw new DashboardError(
		'dashboard-protocol',
		`the dashboard's answer has no ${wanted} at ${at}; this drangler may be older than the dashboard`
	);
}

export function rec(value: unknown, at: string): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return miss(at, 'object');
	}
	return value as Record<string, unknown>;
}

export function str(value: unknown, at: string): string {
	return typeof value === 'string' ? value : miss(at, 'string');
}

export function strOrNull(value: unknown, at: string): string | null {
	if (value === null || value === undefined) return null;
	return typeof value === 'string' ? value : miss(at, 'string or null');
}

export function bool(value: unknown, at: string): boolean {
	return typeof value === 'boolean' ? value : miss(at, 'boolean');
}

export function num(value: unknown, at: string): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : miss(at, 'number');
}

export function numOrNull(value: unknown, at: string): number | null {
	if (value === null || value === undefined) return null;
	return num(value, at);
}

export function arr(value: unknown, at: string): unknown[] {
	return Array.isArray(value) ? value : miss(at, 'list');
}

export function strings(value: unknown, at: string): string[] {
	return arr(value, at).map((item, i) => str(item, `${at}[${i}]`));
}
