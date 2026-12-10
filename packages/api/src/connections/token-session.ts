import {Err, type Result} from 'ts-results-es';
import type {z} from 'zod';

import {ApiErr, type ApiError, Do, requirePresent} from '@proxy/utils';
import {refreshConnectionCredential} from '@proxy/db/connection';

import {noteRejectedSignIn} from './rejected-sign-in';
import {encryptSecret} from '../utils/secret-crypto';
import {readStoredJson} from '../utils/stored-json';

/**
 * A connection's OAuth tokens, kept fresh: read from the encrypted credential, refreshed as they
 * run out, one refresh at a time per connection across servers, with the connection locked. Under
 * the lock, the credential is read again: a call earlier in the same request, or another server,
 * may have refreshed it already, and a refresh token is used only once. The MCP integrations use it; what a credential holds and how it is refreshed is the
 * provider's.
 */

type StoredConnection = {id: string; credential: string | null};

/** How one provider's credential is read and refreshed. */
export type TokenRefresher<C> = {
	// What the decrypted credential holds.
	schema: z.ZodType<C>;
	isExpiring: (credential: C) => boolean;
	// New tokens; turned down once the provider revoked the sign-in.
	refresh: (credential: C) => Promise<Result<C, ApiError>>;
};

// The credential as stored, encrypted, beside what it holds.
type Session<C> = {stored: string; credential: C};

// Refreshes under way on this server, by connection and the credential they replace, so requests
// running at once share one rather than each holding a database connection while waiting for the
// lock. Each holds the new credential as stored, which every request sharing it reads for itself.
const renewing = new Map<string, Promise<Result<string, ApiError>>>();

function readSession<C>(refresher: TokenRefresher<C>, stored: string | null): Result<Session<C>, ApiError> {
	return Do<Session<C>, ApiError>(($) => {
		// One moved over from a custom MCP server without a sign-in has none until it is signed in to.
		const present = $(requirePresent(stored, ApiErr.credentialsRejected()));
		return {stored: present, credential: $(readStoredJson(present, refresher.schema))};
	});
}

// New tokens, saved with the connection locked. Tokens saved since the credential was read are
// used instead, and refreshed only when they too are running out.
function refresh<C>(refresher: TokenRefresher<C>, connectionId: string, session: Session<C>): Promise<Result<string, ApiError>> {
	return refreshConnectionCredential(connectionId, (stored) =>
		Do(async ($) => {
			const latest = $(readSession(refresher, stored));
			if (latest.stored !== session.stored && !refresher.isExpiring(latest.credential)) {
				return latest.stored;
			}
			const refreshed = $(await refresher.refresh(latest.credential));
			return $(encryptSecret(JSON.stringify(refreshed)));
		}),
	);
}

// The refresh replacing this credential, started unless one already is.
function sharedRefresh<C>(refresher: TokenRefresher<C>, connectionId: string, session: Session<C>): Promise<Result<string, ApiError>> {
	const key = `${connectionId}:${session.stored}`;
	const running = renewing.get(key);
	if (running) {
		return running;
	}
	const renewal = refresh(refresher, connectionId, session).finally(() => renewing.delete(key));
	renewing.set(key, renewal);
	return renewal;
}

async function renew<C>(refresher: TokenRefresher<C>, connectionId: string, session: Session<C>): Promise<Result<Session<C>, ApiError>> {
	const stored = await sharedRefresh(refresher, connectionId, session);
	return stored.andThen((renewed) => readSession(refresher, renewed));
}

/** How a credential is kept fresh through one call: whether it is running out, and new tokens for it. */
export type Freshening<C> = {isExpiring: (credential: C) => boolean; refresh: (credential: C) => Promise<Result<C, ApiError>>};

/**
 * Makes a call with a credential: refreshed first when it is running out, and when the provider
 * turns it down anyway, refreshed and sent once more, or sent once more as it is where it can't be
 * refreshed, a key or a sign-in without a refresh token, since a turn-down that doesn't repeat was
 * a blip. The policy alone, for whoever keeps the tokens: a connection's (`callWithToken`), or a
 * custom MCP connection being moved over, which keeps them under a lock (`take-over-custom.ts`).
 */
export function callWithRefresh<C extends object, T>(fresh: Freshening<C>, credential: C, call: (credential: C) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		const current = fresh.isExpiring(credential) ? $(await fresh.refresh(credential)) : credential;
		const first = await call(current);
		if (first.isOk() || first.error.kind !== 'credentials_rejected') {
			return $(first);
		}
		if (current !== credential) {
			return $(Err(first.error));
		}

		const renewed = 'refreshToken' in current && current.refreshToken ? $(await fresh.refresh(current)) : current;
		return $(await call(renewed));
	});
}

/**
 * A connection's credential, refreshed first when it is running out, the new tokens saved on the
 * connection: for a call that can't be made twice, as one streaming a body through can't, so
 * nothing is retried when the provider turns it down.
 */
export function freshCredential<C>(refresher: TokenRefresher<C>, connection: StoredConnection): Promise<Result<C, ApiError>> {
	return Do(async ($) => {
		const read = $(readSession(refresher, connection.credential));
		if (!refresher.isExpiring(read.credential)) {
			return read.credential;
		}
		return $(await renew(refresher, connection.id, read)).credential;
	});
}

/**
 * Makes a call with a connection's credential, kept fresh as `callWithRefresh` does, the new tokens
 * saved on the connection. A connection the provider won't refresh any more, or turns down again,
 * is `credentials_rejected`, noted on it as needing signing in to again.
 */
export function callWithToken<C extends object, T>(refresher: TokenRefresher<C>, connection: StoredConnection, call: (credential: C) => Promise<Result<T, ApiError>>): Promise<Result<T, ApiError>> {
	return Do(async ($) => {
		// The credential last used, a refreshed one where it was, which is the one turned down.
		let used = $(readSession(refresher, connection.credential));
		const fresh: Freshening<C> = {
			isExpiring: refresher.isExpiring,
			// `callWithRefresh` refreshes only the credential it was given, the one read.
			refresh: async () => {
				const renewed = await renew(refresher, connection.id, used);
				if (renewed.isOk()) {
					used = renewed.value;
				}
				return renewed.map((session) => session.credential);
			},
		};
		const answer = await callWithRefresh(fresh, used.credential, call);
		return $(await noteRejectedSignIn(connection, used.stored, answer));
	});
}
