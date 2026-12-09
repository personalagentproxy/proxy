import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import {BROWSER_INTEGRATION_ID} from '@proxy/integrations';
import type {BrowserView} from '@proxy/contracts/connections';

import {requireConnection, type StoredConnectionRow} from '../../connections/managed';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';
import {requireViewer, type OrgViewer} from '../../utils/user-org';
import {browserOffered} from './profiles';
import {browserView, finishPersonsTab, openTabForPerson} from './sessions';

/**
 * A browser profile's routes: the tabs of its browser on the connection's page (sessions.ts), for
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

/** `POST …/connections/:connectionId/browser/tabs`: a tab of the person's in the profile's browser, on a blank page, to sign in to sites in; the browser started where none runs. */
export function handleOpenTabRoute(request: AuthenticatedRequest): Promise<Result<{id: string}, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await openTabForPerson(connection));
	});
}

/** `GET …/connections/:connectionId/browser`: the tabs open in the profile's browser: whose, for which task and why, and where each is. */
export function handleGetBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		return $(await browserView(connection.id));
	});
}

function finishTab(request: AuthenticatedRequest, giveBack: boolean): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		$(await finishPersonsTab(connection, request.params.tabId ?? '', giveBack));
	});
}

/** `POST …/connections/:connectionId/browser/tabs/:tabId/done`: what the browser holds saved as the profile's, and the person's own tab closed, or one handed over given back to its agent. */
export function handleFinishTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return finishTab(request, true);
}

/** `DELETE …/connections/:connectionId/browser/tabs/:tabId`: a tab the person drives closed, their own or one handed over, saving what the browser holds first, as every close does. */
export function handleCloseTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return finishTab(request, false);
}
