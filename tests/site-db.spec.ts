import { FILE_CHUNK_BYTES } from '@drupflare/buildsmith/migrate';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
	addCodeRows,
	buildSiteDb,
	emptyCacheBins,
	portFileCollation,
	readCredentials,
	readMailSender
} from '../src/host/site-db';
import { phpSerialize } from './helpers';

// the node wrappers open real files; the database work itself is tested in buildsmith

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function file(sql: string, config: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), 'drangler-site-db-'));
	dirs.push(dir);
	const path = join(dir, 'site.sqlite');
	const db = new DatabaseSync(path);
	db.exec(sql);
	for (const [name, data] of Object.entries(config)) {
		db.prepare("INSERT INTO config VALUES ('', ?, ?)").run(
			name,
			Buffer.from(phpSerialize(data), 'latin1')
		);
	}
	db.close();
	return path;
}

function query(path: string, sql: string): unknown[] {
	const db = new DatabaseSync(path);
	try {
		return db.prepare(sql).all();
	} finally {
		db.close();
	}
}

const CONFIG = 'CREATE TABLE config (collection TEXT, name TEXT, data BLOB)';

describe('buildSiteDb', () => {
	it('replays the dump and stores each file in chunks the worker reassembles by seq', () => {
		const path = file('SELECT 1');
		const big = new Uint8Array(FILE_CHUNK_BYTES * 2 + 7).map((_, i) => i % 251);
		const report = buildSiteDb(
			path,
			'CREATE TABLE node (nid INTEGER); INSERT INTO node VALUES (1), (2);' +
				'CREATE TABLE file_managed (fid INTEGER); INSERT INTO file_managed VALUES (1);',
			[{ rel: 'photo.jpg', bytes: big }],
			1_000
		);
		expect(report).toMatchObject({
			nodes: 2,
			fileRows: 1,
			filesStored: 1,
			fileBytes: big.length
		});
		const chunks = query(path, 'SELECT bytes FROM cfw_file_chunk ORDER BY seq') as {
			bytes: Uint8Array;
		}[];
		expect(chunks).toHaveLength(3);
		expect(Buffer.concat(chunks.map((c) => c.bytes))).toEqual(Buffer.from(big));
	});
});

describe('emptyCacheBins', () => {
	it('empties the bins in a copy of the bytes, and answers null for what is not SQLite', () => {
		const path = file(
			"CREATE TABLE cache_data (cid TEXT); INSERT INTO cache_data VALUES ('a'), ('b')"
		);
		const bytes = new Uint8Array(readFileSync(path));
		const emptied = emptyCacheBins(bytes);
		expect(emptied).toMatchObject({ tables: 1, rows: 2 });
		writeFileSync(path, emptied!.bytes);
		expect(query(path, 'SELECT * FROM cache_data')).toEqual([]);
		expect(emptyCacheBins(new TextEncoder().encode('CREATE TABLE t (a);'))).toBeNull();
	});
});

describe('addCodeRows', () => {
	it('writes one row per file into the returned bytes', () => {
		const path = file('CREATE TABLE node (nid INTEGER)');
		const bytes = addCodeRows(
			new Uint8Array(readFileSync(path)),
			[{ path: 'modules/custom/x/x.module', package: 'x', text: '<?php\n' }],
			1_000
		);
		writeFileSync(path, bytes!);
		const tables = query(path, "SELECT name FROM sqlite_master WHERE type = 'table'") as {
			name: string;
		}[];
		const counts = tables.map((t) => query(path, `SELECT * FROM "${t.name}"`).length);
		expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
		expect(addCodeRows(new Uint8Array([1, 2, 3]), [], 0)).toBeNull();
	});
});

describe('portFileCollation', () => {
	it('renames the collation only drupal registers, and reindexes on a fresh connection', () => {
		const dir = mkdtempSync(join(tmpdir(), 'drangler-site-db-'));
		dirs.push(dir);
		const path = join(dir, 'site.sqlite');
		const db = new DatabaseSync(path);
		db.function('nocase_utf8', (a) => a);
		db.exec('CREATE TABLE t (a TEXT)');
		(db as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
		db.exec('PRAGMA writable_schema = ON');
		db.exec(
			"UPDATE sqlite_master SET sql = 'CREATE TABLE t (a TEXT COLLATE NOCASE_UTF8)' WHERE name = 't'"
		);
		db.close();
		expect(portFileCollation(path)).toBe(1);
		expect(query(path, "SELECT sql FROM sqlite_master WHERE name = 't'")).toEqual([
			{ sql: expect.not.stringContaining('NOCASE_UTF8') }
		]);
		expect(portFileCollation(path)).toBe(0);
	});
});

describe('readCredentials', () => {
	it('reads the config table of a site database, and a missing table reads as none', () => {
		const path = file(CONFIG, {
			'key.key.api': {
				key_provider: 'config',
				key_provider_settings: { key_value: 'live-key' },
				key_input: 'text_field'
			}
		});
		expect(readCredentials(path).map((c) => c.config)).toEqual(['key.key.api']);
		expect(readCredentials(file('SELECT 1'))).toEqual([]);
	});
});

describe('readMailSender', () => {
	it('names the Mail System sender, and is null without a config table', () => {
		const path = file(CONFIG, {
			'mailsystem.settings': { defaults: { sender: 'SMTPMailSystem' } }
		});
		expect(readMailSender(path)).toBe('SMTPMailSystem');
		expect(readMailSender(file('SELECT 1'))).toBeNull();
	});
});
