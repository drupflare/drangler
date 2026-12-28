import { openPayload } from '@drupflare/buildsmith/bake';
import { BuildsmithError } from '@drupflare/buildsmith/core';
import { checkoutBranch, loadRuntime, writePayload } from '@drupflare/buildsmith/hosts/node';
import type { FetchLike } from '../health/probe';

export interface RuntimeRequest {
	/** the version the checkout is at, without its leading v */
	release: string;
	/** take this branch's rolling payload instead of the release */
	edge?: string;
	/** a payload already on disk, written without touching the network */
	tarball?: Uint8Array;
	/** directories the payload leaves as they are */
	keep: string[];
	fetch: FetchLike;
	log: (line: string) => void;
	env: NodeJS.ProcessEnv;
}

export interface LoadedRuntime {
	files: number;
	/** tracked files the payload disagrees with; the checkout's copy stays */
	drifted: string[];
}

/** writes a payload into a checkout; null when there is no tarball and no host has one */
export type RuntimeLoader = (
	root: string,
	request: RuntimeRequest
) => Promise<LoadedRuntime | null>;

export function nodeRuntime(): RuntimeLoader {
	return async (root, { release, edge, tarball, keep, fetch, log, env }) => {
		const target =
			edge === undefined
				? { tag: release, branches: [checkoutBranch(root, env), 'master'] }
				: { dev: edge };
		try {
			const report =
				tarball === undefined
					? await loadRuntime(root, target, { fetch, log, keep })
					: writePayload(root, await openPayload(tarball), { keep });
			return { files: report.written.length, drifted: report.drifted };
		} catch (error) {
			if (error instanceof BuildsmithError && error.code === 'Unsatisfiable') return null;
			throw error;
		}
	};
}
