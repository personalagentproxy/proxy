import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError} from '@proxy/utils';

import type {TokenRefresher} from './token-session';

// The connection's row, refreshed one at a time as its lock has it: each refresh is given the
// credential as the one before left it, and what it answers is saved.
const row = {credential: null as string | null};
let lock: Promise<unknown> = Promise.resolve();
const refreshConnectionCredential = mock((_connectionId: string, refresh: (credential: string | null) => Promise<Result<string, ApiError>>) => {
	const refreshed = lock.then(async () => {
		const answer = await refresh(row.credential);
		row.credential = answer.unwrapOr(row.credential);
		return answer;
	});
	lock = refreshed;
	return refreshed;
});

const markCredentialRejected = mock(async () => Ok(true));
mock.module('@proxy/db/connection', () => ({markCredentialRejected, refreshConnectionCredential}));

mock.module('../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

const credentialSchema = z.object({accessToken: z.string(), refreshToken: z.string().nullable(), expiring: z.boolean()});

type Credential = z.infer<typeof credentialSchema>;

const refresh = mock<(credential: Credential) => Promise<Result<Credential, ApiError>>>();

const REFRESHER: TokenRefresher<Credential> = {schema: credentialSchema, isExpiring: (credential) => credential.expiring, refresh};

const call = mock<(credential: Credential) => Promise<Result<string, ApiError>>>();

const fresh: Credential = {accessToken: 'access-2', refreshToken: 'refresh-2', expiring: false};

function stored(credential: Credential): string {
	return `enc:${JSON.stringify(credential)}`;
}

// A connection as a request read it, saved as it is unless `saved` says another server saved its own since.
function connectionWith(expiring: boolean, refreshToken: string | null = 'refresh-1', saved?: Credential) {
	const credential = stored({accessToken: 'access-1', refreshToken, expiring});
	row.credential = saved ? stored(saved) : credential;
	return {id: 'conn-1', credential};
}

function tokensCalledWith(): string[] {
	return call.mock.calls.map(([credential]) => credential.accessToken);
}

beforeEach(() => {
	mock.clearAllMocks();
	refresh.mockResolvedValue(Ok(fresh));
	call.mockResolvedValue(Ok('answer'));
});

describe('callWithToken', () => {
	test('calls with the stored credential while it lasts', async () => {
		const {callWithToken} = await import('./token-session');
		const text = (await callWithToken(REFRESHER, connectionWith(false), call)).unwrap();

		expect(text).toBe('answer');
		expect(tokensCalledWith()).toEqual(['access-1']);
		expect(refreshConnectionCredential).not.toHaveBeenCalled();
	});

	test('refreshes a credential about to run out, and saves the new one', async () => {
		const {callWithToken} = await import('./token-session');
		await callWithToken(REFRESHER, connectionWith(true), call);

		expect(tokensCalledWith()).toEqual(['access-2']);
		expect(row.credential).toBe(stored(fresh));
	});

	test('calls at once on a running-out credential share one refresh', async () => {
		const {callWithToken} = await import('./token-session');
		const connection = connectionWith(true);
		await Promise.all([callWithToken(REFRESHER, connection, call), callWithToken(REFRESHER, connection, call)]);

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refreshConnectionCredential).toHaveBeenCalledTimes(1);
		expect(tokensCalledWith()).toEqual(['access-2', 'access-2']);
	});

	test('a second call in the same request uses the tokens the first one saved, without refreshing again', async () => {
		const {callWithToken} = await import('./token-session');
		const connection = connectionWith(true);
		await callWithToken(REFRESHER, connection, call);
		await callWithToken(REFRESHER, connection, call);

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(tokensCalledWith()).toEqual(['access-2', 'access-2']);
	});

	test('uses the tokens another server saved since, without refreshing with the refresh token they replaced', async () => {
		const {callWithToken} = await import('./token-session');
		await callWithToken(REFRESHER, connectionWith(true, 'refresh-1', fresh), call);

		expect(refresh).not.toHaveBeenCalled();
		expect(tokensCalledWith()).toEqual(['access-2']);
	});

	test('refreshes the tokens saved since when they are running out too', async () => {
		const {callWithToken} = await import('./token-session');
		await callWithToken(REFRESHER, connectionWith(true, 'refresh-1', {accessToken: 'access-3', refreshToken: 'refresh-3', expiring: true}), call);

		expect(refresh.mock.calls.map(([credential]) => credential.accessToken)).toEqual(['access-3']);
		expect(row.credential).toBe(stored(fresh));
	});

	test('refreshes once when the provider turns the credential down, then gives up', async () => {
		call.mockResolvedValueOnce(Err(ApiErr.credentialsRejected()));
		const {callWithToken} = await import('./token-session');
		expect((await callWithToken(REFRESHER, connectionWith(false), call)).unwrap()).toBe('answer');
		expect(tokensCalledWith()).toEqual(['access-1', 'access-2']);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(markCredentialRejected).not.toHaveBeenCalled();

		mock.clearAllMocks();
		call.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		expect((await callWithToken(REFRESHER, connectionWith(false), call)).unwrapErr().kind).toBe('credentials_rejected');
		expect(tokensCalledWith()).toEqual(['access-1', 'access-2']);
		expect(refresh).toHaveBeenCalledTimes(1);
		// Noted with the refreshed credential, the one turned down, so a sign-in since isn't marked.
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'conn-1', credential: stored(fresh)});
	});

	test('does not refresh again when a just-refreshed credential is turned down', async () => {
		call.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		const {callWithToken} = await import('./token-session');
		expect((await callWithToken(REFRESHER, connectionWith(true), call)).unwrapErr().kind).toBe('credentials_rejected');

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(tokensCalledWith()).toEqual(['access-2']);
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'conn-1', credential: stored(fresh)});
	});

	test('a credential without a refresh token the provider turns down is sent once more as it is, and noted only when turned down again', async () => {
		call.mockResolvedValueOnce(Err(ApiErr.credentialsRejected()));
		const {callWithToken} = await import('./token-session');
		expect((await callWithToken(REFRESHER, connectionWith(false, null), call)).unwrap()).toBe('answer');
		expect(tokensCalledWith()).toEqual(['access-1', 'access-1']);
		expect(markCredentialRejected).not.toHaveBeenCalled();

		mock.clearAllMocks();
		call.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		const connection = connectionWith(false, null);
		expect((await callWithToken(REFRESHER, connection, call)).unwrapErr().kind).toBe('credentials_rejected');
		expect(tokensCalledWith()).toEqual(['access-1', 'access-1']);
		expect(refresh).not.toHaveBeenCalled();
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'conn-1', credential: connection.credential});
	});

	test('a refresh that fails is the answer, without a call', async () => {
		refresh.mockResolvedValue(Err(ApiErr.credentialsRejected()));
		const {callWithToken} = await import('./token-session');
		const connection = connectionWith(true);
		const result = await callWithToken(REFRESHER, connection, call);

		expect(result.unwrapErr().kind).toBe('credentials_rejected');
		expect(call).not.toHaveBeenCalled();
		// The credential is kept, only noted as turned down.
		expect(row.credential).toBe(connection.credential);
		expect(markCredentialRejected).toHaveBeenCalledWith({connectionId: 'conn-1', credential: connection.credential});
	});

	test('a connection without a credential has to be signed in to', async () => {
		const {callWithToken} = await import('./token-session');
		const result = await callWithToken(REFRESHER, {id: 'conn-1', credential: null}, call);

		expect(result.unwrapErr().kind).toBe('credentials_rejected');
		expect(call).not.toHaveBeenCalled();
	});
});
