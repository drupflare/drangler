import { gzipSync } from 'node:zlib';
import { parseWranglerConfig } from '../cloudflare/config';
import { UsageError } from '../errors';
import type { FileHost } from '../host/files';

/** what the dashboard accepts; read from its routes, not guessed */
export const LIMITS = {
	/** `POST sites/{id}/modify`: files in one request */
	editFiles: 500,
	/** the JSON body the dashboard API takes (`MODIFY_MAX_API_BYTES`); the 2 MiB text ceiling sits above it */
	editRequestBytes: 1024 * 1024,
	/** `POST custom-bundles`: the archive, its unpacked size and its entry count */
	archiveBytes: 16 * 1024 * 1024,
	expandedBytes: 40 * 1024 * 1024,
	entries: 20_000
} as const;

export type ProjectKind = 'worker' | 'drupal';

export interface PlannedFile {
	/** the path inside the archive, or relative to the Drupal root */
	path: string;
	bytes: number;
}

export interface WorkerPlan {
	kind: 'worker';
	root: string;
	config: string;
	main: string;
	files: PlannedFile[];
	/** names left out because they are never part of a build */
	skipped: string[];
	expandedBytes: number;
}

export interface EditPackage {
	/** the machine name */
	name: string;
	/** `modules`, `themes` or `profiles` */
	tree: string;
	files: { path: string; content: string }[];
	bytes: number;
	/** the size of the JSON request this package becomes, with its note */
	requestBytes: number;
}

export interface DrupalPlan {
	kind: 'drupal';
	root: string;
	packages: EditPackage[];
	skipped: string[];
}

export type ProjectPlan = WorkerPlan | DrupalPlan;

const WRANGLER_CONFIGS = ['wrangler.jsonc', 'wrangler.json'] as const;
const TREES = ['modules', 'themes', 'profiles'] as const;
const MACHINE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** never part of a build or a module; credentials and tool state in particular */
function skippable(name: string): boolean {
	return (
		name === 'node_modules' ||
		name === '.git' ||
		name === '.wrangler' ||
		name === '.DS_Store' ||
		name.startsWith('.env') ||
		name.startsWith('.dev.vars')
	);
}

const join = (base: string, name: string) => `${base.replace(/\/+$/, '')}/${name}`;

/** every file under a directory, sorted by path so the same tree always makes the same archive */
function walk(
	files: FileHost,
	dir: string,
	prefix: string,
	skipped: Set<string>
): { rel: string; abs: string }[] {
	const out: { rel: string; abs: string }[] = [];
	const entries = [...files.readDir(dir)].sort((a, b) => (a.name < b.name ? -1 : 1));
	for (const entry of entries) {
		if (skippable(entry.name)) {
			skipped.add(entry.name);
			continue;
		}
		const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
		const abs = join(dir, entry.name);
		if (entry.directory) out.push(...walk(files, abs, rel, skipped));
		else out.push({ rel, abs });
	}
	return out;
}

/** a directory exists and cannot be read as a file; `readDir` alone says yes to a file in a memory host */
const isFile = (files: FileHost, path: string): boolean => {
	try {
		files.readBytes(path);
		return true;
	} catch {
		return false;
	}
};

const isDir = (files: FileHost, path: string): boolean =>
	files.exists(path) && !isFile(files, path);

/** a path from a config, kept inside the project and written without `./` */
function inside(value: string, what: string): string {
	const clean = value.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
	if (
		clean === '' ||
		clean.startsWith('/') ||
		clean.includes('\\') ||
		clean.split('/').some((part) => part === '..' || part === '')
	) {
		throw new UsageError(`${what} is ${value}, which leaves the project; use a path inside it`);
	}
	return clean;
}

// #region worker

