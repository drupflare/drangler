import {
	chmodSync,
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';

export interface DirEntry {
	name: string;
	directory: boolean;
}

/**
 * The filesystem seam.
 *
 * Same reasoning as `CommandRunner`: the workspace scan, the secret scan and every read of a survey
 * or a dump go through this, so a spec builds a tree in a plain object.
 */
export interface FileHost {
	exists(path: string): boolean;
	readText(path: string): string;
	writeText(path: string, text: string): void;
	/**
	 * Writes a file only its owner can read, for anything holding a credential.
	 *
	 * Separate from {@link writeText} rather than a mode argument on it, so a caller has to decide
	 * which one it is writing. The global config carries owner tokens and lands here; the project
	 * `drangler.json` is a file people commit and lands in `writeText`.
	 */
	writeSecret(path: string, text: string): void;
	/** raw bytes, because a database and a files tree are not text and a decode would corrupt them */
	readBytes(path: string): Uint8Array;
	/** the file's bytes in order, `size` at a time, so a caller never holds all of it */
	chunks(path: string, size?: number): AsyncIterable<Uint8Array>;
	writeBytes(path: string, bytes: Uint8Array): void;
	readDir(path: string): DirEntry[];
	size(path: string): number;
}

/** The real filesystem. `writeText` creates the parent directory, which every caller wants. */
export function nodeFiles(): FileHost {
	return {
		exists: (path) => existsSync(path),
		readText: (path) => readFileSync(path, 'utf8'),
		writeText: (path, text) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text, 'utf8');
		},
		writeSecret: (path, text) => {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 });
			// writeFileSync honours `mode` only when it CREATES the file, so an existing one keeps
			// whatever it had
			chmodSync(path, 0o600);
		},
		readBytes: (path) => new Uint8Array(readFileSync(path)),
		chunks: (path, size) =>
			createReadStream(path, size === undefined ? {} : { highWaterMark: size }),
		writeBytes: (path, bytes) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, bytes);
		},
		readDir: (path) =>
			readdirSync(path, { withFileTypes: true }).map((e) => ({
				name: e.name,
				directory: e.isDirectory()
			})),
		size: (path) => statSync(path).size
	};
}

async function* slices(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

export interface MemoryFiles extends FileHost {
	/** every path written, so a spec can assert on output without a temp directory */
	readonly written: Map<string, string>;
	/** the subset written through `writeSecret`, so a spec can assert a credential took that path */
	readonly secrets: Set<string>;
}

/**
 * A filesystem over a flat path map.
 *
 * Directory listings are derived from the keys, so a fixture declares files only and the tree falls
 * out; a fixture that had to declare its directories too would drift from the files in it.
 *
 * IT HOLDS BYTES, not strings, and a seeded string is UTF-8 encoded on the way in. That is what
 * `nodeFiles` does, so `size()` and `readBytes().length` agree here for the same reason they agree
 * on a real disk. Storing the string and encoding on read would make a binary fixture -- a database,
 * a pack -- read back as something other than what was written.
 */
export function memoryFiles(seed: Record<string, string> = {}): MemoryFiles {
	const files = new Map<string, Uint8Array>(
		Object.entries(seed).map(([path, text]) => [
			path,
			new Uint8Array(Buffer.from(text, 'utf8'))
		])
	);
	const written = new Map<string, string>();
	const secrets = new Set<string>();

	const isDir = (path: string): boolean => {
		const prefix = path.endsWith('/') ? path : `${path}/`;
		for (const key of files.keys()) if (key.startsWith(prefix)) return true;
		return false;
	};

	const read = (path: string): Uint8Array => {
		const hit = files.get(path);
		if (hit === undefined) throw new Error(`ENOENT: ${path}`);
		return hit;
	};

	const put = (path: string, text: string) => {
		files.set(path, new Uint8Array(Buffer.from(text, 'utf8')));
		written.set(path, text);
	};

	return {
		written,
		secrets,
		exists: (path) => files.has(path) || isDir(path),
		readText: (path) => Buffer.from(read(path)).toString('utf8'),
		writeText: put,
		writeSecret: (path, text) => {
			put(path, text);
			secrets.add(path);
		},
		readBytes: (path) => read(path),
		chunks: (path, size = 65_536) => slices(read(path), size),
		writeBytes: (path, bytes) => {
			files.set(path, new Uint8Array(bytes));
			written.set(path, Buffer.from(bytes).toString('utf8'));
		},
		readDir: (path) => {
			const prefix = path.endsWith('/') ? path : `${path}/`;
			const seen = new Map<string, boolean>();
			for (const key of files.keys()) {
				if (!key.startsWith(prefix)) continue;
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf('/');
				const name = slash === -1 ? rest : rest.slice(0, slash);
				if (name !== '') seen.set(name, slash !== -1 || (seen.get(name) ?? false));
			}
			if (seen.size === 0 && !files.has(path)) throw new Error(`ENOENT: ${path}`);
			return [...seen].map(([name, directory]) => ({ name, directory }));
		},
		size: (path) => read(path).length
	};
}

/** Reads and parses JSON, returning null for both "absent" and "unparseable". */
export function readJson<T>(files: FileHost, path: string): T | null {
	if (!files.exists(path)) return null;
	try {
		return JSON.parse(files.readText(path)) as T;
	} catch {
		return null;
	}
}

export { join };
