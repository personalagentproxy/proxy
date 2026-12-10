import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError} from '@proxy/utils';
import {findIntegration, type Integration} from '@proxy/integrations';
import type {PartsReached} from '@proxy/contracts/connections';

import {log, serializeError} from '../observability/log';
import {readStoredJson} from '../utils/stored-json';
import type {StoredConnection} from './integration';
import {apiIntegration} from './integrations';

/** What a connection's sign-in didn't grant, from the scopes its credential keeps and its integration's `actionScopes`. */

/**
 * Whether the connection needs signing in to: it has no sign-in at all, as one moved over from a
 * custom MCP server may not, or its provider turned the one it has down. The vault is never
 * signed in to.
 */
export function needsSignIn(connection: StoredConnection): boolean {
	if (findIntegration(connection.integrationId)?.native) {
		return false;
	}
	return connection.credential === null || connection.credentialRejectedAt !== null;
}

// An API key (`auth: 'token'`) keeps no scopes: it allows whatever it was made with.
const grantSchema = z.object({auth: z.string().optional(), scopes: z.array(z.string()).optional()});

/** What a connection's sign-in didn't grant, read once from its credential. */
export type ConnectionGrant = {
	// The actions it covers nothing of, in the catalog's order.
	unavailable: string[];
	// What the other actions reach, where only in part: `{"write": {"only": ["DNS"]}}`; null where
	// what a sign-in granted wasn't kept, so it may need signing in again.
	notGranted: Record<string, PartsReached> | null;
};

/** What the connection's sign-in didn't grant; nothing is covered by a credential that can't be read, as after a change of `ENCRYPTION_KEY`. */
export function connectionGrant(connection: StoredConnection): ConnectionGrant {
	const actionIds = findIntegration(connection.integrationId)?.actions.map((action) => action.id) ?? [];
	if (needsSignIn(connection)) {
		return {unavailable: actionIds, notGranted: {}};
	}
	const actionScopes = apiIntegration(connection.integrationId)?.actionScopes;
	if (!actionScopes || connection.credential === null) {
		return {unavailable: [], notGranted: {}};
	}
	const grant = readStoredJson(connection.credential, grantSchema);
	if (grant.isErr()) {
		log.warn('A credential could not be read', {connectionId: connection.id, ...('cause' in grant.error ? serializeError(grant.error.cause) : {})});
		return {unavailable: actionIds, notGranted: {}};
	}
	const {auth, scopes} = grant.value;
	if (scopes === undefined) {
		return {unavailable: [], notGranted: auth === 'token' ? {} : null};
	}
	const allows = (ways: string[][]) => ways.some((way) => way.every((scope) => scopes.includes(scope)));
	const unavailable: string[] = [];
	const notGranted: Record<string, PartsReached> = {};
	for (const actionId of actionIds) {
		const parts = actionScopes[actionId] ?? {};
		const missing = Object.keys(parts).filter((part) => !allows(parts[part] ?? []));
		const reached = Object.keys(parts).filter((part) => !missing.includes(part));
		if (missing.length === Object.keys(parts).length) {
			unavailable.push(actionId);
			continue;
		}
		if (missing.length > 0) {
			notGranted[actionId] = reached.length < missing.length ? {only: reached} : {not: missing};
		}
	}
	return {unavailable, notGranted};
}

/** The connection's actions its sign-in didn't cover, in the catalog's order. */
export function unavailableActions(connection: StoredConnection): string[] {
	return connectionGrant(connection).unavailable;
}

/**
 * The refusal of every action of a connection that has no sign-in: nothing was sent to its
 * service, and only whoever connected it can give it one again, on its page (`page`, where the
 * server knows its own address), so trying again won't help.
 */
export function signInNeededError(integration: Integration, account: string, page: string | null): ApiError {
	const where = page === null ? '' : `: ${page}`;
	return ApiErr.validationError(
		`${integration.name} (${account}) isn't signed in, so nothing was sent to it. Whoever connected it has to sign in again on its page in Personal Agent Proxy${where}. Trying again won't help until then.`,
	);
}

/** The refusal of an action the sign-in didn't cover, saying how to allow it. */
export function unavailableError(integration: Integration, actionId: string): ApiError {
	const label = integration.actions.find((action) => action.id === actionId)?.label ?? actionId;
	return ApiErr.validationError(`${integration.name} didn't allow ${label} at sign-in. Sign in to ${integration.name} again to allow it.`);
}

/** Refuses turning on an action the sign-in didn't cover; turning one off, or back to the default, is fine. */
export function refuseUnavailable(integration: Integration, unavailable: string[], actions: Record<string, boolean | null>): Result<void, ApiError> {
	const turnedOn = Object.keys(actions).find((id) => actions[id] === true && unavailable.includes(id));
	if (turnedOn !== undefined) {
		return Err(unavailableError(integration, turnedOn));
	}
	return Ok(undefined);
}
