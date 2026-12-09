import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok} from 'ts-results-es';

import {ApiErr} from '@proxy/utils';

const getUserFromId = mock();
const deleteUser = mock();
const setUserTimeZone = mock();
const setUserScreen = mock();
const listUserOrgs = mock();
const removeMembership = mock();
const listOrgConnectionsWithCredential = mock();
const listLeavingConnectionsWithCredential = mock();
const beforeDisconnectAll = mock();
const clearSessionCookie = mock();

mock.module('@proxy/db/user', () => ({
	getUserFromId,
	deleteUser,
	setUserTimeZone,
	setUserScreen,
}));

mock.module('@proxy/db/connection', () => ({listOrgConnectionsWithCredential, listLeavingConnectionsWithCredential}));

mock.module('../connections/disconnect', () => ({beforeDisconnectAll}));

mock.module('../auth/session', () => ({clearSessionCookie}));

mock.module('../observability/log', () => ({
	log: {debug: mock(), info: mock(), warn: mock(), error: mock()},
	serializeError: mock(() => ({})),
}));

mock.module('@proxy/db/organization', () => ({
	listUserOrgs,
	removeMembership,
}));

const user = {
	id: 'user-1',
	email: 'test@example.com',
	name: 'Test User',
	image: 'https://example.com/avatar.png',
	timeZone: 'Europe/Berlin',
	screenWidth: 1512,
	screenHeight: 982,
	emailVerified: new Date('2026-01-01T00:00:00Z'),
};

function makeRequest() {
	return {
		user: {userId: 'user-1', email: 'test@example.com', name: 'Test User'},
	};
}

const mine = {id: 'org-1', slug: 'tests-workspace', name: "Test's Workspace", role: 'owner', onboarded: true, memberCount: 1, invitationCount: 0};

beforeEach(() => {
	mock.clearAllMocks();
	getUserFromId.mockResolvedValue(Ok(user));
	listUserOrgs.mockResolvedValue(Ok([mine]));
	removeMembership.mockResolvedValue(Ok(undefined));
	listOrgConnectionsWithCredential.mockResolvedValue(Ok([]));
	listLeavingConnectionsWithCredential.mockResolvedValue(Ok([]));
	beforeDisconnectAll.mockResolvedValue(undefined);
	deleteUser.mockResolvedValue(Ok(undefined));
});

describe('handleMeRoute', () => {
	test('returns the signed-in user, only the public fields', async () => {
		const {handleMeRoute} = await import('./route');
		const result = await handleMeRoute(makeRequest() as never);

		expect(result.unwrap()).toEqual({
			user: {
				id: 'user-1',
				email: 'test@example.com',
				name: 'Test User',
				image: 'https://example.com/avatar.png',
				timeZone: 'Europe/Berlin',
				screen: {width: 1512, height: 982},
			},
		});
		expect(getUserFromId).toHaveBeenCalledWith('user-1');
	});

	test('says no screen where none was set', async () => {
		getUserFromId.mockResolvedValue(Ok({...user, screenWidth: null, screenHeight: null}));
		const {handleMeRoute} = await import('./route');
		expect((await handleMeRoute(makeRequest() as never)).unwrap().user.screen).toBeNull();
	});

	test('returns unauthenticated when the session user no longer exists', async () => {
		getUserFromId.mockResolvedValue(Ok(null));

		const {handleMeRoute} = await import('./route');
		const result = await handleMeRoute(makeRequest() as never);

		expect(result.unwrapErr().kind).toBe('unauthenticated');
	});

	test('propagates db errors', async () => {
		getUserFromId.mockResolvedValue(Err(ApiErr.dbError(new Error('boom'))));

		const {handleMeRoute} = await import('./route');
		const result = await handleMeRoute(makeRequest() as never);

		expect(result.unwrapErr().kind).toBe('db_error');
	});
});

describe('handleSetScreenRoute', () => {
	test('sets a desktop’s screen', async () => {
		setUserScreen.mockResolvedValue(Ok(undefined));
		const {handleSetScreenRoute} = await import('./route');
		const result = await handleSetScreenRoute({...makeRequest(), body: {width: 1920, height: 1080}} as never);
		expect(result.isOk()).toBe(true);
		expect(setUserScreen).toHaveBeenCalledWith('user-1', {width: 1920, height: 1080});
	});

	test('refuses a phone’s, and what is no size', async () => {
		const {handleSetScreenRoute} = await import('./route');
		for (const body of [{width: 390, height: 844}, {width: 1920.5, height: 1080}, {width: 1920}]) {
			expect((await handleSetScreenRoute({...makeRequest(), body} as never)).unwrapErr().kind).toBe('parse_error');
		}
		expect(setUserScreen).not.toHaveBeenCalled();
	});
});

