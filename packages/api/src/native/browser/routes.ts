import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';
import {createConnection} from '@proxy/db/connection';
import {BROWSER_DEFAULT_ACTIONS, BROWSER_INTEGRATION_ID} from '@proxy/integrations';
import {type BrowserTabView, type BrowserView, type Connection, createProfileBodySchema} from '@proxy/contracts/connections';

import {respond} from '../../connections/connection-response';
import {requireConnection, type StoredConnectionRow} from '../../connections/managed';
import {ownership} from '../../connections/ownership';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';
import {requireViewer, type OrgViewer} from '../../utils/user-org';
import {browserOffered} from './profiles';
import {browserView, closePersonsTab, finishPersonsTab, openTabForPerson} from './sessions';

/**
 * A browser profile's routes: making one beside the member's own, named, as a vault is made, and
 * the tabs of its browser on the connection's page, for everyone the profile is shared with, its
 * owner among them, as they all use it: each opens tabs of their own to sign in to sites in, going
 * wherever they like with the live view's address bar, theirs alone to see and close, and any of
 * them takes the tab an agent hands over for a step only a person can do, and gives it back, while
 * the tabs tasks browse in, and other members' own, are shown as in use. A sign-in made in a tab is
 * the profile's, for agents and every member it is shared with alike. Deleting, renaming, sharing
 * or moving the profile stays its owner's, as any connection's does.
 */

export const NOT_OFFERED = 'Browser profiles are not offered here.';

/** A browser profile the viewer uses, their own or one shared with them; not found for any other, or one of another integration. */
export function requireProfile(viewer: OrgViewer, connectionId: string): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		const row = $(await requireConnection(viewer, connectionId));
		if (row.integrationId !== BROWSER_INTEGRATION_ID) {
			return $(Err(ApiErr.notFound('connection', connectionId)));
		}
		return row;
	});
}

// The profile the request is about (`:connectionId`), one the viewer uses, and the viewer.
function requestedProfile(request: AuthenticatedRequest): Promise<Result<{viewer: OrgViewer; connection: StoredConnectionRow}, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return {viewer, connection: $(await requireProfile(viewer, request.params.connectionId ?? ''))};
	});
}

/**
 * `POST /api/orgs/:org/connections/browser` with `{name, shared?}`: a new browser profile beside
 * the person's own, theirs or every member's, called by the organization's name as every profile
 * is, and signed in nowhere yet; agents read and act on its pages by default.
 */
export function handleCreateProfileRoute(request: AuthenticatedRequest): Promise<Result<Connection, ApiError>> {
	return Do(async ($) => {
		const {name, shared = false} = $(parseSchema(createProfileBodySchema, request.body));
		const viewer = $(await requireViewer(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		const row = $(
			await createConnection({
				...ownership(viewer, shared),
				integrationId: BROWSER_INTEGRATION_ID,
				account: viewer.name,
				name,
				defaults: BROWSER_DEFAULT_ACTIONS,
			}),
		);
		return $(await respond({...row, credential: null}));
	});
}

/** `POST …/connections/:connectionId/browser/tabs`: a tab of the member's own in the profile's browser, on a blank page, to sign in to sites in; the browser started where none runs. */
export function handleOpenTabRoute(request: AuthenticatedRequest): Promise<Result<BrowserTabView, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await openTabForPerson(connection, viewer.userId));
	});
}

/** `GET …/connections/:connectionId/browser`: the tabs open in the profile's browser: whose, for which task and why, and where each is but another member's own. */
export function handleGetBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		return $(await browserView(connection.id, viewer.userId));
	});
}

/**
 * `POST …/connections/:connectionId/browser/tabs/:tabId/done`: the member done with a tab they
 * drive, what the browser holds saved as the profile's, and their own tab closed, or one handed
 * over given back to the agent that handed it over; the connection.
 */
export function handleFinishTabRoute(request: AuthenticatedRequest): Promise<Result<Connection, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		const credential = $(await finishPersonsTab(connection, request.params.tabId ?? '', viewer.userId));
		return $(await respond({...connection, credential, credentialRejectedAt: null}));
	});
}

/** `DELETE …/connections/:connectionId/browser/tabs/:tabId`: a tab the member drives closed, their own or one handed over, saving what the browser holds first, as every close does. */
export function handleCloseTabRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		$(await closePersonsTab(connection, request.params.tabId ?? '', viewer.userId));
	});
}
