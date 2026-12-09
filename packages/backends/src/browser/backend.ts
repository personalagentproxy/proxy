import type {Result} from 'ts-results-es';

import type {EgressDevices, EgressLink, EgressLinkBody} from '@proxy/contracts/egress';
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

/** What a new browser is asked for. */
export type BrowserRequest = {
	/** Whose it is: the organization. */
	tenant: string;
	/** The id the api gave its session. */
	sessionId: string;
	/**
	 * Where it's to go out through the computer of this person, the profile's owner, rather than
	 * the backend's own network: refused where none of theirs is attached, never started otherwise.
	 */
	egress?: {userId: string};
};

/** A browser started: its ref, and the computer it goes out through where it was asked to. */
export type BrowserStarted = {
	ref: BrowserRef;
	egressDevice?: {id: string; name: string};
};

/** Where a running browser is reached. */
export type BrowserReach = {
	/** Its CDP address, a WebSocket, the api's alone. */
	cdpUrl: string;
};

export type BrowserBackend = {
	/** Which backend it is, kept with each session, so one backend is never asked for another's. */
	id: string;
	/** A new browser, running. */
	create: (browser: BrowserRequest) => Promise<Result<BrowserStarted, ApiError>>;
	/** Where a running browser is reached, asked for on each use, since either address may change; not found for one gone. */
	reach: (ref: BrowserRef) => Promise<Result<BrowserReach, ApiError>>;
	/** Closes the browser for good; not found for one already gone. */
	destroy: (ref: BrowserRef) => Promise<Result<void, ApiError>>;
	/**
	 * Browsing from the person's computer (`@proxy/contracts/egress`), where the backend may offer
	 * it; one without leaves it out, and refuses a browser asked to.
	 */
	egress?: BrowserEgress;
};

export type BrowserEgress = {
	/** A token for a computer of the person's to attach with, where the backend offers it. */
	link: (body: EgressLinkBody) => Promise<Result<EgressLink, ApiError>>;
	/** The person's computers attached now, the one a browser started now goes out through first. */
	devices: (userId: string) => Promise<Result<EgressDevices, ApiError>>;
};
