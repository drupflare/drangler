import { BuildsmithError } from '@drupflare/buildsmith/core';
import {
	encodeAsset,
	MAX_BODY_BYTES,
	type DetectedPackage,
	type PackageFile,
	type PackageSelection
} from '@drupflare/buildsmith/migrate';
import {
	deliverPackages,
	type DeliverOptions,
	type DeliverResult,
	type SiteTarget
} from '@drupflare/buildsmith/site';
import type { Context } from '../context';
import { DranglerError, ProbeError, UsageError } from '../errors';
import type { FileHost } from '../host/files';
import { refusedToken, replyError, type OwnerReply, type OwnerTarget } from '../owner';

/** one file's bytes, under the hash the site will re-compute before it stores them */
export interface BlobEntry {
	hash: string;
	source: string;
	encoding?: 'base64';
}

/** a file as the client declares it, before its bytes have been sent */
export interface DeclaredFile {
	path: string;
	hash: string;
	bytes: number;
}

/** what the site already holds against what it still has to be sent */
export interface UploadPlan {
	have: string[];
	want: string[];
	wantBytes: number;
	counts: Record<string, number>;
	rowsWritten: number;
}

export interface UploadResult {
	package: string;
	mount: string;
	files: number;
	plan: UploadPlan;
	/** how many requests the blobs were split across */
	batches: number;
	stored: number;
	skipped: number;
	bytes: number;
	rev: string | null;
	applied: boolean;
	rolledBack: boolean;
	counts: Record<string, number>;
	changes: { path: string; kind: string; added?: number; removed?: number }[];
	error: string | null;
	notes: string[];
}

/** room left for the `{"blobs":[...]}` envelope and the commas between entries */
const ENVELOPE_BYTES = 1_024;

/** the blob a selected file becomes on the wire, read from disk now and not held before this call */
export function readBlob(files: FileHost, file: PackageFile): BlobEntry {
	if (file.asset) return { hash: file.hash, ...encodeAsset(files.readBytes(file.local)) };
	return { hash: file.hash, source: files.readText(file.local) };
}

/**
 * Packs the blobs of `files`, in order, into requests that fit the edge's body limit.
 *
 * A generator, so each blob is read when it is packed and a batch is released before the next one
 * is read: the upload holds one request's worth of bytes at a time, not the whole tree.
 *
 * The budget is measured on the ENCODED entry, in UTF-8 bytes, rather than on the file's byte count, because a
 * source full of quotes and newlines grows when it is JSON-encoded and a batch planned against the
 * raw size would be refused by the route that was meant to accept it.
 *
 * A single blob larger than the whole budget still gets its own request: `check` reports it as a
 * finding, and sending it alone is what makes the refusal come from the site with a reason rather
 * than from here with an empty batch.
 */
export async function* packBlobs(
	files: readonly PackageFile[],
	read: (file: PackageFile) => BlobEntry,
	maxBodyBytes: number = MAX_BODY_BYTES
): AsyncGenerator<BlobEntry[]> {
	const budget = Math.max(1, maxBodyBytes - ENVELOPE_BYTES);
	let current: BlobEntry[] = [];
	let size = 0;
	for (const file of files) {
		const blob = read(file);
		// bytes on the wire, not UTF-16 units: a source with multi-byte text is larger than it counts
		const encoded = new TextEncoder().encode(JSON.stringify(blob)).length + 1;
		if (current.length > 0 && size + encoded > budget) {
			yield current;
			current = [];
			size = 0;
		}
		current.push(blob);
		size += encoded;
	}
	if (current.length > 0) yield current;
}

export interface UploadOptions {
	/** the revision label, which is free text a person reads in `modify revisions` */
	label: string;
	/** a local path, a git sha or a tag; recorded on the revision */
	origin: string;
	dryRun?: boolean;
	/** what the site registers with the class loader when the commit lands, for vendor packages */
	autoload?: readonly AutoloadDeclaration[];
	/** `false` asks the site to skip the boot check on this commit; the caller verifies once after its batch */
	verify?: boolean;
}

/** one vendor package's composer autoload, with the mount its files are under */
export interface AutoloadDeclaration {
	name: string;
	version: string;
	mount: string;
	autoload: Record<string, unknown>;
}

/** the site as buildsmith reaches it; `?site=` rides on every call when one was named */
function deliveryTarget(ctx: Context, owner: OwnerTarget): SiteTarget {
	return {
		origin: owner.origin,
		timeoutMs: owner.timeoutMs,
		...(owner.headers === undefined ? {} : { headers: owner.headers }),
		fetch: ((input: string, init?: RequestInit) => {
			const url = new URL(input);
			if (owner.site !== null && owner.site !== '') {
				url.searchParams.set('site', owner.site);
			}
			return ctx.fetch(url.toString(), init);
		}) as typeof fetch
	};
}

async function deliver(
	ctx: Context,
	owner: OwnerTarget,
	path: string,
	options: DeliverOptions
): Promise<DeliverResult> {
	try {
		return await deliverPackages(deliveryTarget(ctx, owner), owner.token, {
			...options,
			onEvent: (event) => {
				if (event.files !== undefined) ctx.io.err(event.message);
			}
		});
	} catch (error) {
		if (!(error instanceof BuildsmithError)) throw error;
		if (error.code === 'AuthRequired') throw refusedToken(owner.origin, path);
		if (error.code === 'NetworkFailure') throw new ProbeError(error.message);
		throw new UsageError(error.message, error.remedy ?? null);
	}
}