export function planWorker(files: FileHost, root: string): WorkerPlan {
	const config = WRANGLER_CONFIGS.find((name) => files.exists(join(root, name)));
	if (config === undefined) {
		throw new UsageError(
			files.exists(join(root, 'wrangler.toml'))
				? 'the dashboard reads wrangler.jsonc or wrangler.json, not wrangler.toml; convert it first'
				: `no wrangler.jsonc or wrangler.json in ${root}`
		);
	}
	const parsed = parseWranglerConfig(files.readText(join(root, config)));
	if (typeof parsed.main !== 'string' || parsed.main.trim() === '') {
		throw new UsageError(`${config} sets no main; set it to the built entry file`);
	}
	const main = inside(parsed.main, 'main');
	if (!/\.m?js$/.test(main)) {
		throw new UsageError(
			`main is ${main}, which is not built JavaScript. Build the project, point main at the built file, and push the folder that holds that wrangler.jsonc`
		);
	}
	if (!files.exists(join(root, main)) || isDir(files, join(root, main))) {
		throw new UsageError(
			`main names ${main}, which is not in ${root}; build the project first`
		);
	}
	const skipped = new Set<string>();
	const chosen = new Map<string, string>();
	chosen.set(config, join(root, config));
	chosen.set(main, join(root, main));
	const mainDir = main.includes('/') ? main.slice(0, main.lastIndexOf('/')) : '';
	if (mainDir !== '') {
		for (const f of walk(files, join(root, mainDir), mainDir, skipped))
			chosen.set(f.rel, f.abs);
	}
	const assets = (parsed as { assets?: { directory?: unknown } }).assets?.directory;
	if (typeof assets === 'string' && assets.trim() !== '') {
		const dir = inside(assets, 'assets.directory');
		if (!isDir(files, join(root, dir))) {
			throw new UsageError(`assets.directory names ${dir}, which is not in ${root}`);
		}
		for (const f of walk(files, join(root, dir), dir, skipped)) chosen.set(f.rel, f.abs);
	}
	const planned = [...chosen]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([path, abs]) => ({ path, bytes: files.size(abs), abs }));
	return {
		kind: 'worker',
		root,
		config,
		main,
		files: planned.map(({ path, bytes }) => ({ path, bytes })),
		skipped: [...skipped].sort(),
		expandedBytes: planned.reduce((sum, f) => sum + f.bytes, 0)
	};
}

function octal(value: number, length: number): string {
	return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function header(path: string, size: number): Uint8Array {
	const block = Buffer.alloc(512);
	let name = path;
	let prefix = '';
	if (Buffer.byteLength(name) > 100) {
		// ustar keeps a 100 byte name and a 155 byte prefix, split at a slash
		let at = name.lastIndexOf('/');
		while (at > 0 && Buffer.byteLength(name.slice(0, at)) > 155) {
			at = name.lastIndexOf('/', at - 1);
		}
		if (at <= 0 || Buffer.byteLength(name.slice(at + 1)) > 100) {
			throw new UsageError(`${path} is too long for an archive path`);
		}
		prefix = name.slice(0, at);
		name = name.slice(at + 1);
	}
	block.write(name, 0, 'utf8');
	block.write('0000644\0', 100, 'ascii');
	block.write('0000000\0', 108, 'ascii');
	block.write('0000000\0', 116, 'ascii');
	block.write(octal(size, 12), 124, 'ascii');
	block.write(octal(0, 12), 136, 'ascii');
	block.write('        ', 148, 'ascii');
	block.write('0', 156, 'ascii');
	block.write('ustar\0', 257, 'ascii');
	block.write('00', 263, 'ascii');
	block.write(prefix, 345, 'utf8');
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
	return block;
}

/**
 * The `.tar.gz` the custom-bundles route takes: ustar entries in path order, no owner, time zero.
 *
 * The same tree always makes the same bytes, which is what lets the dashboard answer an upload
 * twice with one bundle id.
 */
export function buildArchive(files: FileHost, plan: WorkerPlan): Uint8Array {
	const parts: Uint8Array[] = [];
	for (const file of plan.files) {
		const bytes = files.readBytes(join(plan.root, file.path));
		parts.push(header(file.path, bytes.length), bytes);
		const pad = (512 - (bytes.length % 512)) % 512;
		if (pad > 0) parts.push(new Uint8Array(pad));
	}
	parts.push(new Uint8Array(1024));
	return new Uint8Array(gzipSync(Buffer.concat(parts), { level: 9 }));
}

/** the refusals the dashboard would give, said before anything is built or sent */
export function checkWorkerLimits(plan: WorkerPlan, archiveBytes: number | null): void {
	if (plan.files.length > LIMITS.entries) {
		throw new UsageError(
			`the build has ${plan.files.length} files; the dashboard takes at most ${LIMITS.entries}`
		);
	}
	if (plan.expandedBytes > LIMITS.expandedBytes) {
		throw new UsageError(
			`the build is ${mib(plan.expandedBytes)} unpacked; the dashboard takes at most ${mib(LIMITS.expandedBytes)}`
		);
	}
	if (archiveBytes !== null && archiveBytes > LIMITS.archiveBytes) {
		throw new UsageError(
			`the archive is ${mib(archiveBytes)}; the dashboard takes at most ${mib(LIMITS.archiveBytes)}. Trim the build or the assets`
		);
	}
}

// #endregion

// #region drupal

const mib = (n: number) => `${(n / (1024 * 1024)).toFixed(2)} MiB`;

/** the Drupal root: this folder, or its `web` folder, whichever holds the custom directories */
export function drupalRoot(files: FileHost, dir: string): string | null {
	for (const candidate of [dir, join(dir, 'web')]) {
		if (TREES.some((tree) => isDir(files, join(candidate, `${tree}/custom`)))) return candidate;
	}
	return null;
}

/** the JSON a package becomes on the wire, which is what the dashboard measures */
export function requestBytes(files: { path: string; content: string }[], note: string): number {
	return Buffer.byteLength(JSON.stringify({ files, note }));
}

export const defaultNote = (name: string): string => `Pushed with drangler: ${name}`;

export function planDrupal(
	files: FileHost,
	root: string,
	opts: { only?: readonly string[]; note?: string } = {}
): DrupalPlan {
	const skipped = new Set<string>();
	const packages: EditPackage[] = [];
	const problems: string[] = [];
	const decoder = new TextDecoder('utf-8', { fatal: true });
	for (const tree of TREES) {
		const base = join(root, `${tree}/custom`);
		if (!isDir(files, base)) continue;
		for (const entry of [...files.readDir(base)].sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (!entry.directory) continue;
			if (opts.only !== undefined && !opts.only.includes(entry.name)) continue;
			if (!MACHINE_NAME.test(entry.name)) {
				problems.push(
					`${tree}/custom/${entry.name} is not a machine name (lowercase letters, digits and underscores, starting with a letter)`
				);
				continue;
			}
			const content: { path: string; content: string }[] = [];
			for (const file of walk(
				files,
				join(base, entry.name),
				`${tree}/custom/${entry.name}`,
				skipped
			)) {
				if (!file.rel.split('/').every((segment) => SEGMENT.test(segment))) {
					problems.push(
						`${file.rel} has characters the dashboard does not accept in a path`
					);
					continue;
				}
				let text: string;
				try {
					text = decoder.decode(files.readBytes(file.abs));
				} catch {
					problems.push(
						`${file.rel} is not UTF-8 text; the edit route takes text only, and leaving it out would remove it from the site`
					);
					continue;
				}
				content.push({ path: file.rel, content: text });
			}
			if (content.length === 0) {
				problems.push(`${tree}/custom/${entry.name} holds no files`);
				continue;
			}
			const note = (opts.note ?? defaultNote(entry.name)).trim();
			packages.push({
				name: entry.name,
				tree,
				files: content,
				bytes: content.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0),
				requestBytes: requestBytes(content, note)
			});
		}
	}
	if (opts.only !== undefined) {
		for (const name of opts.only) {
			if (
				!packages.some((p) => p.name === name) &&
				!problems.some((p) => p.includes(`/${name}`))
			) {
				problems.push(`no module, theme or profile named ${name} under ${root}`);
			}
		}
	}
	if (problems.length > 0) {
		throw new UsageError(
			`${problems.length} problem(s) with the custom code:\n${problems.map((p) => `  ${p}`).join('\n')}`
		);
	}
	if (packages.length === 0) {
		throw new UsageError(`no custom modules, themes or profiles under ${root}`);
	}
	checkPackageLimits(packages);
	return { kind: 'drupal', root, packages, skipped: [...skipped].sort() };
}

