import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {findIntegration, type Integration} from '@proxy/integrations';

import type {StoredConnection} from './integration';
import {apiIntegration} from './integrations';

/**
 * The actions a connection's sign-in didn't cover, which no default or agent setting turns on: its
 * module's `unavailableActions`, as Google's consent screen lets a person untick some of what is
 * asked for, so its connections keep what Google granted. Every other integration's sign-in covers
 * all its actions. A connection without a credential, as one moved over from a custom MCP server
 * that had none of the integration's (`take-over-custom.ts`), covers none until it is signed in to.
 */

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

/** The connection's actions its sign-in didn't cover, in the catalog's order. */
export function unavailableActions(connection: StoredConnection): string[] {
	if (needsSignIn(connection)) {
		return findIntegration(connection.integrationId)?.actions.map((action) => action.id) ?? [];
	}
	return apiIntegration(connection.integrationId)?.unavailableActions?.(connection) ?? [];
}

/**
 * The refusal of every action of a connection that has no sign-in: nothing was sent to its
 * service, and only whoever connected it can give it one, on its page (`page`, where the server
 * knows its own address), so trying again won't help. A website before its first sign-in is signed
 * in to first; any other, whose sign-in was turned down or is gone, again.
 */
export function signInNeededError(integration: Integration, connection: {account: string; credential: string | null}, page: string | null): ApiError {
	const how = integration.form === 'website' && connection.credential === null ? 'sign in to it first' : 'sign in again';
	const where = page === null ? '' : `: ${page}`;
	return ApiErr.validationError(
		`${integration.name} (${connection.account}) isn't signed in, so nothing was sent to it. Whoever connected it has to ${how} on its page in Personal Agent Proxy${where}. Trying again won't help until then.`,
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
