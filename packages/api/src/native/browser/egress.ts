import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';
import {getBrowseFromComputer, setBrowseFromComputer} from '@proxy/db/browser-session';
import {type BrowserEgressView, setBrowserEgressBodySchema} from '@proxy/contracts/connections';
import {desktopEgressLinkBodySchema, type EgressLink} from '@proxy/contracts/egress';

import {browserBackend} from '../../backends/backends';
import type {StoredConnectionRow} from '../../connections/managed';
import {log} from '../../observability/log';
import type {AuthenticatedRequest} from '../../server/middleware/require-auth';

/**
 * Browsing from the profile owner's computer (`@proxy/contracts/egress`): a profile set to has its
 * browsers reach the web through the computer of its owner's that the desktop app last attached,
 * so sites see them where they are, not a data centre. The browser backend does it, where it can
 * (hosted Personal Agent Proxy's browser service, with its relay): this server only keeps the
 * profile's setting, asks the backend to start each browser so (sessions.ts), and hands the
 * desktop app the token it attaches with. A server whose backend can't doesn't offer it.
 */

export const EGRESS_NOT_OFFERED = 'Browsing from your computer is not offered on this server.';

/** What the profile's page shows of it: whether it's offered, on, and the owner's computers online. */
export function egressView(connection: StoredConnectionRow): Promise<Result<BrowserEgressView, ApiError>> {
	return Do(async ($) => {
		const on = $(await getBrowseFromComputer(connection.id));
		const egress = (await browserBackend())?.egress;
		if (egress === undefined) {
			return {offered: false, on, computers: []};
		}
		const devices = await egress.devices(connection.ownerUserId);
		// The page shows the rest without them: the relay being out of reach is said where it matters,
		// as a browser is started.
		if (devices.isErr()) {
			log.warn('The computers browsing goes out through could not be asked for', {connectionId: connection.id, kind: devices.error.kind});
			return {offered: true, on, computers: null};
		}
		if (!devices.value.offered) {
			return {offered: false, on, computers: []};
		}
		return {offered: true, on, computers: devices.value.devices.map(({id, name}) => ({id, name}))};
	});
}

/**
 * Sets whether the profile's browsers started from now on browse from its owner's computer; those
 * running go on as they started. Turning it on where it isn't offered is refused; off always works.
 */
export function setEgress(connection: StoredConnectionRow, body: unknown): Promise<Result<BrowserEgressView, ApiError>> {
	return Do(async ($) => {
		const {on} = $(parseSchema(setBrowserEgressBodySchema, body));
		if (on && !$(await egressView(connection)).offered) {
			return $(Err(ApiErr.unavailable(EGRESS_NOT_OFFERED)));
		}
		$(await setBrowseFromComputer(connection.id, on));
		return $(await egressView(connection));
	});
}

/**
 * `POST /api/desktop/egress/link`: the token the desktop app attaches the computer it runs on with,
 * as the person it's signed in as, for whichever of their profiles browse from their computer;
 * `offered: false` where this server's browsers can't go out through one. Asked for by the app's
 * own process with the person's session cookie, with no Origin to check: the answer is all a
 * request comes to, and no other site's page can read it.
 */
export function handleDesktopEgressLinkRoute(request: AuthenticatedRequest): Promise<Result<EgressLink, ApiError>> {
	return Do(async ($) => {
		const {deviceId} = $(parseSchema(desktopEgressLinkBodySchema, request.body));
		const egress = (await browserBackend())?.egress;
		if (egress === undefined) {
			return {offered: false} as const;
		}
		return $(await egress.link({userId: request.user.userId, deviceId}));
	});
}