/** turns modules on in groups and waits while the site is busy; the reason for each one refused */
export async function enableModules(
	ctx: Context,
	owner: OwnerTarget,
	modules: readonly string[]
): Promise<Map<string, string>> {
	const done = await deliver(ctx, owner, '/enable', {
		packages: [],
		read: async () => new Uint8Array(),
		label: '',
		origin: '',
		enable: modules
	});
	return new Map(done.failed.map((one) => [one.name, one.reason]));
}

/**
 * Declare, send what the site is missing, commit; the steps are buildsmith's `deliverPackages`.
 *
 * `commit` applies immediately. The route has no store-without-activating mode, so there is no
 * `--no-activate` here either; `activate` against an earlier revision is how a live tree goes back.
 */
export async function uploadPackage(
	ctx: Context,
	owner: OwnerTarget,
	pkg: DetectedPackage,
	selection: PackageSelection,
	opts: UploadOptions
): Promise<UploadResult> {
	const declared = await declare(selection);
	const result: UploadResult = {
		package: pkg.name,
		mount: pkg.mount,
		files: declared.length,
		plan: { have: [], want: [], wantBytes: 0, counts: {}, rowsWritten: 0 },
		batches: 0,
		stored: 0,
		skipped: 0,
		bytes: 0,
		rev: null,
		applied: false,
		rolledBack: false,
		counts: {},
		changes: [],
		error: null,
		notes: []
	};
	if (declared.length === 0) {
		throw new DranglerError(
			'modify',
			`${pkg.name} has no mountable file, and a revision with no files would unmount the package`
		);
	}

	const local = new Map(selection.files.map((file) => [file.path, file]));
	// the bytes the selection hashed: an asset's own, and a source's text as utf-8
	const read = (path: string): Uint8Array => {
		const file = local.get(path)!;
		return file.asset
			? ctx.files.readBytes(file.local)
			: new TextEncoder().encode(ctx.files.readText(file.local));
	};
	const dry = opts.dryRun === true;
	const delivered = await deliver(ctx, owner, '/modify', {
		packages: [
			{
				modifyName: pkg.name,
				mount: pkg.mount,
				files: declared,
				...(opts.autoload === undefined ? {} : { autoload: opts.autoload })
			}
		],
		read: async (_pkg, file) => read(file.path),
		label: opts.label,
		origin: opts.origin,
		verify: opts.verify === false ? 'none' : 'each',
		stopOnFailure: true,
		// committing around a file the site cannot take would remove it from the site
		partial: 'refuse',
		dryRun: dry
	});
	const sent = delivered.packages[0]!;

	const { batches, stored, skipped, bytes, rev, applied, rolledBack, counts, changes } = sent;
	Object.assign(result, { batches, stored, skipped, bytes, rev, applied, rolledBack });
	Object.assign(result, { counts, changes, error: sent.error ?? null });
	if (sent.plan !== null) result.plan = sent.plan;
	if (sent.rejected.length > 0) {
		result.notes.push(
			`${sent.rejected.length} blob(s) did not hash to the name they were sent under`
		);
	}
	noteRefusal(result, sent.conflicts, sent.missing);
	if (dry && sent.error === undefined) {
		result.notes.push('dry run: the plan was read and no bytes were sent');
	}
	return result;
}

/** the declared files, in the order the selection walked them; the hashes were taken during selection */
export async function declare(selection: PackageSelection): Promise<DeclaredFile[]> {
	return selection.files.map((file) => ({ path: file.path, hash: file.hash, bytes: file.bytes }));
}

/** what a refused commit named */
function noteRefusal(result: UploadResult, conflicts: unknown, missing: unknown): void {
	if (Array.isArray(conflicts) && conflicts.length > 0) {
		result.notes.push(
			`${conflicts.length} path(s) belong to another package on this site: ${conflicts
				.map((c) => JSON.stringify(c))
				.join(', ')}`
		);
	}
	if (Array.isArray(missing) && missing.length > 0) {
		result.notes.push(`${missing.length} file(s) name a blob this site does not hold`);
	}
}

/**
 * Reads what an `activate` did.
 *
 * A rolled-back commit is a FAILURE to complete rather than a finding: the kernel refused to boot
 * against the new tree, the site put back what it had, and nothing the caller asked for happened.
 */
export function applyReply(result: UploadResult, reply: OwnerReply): void {
	result.rev = typeof reply.body['rev'] === 'string' ? reply.body['rev'] : null;
	result.applied = reply.body['applied'] === true;
	result.rolledBack = reply.body['rolledBack'] === true;
	result.counts = (reply.body['counts'] as Record<string, number> | undefined) ?? {};
	result.changes = Array.isArray(reply.body['changes'])
		? (reply.body['changes'] as UploadResult['changes'])
		: [];
	if (reply.body['ok'] === true) return;
	result.error = replyError(reply, 'the site refused the commit');
	noteRefusal(result, reply.body['conflicts'], reply.body['missing']);
}

/** the short form a person reads and types back at `modify activate` */
export function shortRev(rev: string | null): string {
	return rev === null ? '-' : rev.slice(0, 8);
}
