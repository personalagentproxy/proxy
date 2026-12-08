import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';
import {createConnection, findAccountConnection} from '@proxy/db/connection';
import {readSiteAddress, WEBSITE_INTEGRATION_ID} from '@proxy/integrations';
import {type BrowserView, type Connection, connectWebsiteBodySchema} from '@proxy/contracts/connections';

import {respond} from '../../connections/connection-response';
import {requireManagedOf, type StoredConnectionRow} from '../../connections/managed';
import {ownership} from '../../connections/ownership';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';
import {requireViewer, type OrgViewer} from '../../utils/user-org';
import {browserOffered, browserView, closeForPerson, finishPersonsTurn, startSignIn} from './sessions';

/**
 * Connecting a website: the connection is made from the site's address first, signed in to by no
 * one yet, and the person then signs in on its page, in a browser shown there, which is how
 * signing in again works too, and where an agent hands them its browser for a step of theirs. A
 * member has one connection a site: a second is refused. Only the connection's owner opens, watches
 * or closes its browser, since the site is signed in to as them, however the connection is shared.
 */

const NOT_OFFERED = 'Websites are not offered here.';

// What agents may do with a new website by default, once it is signed in to: read its pages, and
// click and type on them, short of paying.
const DEFAULTS = ['read', 'act'];

/**
 * A website connection the viewer owns; forbidden for one they only use, or may change as the
 * organization's owner.
 */
export function requireOwnWebsite(viewer: OrgViewer, connectionId: string): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		const row = $(await requireManagedOf(viewer, connectionId, WEBSITE_INTEGRATION_ID));
		if (row.ownerUserId !== viewer.userId) {
			return $(Err(ApiErr.forbidden()));
		}
		return row;
	});
}

// The website connection the request is about (`:connectionId`), the viewer's own, and the viewer.
function requestedWebsite(request: AuthenticatedRequest): Promise<Result<{viewer: OrgViewer; connection: StoredConnectionRow}, ApiError>> {
	return Do(async ($) => {
		const viewer = $(await requireViewer(request));
		return {viewer, connection: $(await requireOwnWebsite(viewer, request.params.connectionId ?? ''))};
	});
}

// The site's host from the address typed, or what is wrong with it.
function readSite(address: string): Result<string, ApiError> {
	const site = readSiteAddress(address);
	if (site.kind === 'invalid') {
		return Err(ApiErr.validationError('Enter a website’s address, such as amazon.com: a site on the internet, over https.'));
	}
	if (site.kind === 'refused') {
		return Err(ApiErr.validationError(`${site.host} isn’t supported yet: payment apps, banks and brokers can’t be connected.`));
	}
	return Ok(site.host);
}

/**
 * `POST /api/orgs/:org/connections/website` with `{url, shared?}`: a new website connection, by the
 * site's host, the person's own or every member's, with no sign-in yet; agents read and act on its
 * pages by default once it has one.
 */
export function handleConnectWebsiteRoute(request: AuthenticatedRequest): Promise<Result<Connection, ApiError>> {
	return Do(async ($) => {
		const {url, shared = false} = $(parseSchema(connectWebsiteBodySchema, request.body));
		const viewer = $(await requireViewer(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		const host = $(readSite(url));
		const already = $(await findAccountConnection(viewer, {integrationId: WEBSITE_INTEGRATION_ID, account: host, providerAccountId: null}));
		if (already?.ownerUserId === viewer.userId) {
			return $(Err(ApiErr.conflict(`You have ${host} connected already. Sign in to it again on its page.`)));
		}
		const row = $(await createConnection({...ownership(viewer, shared), integrationId: WEBSITE_INTEGRATION_ID, account: host, defaults: DEFAULTS}));
		return $(await respond({...row, credential: null}));
	});
}

/** `POST …/connections/:connectionId/browser/sign-in`: a browser open on the site for the person to sign in with, or the one open already. */
export function handleStartSignInRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {viewer, connection} = $(await requestedWebsite(request));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await startSignIn(connection));
	});
}

/** `GET …/connections/:connectionId/browser`: the browser open on the site, if one is: who drives it, for which task and why, and its live view. */
export function handleGetBrowserRoute(request: AuthenticatedRequest): Promise<Result<BrowserView, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedWebsite(request));
		return $(await browserView(connection.id));
	});
}

/**
 * `POST …/connections/:connectionId/browser/done`: the person done with the browser, its sign-in
 * saved as the connection's, and the browser closed, or given back to the agent that handed it to
 * them; the connection, signed in.
 */
export function handleFinishSignInRoute(request: AuthenticatedRequest): Promise<Result<Connection, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedWebsite(request));
		const credential = $(await finishPersonsTurn(connection));
		return $(await respond({...connection, credential, credentialRejectedAt: null}));
	});
}

/** `DELETE …/connections/:connectionId/browser`: the browser closed, a sign-in saving nothing, one an agent had saving its sign-in, as the agent's close does. */
export function handleCloseBrowserRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {connection} = $(await requestedWebsite(request));
		$(await closeForPerson(connection));
	});
}
