import {join} from 'node:path';
import {tmpdir} from 'node:os';

import type {BlobBackend} from '@proxy/backends/blob/backend';
import {diskBlobBackend} from '@proxy/backends/blob/disk';
import {s3BlobBackend} from '@proxy/backends/blob/s3';
import type {BrowserBackend} from '@proxy/backends/browser/backend';
import {remoteBrowserBackend} from '@proxy/backends/browser/remote';
import type {SandboxBackend} from '@proxy/backends/sandbox/backend';
import {remoteSandboxBackend} from '@proxy/backends/sandbox/remote';
import {tempDirSandboxBackend} from '@proxy/backends/sandbox/temp-dir';

import {log} from '../observability/log';
import {getContext} from '../observability/request-context';

/**
 * The backends this server runs with: what runs the machines, and keeps the bytes, a capability
 * of Personal Agent Proxy's own needs, each behind the contract `@proxy/backends` owns and chosen
 * by the environment; without one there is no capability, which the catalog then leaves out.
 *
 * Sandboxes: without SANDBOX_SERVICE_URL there is no backend; with it, a service elsewhere that
 * speaks the protocol, hosted Personal Agent Proxy's own among them; `dev` is the one the tests
 * run on, a directory on this machine with no isolation at all, which only a development server
 * takes.
 *
 * Files: their bytes go to a bucket that speaks S3's protocol, where FILES_S3_BUCKET names one,
 * with its keys beside it, or else to a directory on this server, FILES_DIR; without either
 * there are no Files.
 *
 * Browsers, which browser profiles open: a service at BROWSER_SERVICE_URL that speaks the
 * protocol, reached with BROWSER_SERVICE_TOKEN, hosted Personal Agent Proxy's own among them; no
 * `dev` one, so without it there are no browser profiles.
 *
 * Chosen once, the first time anything asks; a choice that can't be made is logged and is none.
 */

// Chosen once, the first time anything asks, rather than as this module loads: the environment
// is read then, as host-check.ts reads it, which the tests of what reaches sandboxes never do.
let chosen: Promise<SandboxBackend | null> | undefined;

// The request's id, or the built-in agent's job's, so a service's lines carry it too.
function requestIdHeader(): Record<string, string> {
	const context = getContext();
	const id = context?.requestId ?? context?.jobId;
	return id === undefined ? {} : {'x-request-id': id};
}

async function chooseSandboxBackend(): Promise<SandboxBackend | null> {
	const {env} = await import('../utils/env');
	if (env.SANDBOX_SERVICE_URL === undefined) {
		return null;
	}
	if (env.SANDBOX_SERVICE_URL === 'dev') {
		if (env.NODE_ENV !== 'development') {
			log.error('SANDBOX_SERVICE_URL=dev runs commands on this machine with no isolation, so only a development server takes it; sandboxes are off');
			return null;
		}
		return tempDirSandboxBackend(join(tmpdir(), 'proxy-sandboxes'));
	}
	if (!env.SANDBOX_SERVICE_TOKEN) {
		log.error('SANDBOX_SERVICE_URL needs SANDBOX_SERVICE_TOKEN beside it; sandboxes are off');
		return null;
	}
	return remoteSandboxBackend({
		url: env.SANDBOX_SERVICE_URL,
		token: env.SANDBOX_SERVICE_TOKEN,
		headers: requestIdHeader,
	});
}

/** The server's sandbox backend, or null where sandboxes are off. */
export function sandboxBackend(): Promise<SandboxBackend | null> {
	chosen ??= chooseSandboxBackend();
	return chosen;
}

let chosenBlobs: Promise<BlobBackend> | undefined;

async function chooseBlobBackend(): Promise<BlobBackend> {
	const {env} = await import('../utils/env');
	const store = env.FILES_STORE;
	if (store.kind === 's3') {
		const {kind: _kind, ...bucket} = store;
		return s3BlobBackend(bucket);
	}
	return diskBlobBackend(store.dir);
}

/** The server's blob backend, where the bytes of Files and of uploads are kept, which every server has (FILES_DIR or FILES_S3_BUCKET). */
export function blobBackend(): Promise<BlobBackend> {
	chosenBlobs ??= chooseBlobBackend();
	return chosenBlobs;
}

let chosenBrowser: Promise<BrowserBackend | null> | undefined;

async function chooseBrowserBackend(): Promise<BrowserBackend | null> {
	const {env} = await import('../utils/env');
	if (env.BROWSER_SERVICE_URL === undefined) {
		return null;
	}
	if (!env.BROWSER_SERVICE_TOKEN) {
		log.error('BROWSER_SERVICE_URL needs BROWSER_SERVICE_TOKEN beside it; browser profiles are off');
		return null;
	}
	return remoteBrowserBackend({url: env.BROWSER_SERVICE_URL, token: env.BROWSER_SERVICE_TOKEN, headers: requestIdHeader});
}

/** The server's browser backend, or null where browser profiles are off. */
export function browserBackend(): Promise<BrowserBackend | null> {
	chosenBrowser ??= chooseBrowserBackend();
	return chosenBrowser;
}
