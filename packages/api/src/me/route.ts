import type {Response} from 'express';
import {Err, type Result} from 'ts-results-es';

import {ApiErr, type ApiError, Do, parseSchema} from '@proxy/utils';
import {listLeavingConnectionsWithCredential, listOrgConnectionsWithCredential} from '@proxy/db/connection';
import {listUserOrgs, removeMembership} from '@proxy/db/organization';
import {deleteUser, getUserFromId, setUserScreen, setUserTimeZone} from '@proxy/db/user';
import {type Me, screenBodySchema, timeZoneBodySchema} from '@proxy/contracts/me';

import {unknownPasswordHash} from '../agents/unknown-password';
import {isTimeZone} from '../harness/alert-repeat';
import {clearSessionCookie} from '../auth/session';
import {beforeDisconnectAll} from '../connections/disconnect';
import {log} from '../observability/log';
import type {AuthenticatedRequest} from '../server/middleware/require-auth';
import {sendApiError} from '../server/response';

/** Who is signed in. The web app's guard: 401 means "send them to /login". The organizations they are in are `GET /api/orgs`. */
export function handleMeRoute(request: AuthenticatedRequest): Promise<Result<Me, ApiError>> {
	return Do(async ($) => {
		const user = $(await getUserFromId(request.user.userId));
		if (!user) {
			// The session row points at a deleted user — treat as signed out.
			return $(Err(ApiErr.unauthenticated()));
		}

		const screen = user.screenWidth === null || user.screenHeight === null ? null : {width: user.screenWidth, height: user.screenHeight};
		return {user: {id: user.id, email: user.email, name: user.name, image: user.image, timeZone: user.timeZone, screen}};
	});
}

/** `PUT /api/me/time-zone`: the signed-in person's time zone, an IANA name the server knows, which the agents are told and repeating alerts keep to. */
export function handleSetTimeZoneRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {timeZone} = $(parseSchema(timeZoneBodySchema, request.body));
		if (!isTimeZone(timeZone)) {
			return $(Err(ApiErr.validationError(`Unknown time zone ${timeZone}`)));
		}
		$(await setUserTimeZone(request.user.userId, timeZone));
	});
}

/** `PUT /api/me/screen`: the signed-in person's screen's size, which the browsers of their browser profiles open at. */
export function handleSetScreenRoute(request: AuthenticatedRequest): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const screen = $(parseSchema(screenBodySchema, request.body));
		$(await setUserScreen(request.user.userId, screen));
	});
}

/**
 * Deletes the signed-in person's account. The organizations they own are deleted with everything
 * in them, their other members losing them; they leave the others, their connections there going,
 * but for those shared with every member, which stay, their owner's. Every connection deleted is undone at its provider first, as
 * disconnecting it does (Google's grant revoked, a bank's login removed at Plaid); a provider that
 * can't be reached doesn't stop the deletion, and is logged, as disconnecting logs it. Then the
 * user goes, with their agents, their logins and MCP clients, and the activity log.
 */
function deleteAccount(userId: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		let undone = 0;
		for (const org of $(await listUserOrgs(userId))) {
			const owned = org.role === 'owner';
			const connections = owned ? $(await listOrgConnectionsWithCredential(org.id)) : $(await listLeavingConnectionsWithCredential({orgId: org.id, userId}));
			await beforeDisconnectAll(connections);
			undone += connections.length;
			if (!owned) {
				$(await removeMembership({orgId: org.id, userId, sharedAgentPasswordHash: await unknownPasswordHash()}));
			}
		}
		$(await deleteUser(userId));
		log.info('Deleted an account', {userId, connections: undone});
	});
}

/** `DELETE /api/me` — deletes the account and signs out: the session went with the user, and its cookie goes now. */
export async function handleDeleteMeRoute(request: AuthenticatedRequest, res: Response): Promise<void> {
	const deleted = await deleteAccount(request.user.userId);
	if (deleted.isErr()) {
		sendApiError(res, deleted.error);
		return;
	}
	clearSessionCookie(res);
	res.status(204).end();
}
