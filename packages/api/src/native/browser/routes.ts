import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';
import {createConnection} from '@proxy/db/connection';
import {BROWSER_DEFAULT_ACTIONS, BROWSER_INTEGRATION_ID} from '@proxy/integrations';
import {type BrowserView, type Connection, createProfileBodySchema} from '@proxy/contracts/connections';

import {respond} from '../../connections/connection-response';
import {requireManagedOf, type StoredConnectionRow} from '../../connections/managed';
import {ownership} from '../../connections/ownership';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';
import {requireViewer, type OrgViewer} from '../../utils/user-org';
import {browserOffered} from './profiles';
import {browserView, closeForPerson, finishPersonsTurn, openForPerson} from './sessions';

/**
 * A browser profile's routes: making one beside the member's own, named, as a vault is made, and
 * its browser on the connection's page, which the person opens to sign in to sites in it, going
 * wherever they like with the live view's address bar, and where an agent hands them its browser
 * for a step of theirs. Only the profile's owner opens, watches or closes its browser, since its
 * sites are signed in to as them, however the profile is shared.
 */

export const NOT_OFFERED = 'Browser profiles are not offered here.';

/**
 * A browser profile the viewer owns; forbidden for one they only use, or may change as the
 * organization's owner.
 */
export function requireOwnProfile(viewer: OrgViewer, connectionId: string): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		const row = $(await requireManagedOf(viewer, connectionId, BROWSER_INTEGRATION_ID));
		if (row.ownerUserId !== viewer.userId) {
			return $(Err(ApiErr.forbidden()));
		}
		return row;
	});
}

// The profile the request is about (`:connectionId`), the viewer's own, and the viewer.
function requestedProfile(request: AuthenticatedRequest): Promise<Result<{viewer: OrgViewer; connection: StoredConnectionRow}, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return {viewer, connection: $(await requireOwnProfile(viewer, request.params.connectionId ?? ''))};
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

/** `POST …/connections/:connectionId/browser/open`: the profile's browser, open on a blank page for the person to sign in to sites with, or the one open already. */
export function handleOpenBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedProfile(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await openForPerson(connection));
	});
}

/** `GET …/connections/:connectionId/browser`: the profile's browser, if one is open: who drives it, for which task and why. */
export function handleGetBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		return $(await browserView(connection.id));
	});
}

/**
 * `POST …/connections/:connectionId/browser/done`: the person done with the browser, what it holds
 * saved as the profile's, and the browser closed, or given back to the agent that handed it to
 * them; the connection.
 */
export function handleFinishBrowserRoute(request: AuthenticatedRequest): Promise<Result<Connection, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		const credential = $(await finishPersonsTurn(connection));
		return $(await respond({...connection, credential, credentialRejectedAt: null}));
	});
}

/** `DELETE …/connections/:connectionId/browser`: the browser closed, whoever has it, saving what it holds first, as every close does. */
export function handleCloseBrowserRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedProfile(request));
		$(await closeForPerson(connection));
	});
}
