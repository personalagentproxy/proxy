import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import {BROWSER_INTEGRATION_ID} from '@proxy/integrations';
import type {BrowserEgressView, BrowserView} from '@proxy/contracts/connections';

import {requireConnection, type StoredConnectionRow} from '../../connections/managed';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';
import {requireViewer, type OrgViewer} from '../../utils/user-org';
import {setEgress} from './egress';
import {browserOffered} from './profiles';
import {browserView, finishPersonsTab, openTabForPerson, takeAgentsTab} from './sessions';
import type {TabEnd} from './waiting';

/**
 * A browser profile's routes: its browsers, as tabs, on the connection's page (sessions.ts), for
 * the member whose own it is, as every profile is: one each, made for them (profiles.ts), never
 * shared nor moved, as a built-in connection never is.
 */

export const NOT_OFFERED = 'Browser profiles are not offered here.';

/** The viewer's own browser profile; not found for any other connection. */
export function requireProfile(viewer: OrgViewer, connectionId: string): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		const row = $(await requireConnection(viewer, connectionId));
		if (row.integrationId !== BROWSER_INTEGRATION_ID || row.ownerUserId !== viewer.userId) {
			return $(Err(ApiErr.notFound('connection', connectionId)));
		}
		return row;
	});
}

// The profile the request is about (`:connectionId`), the viewer's own, and the viewer.
function requestedProfile(request: AuthenticatedRequest): Promise<Result<{viewer: OrgViewer; connection: StoredConnectionRow}, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return {viewer, connection: $(await requireProfile(viewer, request.params.connectionId ?? ''))};
	});
}

/** `POST …/connections/:connectionId/browser/tabs`: a browser of the person's own, on a blank page, to sign in to sites in. */
export function handleOpenTabRoute(request: AuthenticatedRequest): Promise<Result<{id: string}, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await openTabForPerson(connection));
	});
}

/** `GET …/connections/:connectionId/browser`: the profile's browsers: whose, for which task and why, and where each is. */
export function handleGetBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		return $(await browserView(connection));
	});
}

function finishTab(request: AuthenticatedRequest, end: TabEnd): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		$(await finishPersonsTab(connection, request.params.tabId ?? '', end));
	});
}

/**
 * `POST …/connections/:connectionId/browser/tabs/:tabId/take`: an agent's tab the person's to drive at
 * once, asleep or not, its agent refused in it until they give it back.
 */
export function handleTakeTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		$(await takeAgentsTab(connection, request.params.tabId ?? ''));
	});
}

/** `POST …/connections/:connectionId/browser/tabs/:tabId/done`: what the browser changed of the sign-ins saved, and the person's own browser closed, or an agent's, handed over or taken, given back to it, the thread waiting on it told. */
export function handleFinishTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return finishTab(request, 'done');
}

/**
 * `POST …/connections/:connectionId/browser/tabs/:tabId/skip`: an agent's tab given back as `done`
 * does, without the person doing what it was handed over for, the thread waiting on it told it
 * wasn't done. Conflict for the person's own tab, which has no step of an agent's to skip.
 */
export function handleSkipTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return finishTab(request, 'skipped');
}

/** `DELETE …/connections/:connectionId/browser/tabs/:tabId`: a browser the person drives closed, their own or an agent's handed over or taken, saving what it changed of the sign-ins first, as every close does, the thread waiting on an agent's told it is gone. */
export function handleCloseTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return finishTab(request, 'closed');
}

/** `PUT …/connections/:connectionId/browser/egress`: whether the profile's browsers started from now on browse from the owner's computer (egress.ts). */
export function handleSetBrowserEgressRoute(request: AuthenticatedRequest): Promise<Result<BrowserEgressView, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		return $(await setEgress(connection, request.body));
	});
}
