// the database work is buildsmith's; this opens the files it runs against

import { nodeSql } from '@drupflare/buildsmith/hosts/node';
import {
	readCredentials as credentialsOf,
	emptyCacheBins as emptyBins,
	buildSiteDb as fillSiteDb,
	readMailSender as mailSenderOf,
	portCollation,
	addCodeRows as writeCodeRows,
	type CodeTree,
	type Credential,
	type RedisRow,
	type SiteDbReport,
	type SqlDatabase
} from '@drupflare/buildsmith/migrate';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_MAGIC = 'SQLite format 3\u0000';

function withDb<T>(path: string, work: (db: SqlDatabase) => T, readOnly = false): T {
	const db = new DatabaseSync(path, { readOnly });
	try {
		return work(nodeSql(db));
	} finally {
		db.close();
	}
}

/** runs `work` over a copy of the bytes on disk, or answers null when they are not SQLite */
function onCopy<T>(
	bytes: Uint8Array,
	work: (path: string) => T
): { bytes: Uint8Array; value: T } | null {
	if (Buffer.from(bytes.subarray(0, 16)).toString('latin1') !== SQLITE_MAGIC) return null;
	const dir = mkdtempSync(join(tmpdir(), 'drangler-db-'));
	const path = join(dir, 'site.sqlite');
	try {
		writeFileSync(path, bytes);
		const value = work(path);
		return { bytes: new Uint8Array(readFileSync(path)), value };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Renames Drupal's `NOCASE_UTF8` collation in a database file, and rebuilds the indexes under it. */
export function portFileCollation(path: string): number {
	const db = new DatabaseSync(path);
	let named: number;
	try {
		// node 24.19 turns SQLITE_DBCONFIG_DEFENSIVE on by default, which refuses a sqlite_master write
		(db as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
		named = portCollation(nodeSql(db));
	} finally {
		db.close();
	}
	// a fresh connection, or sqlite reindexes against its cached schema
	if (named > 0) withDb(path, (fresh) => fresh.exec('REINDEX'));
	return named;
}

export interface EmptiedBins {
	bytes: Uint8Array;
	tables: number;
	rows: number;
}

export function emptyCacheBins(bytes: Uint8Array): EmptiedBins | null {
	const done = onCopy(bytes, (path) => {
		portFileCollation(path);
		return withDb(path, (db) => {
			const emptied = emptyBins(db);
			db.exec('VACUUM');
			return emptied;
		});
	});
	return done === null ? null : { bytes: done.bytes, ...done.value };
}

export function addCodeRows(
	bytes: Uint8Array,
	code: Parameters<typeof writeCodeRows>[1],
	nowMs: number
): Uint8Array | null {
	return (
		onCopy(bytes, (path) =>
			withDb(path, (db) => {
				db.exec('BEGIN');
				writeCodeRows(db, code, nowMs);
				db.exec('COMMIT');
			})
		)?.bytes ?? null
	);
}

export function buildSiteDb(
	path: string,
	sql: string,
	files: Parameters<typeof fillSiteDb>[2],
	nowMs: number,
	code: CodeTree['files'] = [],
	redis: readonly RedisRow[] = []
): SiteDbReport {
	return withDb(path, (db) => {
		db.exec('BEGIN');
		const report = fillSiteDb(db, sql, files, nowMs, code, redis);
		db.exec('COMMIT');
		return report;
	});
}

export const readCredentials = (path: string): Credential[] => withDb(path, credentialsOf, true);

export const readMailSender = (path: string): string | null => withDb(path, mailSenderOf, true);