function makeRes() {
	const res = {status: mock(), end: mock(), json: mock()};
	res.status.mockReturnValue(res);
	return res;
}

describe('handleDeleteMeRoute', () => {
	const google = {id: 'conn-1', integrationId: 'google', credential: 'enc:google'};
	const bank = {id: 'conn-2', integrationId: 'plaid', credential: 'enc:plaid'};

	test('undoes every connection of an organization they own at its provider, then deletes the user, and signs out', async () => {
		listOrgConnectionsWithCredential.mockResolvedValue(Ok([google, bank]));
		const order: string[] = [];
		beforeDisconnectAll.mockImplementation(async (connections: Array<{id: string}>) => {
			order.push(...connections.map((connection) => connection.id));
		});
		deleteUser.mockImplementation(async () => {
			order.push('user');
			return Ok(undefined);
		});
		const {handleDeleteMeRoute} = await import('./route');
		const res = makeRes();
		await handleDeleteMeRoute(makeRequest() as never, res as never);

		expect(listOrgConnectionsWithCredential).toHaveBeenCalledWith('org-1');
		expect(removeMembership).not.toHaveBeenCalled();
		expect(order).toEqual(['conn-1', 'conn-2', 'user']);
		expect(deleteUser).toHaveBeenCalledWith('user-1');
		expect(clearSessionCookie).toHaveBeenCalledWith(res);
		expect(res.status).toHaveBeenCalledWith(204);
	});

	test('leaves an organization someone else owns, its connections untouched', async () => {
		listUserOrgs.mockResolvedValue(Ok([mine, {id: 'org-2', slug: 'acme', name: 'Acme', role: 'member', onboarded: true, memberCount: 2, invitationCount: 0}]));
		const {handleDeleteMeRoute} = await import('./route');
		await handleDeleteMeRoute(makeRequest() as never, makeRes() as never);

		expect(listOrgConnectionsWithCredential).toHaveBeenCalledTimes(1);
		expect(listOrgConnectionsWithCredential).toHaveBeenCalledWith('org-1');
		expect(removeMembership).toHaveBeenCalledWith({orgId: 'org-2', userId: 'user-1', sharedAgentPasswordHash: expect.any(String)});
		expect(deleteUser).toHaveBeenCalledWith('user-1');
	});

	test('deletes an organization they own with others in it, every connection there undone first', async () => {
		listUserOrgs.mockResolvedValue(Ok([{id: 'org-2', slug: 'acme', name: 'Acme', role: 'owner', onboarded: true, memberCount: 2, invitationCount: 0}]));
		listOrgConnectionsWithCredential.mockResolvedValue(Ok([google, bank]));
		const {handleDeleteMeRoute} = await import('./route');
		const res = makeRes();
		await handleDeleteMeRoute(makeRequest() as never, res as never);

		expect(beforeDisconnectAll).toHaveBeenCalledWith([google, bank]);
		expect(removeMembership).not.toHaveBeenCalled();
		expect(deleteUser).toHaveBeenCalledWith('user-1');
		expect(res.status).toHaveBeenCalledWith(204);
	});

	test('a failed deletion keeps the person signed in, saying so', async () => {
		deleteUser.mockResolvedValue(Err(ApiErr.dbError(new Error('down'))));
		const {handleDeleteMeRoute} = await import('./route');
		const res = makeRes();
		await handleDeleteMeRoute(makeRequest() as never, res as never);

		expect(clearSessionCookie).not.toHaveBeenCalled();
		expect(res.status).toHaveBeenCalledWith(500);
	});

	test('a user in no organization is still deleted', async () => {
		listUserOrgs.mockResolvedValue(Ok([]));
		const {handleDeleteMeRoute} = await import('./route');
		await handleDeleteMeRoute(makeRequest() as never, makeRes() as never);

		expect(listOrgConnectionsWithCredential).not.toHaveBeenCalled();
		expect(deleteUser).toHaveBeenCalledWith('user-1');
	});
});

describe('handleSetTimeZoneRoute', () => {
	test('sets a time zone the server knows, and refuses one it doesn’t', async () => {
		const {handleSetTimeZoneRoute} = await import('./route');
		setUserTimeZone.mockResolvedValue(Ok(undefined));
		(await handleSetTimeZoneRoute({...makeRequest(), body: {timeZone: 'America/New_York'}} as never)).unwrap();
		expect(setUserTimeZone).toHaveBeenCalledWith('user-1', 'America/New_York');

		setUserTimeZone.mockClear();
		expect((await handleSetTimeZoneRoute({...makeRequest(), body: {timeZone: 'Mars/Olympus'}} as never)).unwrapErr().kind).toBe('validation_error');
		expect((await handleSetTimeZoneRoute({...makeRequest(), body: {}} as never)).isErr()).toBe(true);
		expect(setUserTimeZone).not.toHaveBeenCalled();
	});
});