/**
 * Refuses a package the dashboard would not take as one request.
 *
 * It is never split. The edit route treats the files of a request as the whole module and removes
 * any file of that module the request leaves out, so a second request would delete the first.
 */
export function checkPackageLimits(packages: readonly EditPackage[]): void {
	for (const pkg of packages) {
		if (pkg.files.length > LIMITS.editFiles) {
			throw new UsageError(
				`${pkg.name} has ${pkg.files.length} files; one request takes at most ${LIMITS.editFiles}, and a module cannot be split because each request replaces the whole module on the site`
			);
		}
		if (pkg.requestBytes > LIMITS.editRequestBytes) {
			throw new UsageError(
				`${pkg.name} makes a ${mib(pkg.requestBytes)} request; the dashboard takes at most ${mib(LIMITS.editRequestBytes)}, and a module cannot be split because each request replaces the whole module on the site`
			);
		}
	}
}

// #endregion

// #region choosing

/**
 * What a project is, from what is on disk.
 *
 * A worker project has a wrangler config; a Drupal project has custom module, theme or profile
 * folders. Both at once is refused rather than guessed, and `--kind` settles it.
 */
export function detectKind(files: FileHost, dir: string, force?: ProjectKind): ProjectKind {
	if (force !== undefined) return force;
	const worker = WRANGLER_CONFIGS.some((name) => files.exists(join(dir, name)));
	const drupal = drupalRoot(files, dir) !== null;
	if (worker && drupal) {
		throw new UsageError(
			`${dir} looks like a worker project and a Drupal project; say which with --kind worker or --kind drupal`
		);
	}
	if (worker) return 'worker';
	if (drupal) return 'drupal';
	throw new UsageError(
		`${dir} is neither a worker project (a wrangler.jsonc with a built main) nor a Drupal project (modules/custom, themes/custom or profiles/custom)`
	);
}

/** which dashboard site kind each project kind goes to */
export const SITE_KIND: Record<ProjectKind, string> = { worker: 'custom', drupal: 'drupal' };

// #endregion
