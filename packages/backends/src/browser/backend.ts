import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';

/**
 * What a browser is to the api: a browser running elsewhere, run by a backend, that the api drives
 * over the Chrome DevTools Protocol, and shows a person over it too, in the web app's live view
 * (native/browser/live-view.ts), so a backend gives nothing but the browser's address. The api
 * owns each browser's session row and what is kept of a site's sign-in (native/browser); a
 * backend owns the browser, and is asked for nothing but these three things. A ref is the
 * backend's own name for the browser, opaque to the api. Nothing is kept in a browser beyond its
 * session: the api restores a sign-in into each new one.
 */

export type BrowserRef = string;

/** Where a running browser is reached. */
export type BrowserReach = {
	/** Its CDP address, a WebSocket, the api's alone. */
	cdpUrl: string;
};

export type BrowserBackend = {
	/** Which backend it is, kept with each session, so one backend is never asked for another's. */
	id: string;
	/** A new browser, running, for a tenant, the organization, by the id the api gave the session. */
	create: (browser: {tenant: string; sessionId: string}) => Promise<Result<BrowserRef, ApiError>>;
	/** Where a running browser is reached, asked for on each use, since either address may change; not found for one gone. */
	reach: (ref: BrowserRef) => Promise<Result<BrowserReach, ApiError>>;
	/** Closes the browser for good; not found for one already gone. */
	destroy: (ref: BrowserRef) => Promise<Result<void, ApiError>>;
};
