import {describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

const warn = mock();

mock.module('../observability/log', () => ({
	log: {debug: mock(), info: mock(), warn, error: mock()},
	serializeError: mock(() => ({})),
}));

// Readable stand-ins for encryption; a credential stored under another key won't decrypt.
mock.module('../utils/secret-crypto', () => ({
	decryptSecret: (stored: string): Result<string, ApiError> => (stored.startsWith('enc:') ? Ok(stored.slice('enc:'.length)) : Err(ApiErr.internalError(new Error('Unreadable secret')))),
}));

// Of the integrations' modules, Google's and Cloudflare's scopes alone.
const {GOOGLE_ACTION_SCOPES} = await import('./google/scopes');
const {CLOUDFLARE_ACTION_SCOPES, CLOUDFLARE_SCOPES} = await import('./cloudflare/scopes');

mock.module('./integrations', () => ({
	apiIntegration: (id: string) => {
		if (id === 'google') {
			return {id, connectors: {}, actionScopes: GOOGLE_ACTION_SCOPES};
		}
		if (id === 'cloudflare') {
			return {id, connectors: {}, actionScopes: CLOUDFLARE_ACTION_SCOPES};
		}
		return undefined;
	},
}));

const ALL_SCOPES = [
	'openid',
	'https://www.googleapis.com/auth/userinfo.email',
	'https://www.googleapis.com/auth/gmail.modify',
	'https://www.googleapis.com/auth/gmail.send',
	'https://www.googleapis.com/auth/calendar.events',
	'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
	'https://www.googleapis.com/auth/calendar.events.freebusy',
	'https://www.googleapis.com/auth/drive',
	'https://www.googleapis.com/auth/contacts',
	'https://www.googleapis.com/auth/contacts.other.readonly',
	'https://www.googleapis.com/auth/tasks',
];

function google(scopes: string[]) {
	const credential = {accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: null, scopes, email: 'alex@example.com'};
	return {id: 'google-1', integrationId: 'google', credential: `enc:${JSON.stringify(credential)}`, credentialRejectedAt: null};
}

describe('unavailableActions', () => {
	test('a Google sign-in that granted every scope covers every action', async () => {
		const {unavailableActions} = await import('./unavailable');

		expect(unavailableActions(google(ALL_SCOPES))).toEqual([]);
	});

	test('a Google sign-in without Drive leaves every files action out', async () => {
		const {unavailableActions} = await import('./unavailable');

		expect(unavailableActions(google(ALL_SCOPES.filter((scope) => !scope.endsWith('/drive'))))).toEqual(['readFiles', 'createFiles', 'editFiles', 'trashFiles']);
	});

	test('a Google sign-in with only gmail.send leaves every Gmail action but Send out', async () => {
		const {unavailableActions} = await import('./unavailable');

		const withoutModify = ALL_SCOPES.filter((scope) => !scope.endsWith('/gmail.modify'));
		expect(unavailableActions(google(withoutModify))).toEqual(['readEmails', 'markEmails', 'flagEmails', 'labelEmails', 'archiveEmails', 'writeEmails', 'trashEmails']);
		expect(unavailableActions(google(withoutModify.filter((scope) => !scope.endsWith('/gmail.send'))))).toContain('sendEmails');
	});

	test('Calendar needs both its scopes, its events and the list of calendars holding them', async () => {
		const {unavailableActions} = await import('./unavailable');
		const events = ['readEvents', 'writeEvents', 'respondEvents', 'inviteGuests'];

		expect(unavailableActions(google(ALL_SCOPES.filter((scope) => !scope.endsWith('/calendar.events'))))).toEqual(events);
		expect(unavailableActions(google(ALL_SCOPES.filter((scope) => !scope.endsWith('/calendar.calendarlist.readonly'))))).toEqual([
			'readEvents',
			'readAvailability',
			'writeEvents',
			'respondEvents',
			'inviteGuests',
		]);
	});

	test('who is free, other contacts and tasks each need a scope of their own', async () => {
		const {unavailableActions} = await import('./unavailable');
		const without = (name: string) => google(ALL_SCOPES.filter((scope) => !scope.endsWith(`/${name}`)));

		expect(unavailableActions(without('calendar.events.freebusy'))).toEqual(['readAvailability']);
		expect(unavailableActions(without('contacts.other.readonly'))).toEqual(['readOtherContacts']);
		expect(unavailableActions(without('tasks'))).toEqual(['readTasks', 'writeTasks']);
	});

	test('a Google sign-in from before Calendar, Contacts and Tasks joined leaves their actions out', async () => {
		const {unavailableActions} = await import('./unavailable');
		const before = ALL_SCOPES.filter((scope) => !/\/(calendar\.|contacts|tasks)/.test(scope));

		expect(unavailableActions(google(before))).toEqual([
			'readEvents',
			'readAvailability',
			'writeEvents',
			'respondEvents',
			'inviteGuests',
			'readContacts',
			'readOtherContacts',
			'writeContacts',
			'readTasks',
			'writeTasks',
		]);
	});

	test('a Google sign-in from before who is free, other contacts and tasks joined leaves only those out, whatever else it granted', async () => {
		const {unavailableActions} = await import('./unavailable');
		const before = [
			...ALL_SCOPES.filter((scope) => !/\/(calendar\.events\.freebusy|contacts\.other\.readonly|tasks)$/.test(scope)),
			'https://www.googleapis.com/auth/documents',
			'https://www.googleapis.com/auth/spreadsheets',
			'https://www.googleapis.com/auth/presentations',
		];

		expect(unavailableActions(google(before))).toEqual(['readAvailability', 'readOtherContacts', 'readTasks', 'writeTasks']);
	});

	test('every other integration covers all its actions, whatever its credential', async () => {
		const {unavailableActions} = await import('./unavailable');

		expect(unavailableActions({id: 'email-1', integrationId: 'email', credential: 'v1.unreadable', credentialRejectedAt: null})).toEqual([]);
		expect(unavailableActions({id: 'vault-1', integrationId: 'vault', credential: null, credentialRejectedAt: null})).toEqual([]);
	});

	test('a sign-in its provider turned down covers no action, its credential kept; the vault is never signed in to', async () => {
		const {findIntegration} = await import('@proxy/integrations');
		const {needsSignIn, unavailableActions} = await import('./unavailable');
		const rejectedAt = new Date('2026-11-01T09:00:00.000Z');
		const mailbox = {id: 'email-1', integrationId: 'email', credential: 'v1.x.y.z', credentialRejectedAt: rejectedAt};

		expect(needsSignIn(mailbox)).toBe(true);
		expect(unavailableActions(mailbox)).toEqual(findIntegration('email')?.actions.map((action) => action.id) ?? []);
		expect(needsSignIn({...mailbox, credentialRejectedAt: null})).toBe(false);
		expect(needsSignIn({id: 'vault-1', integrationId: 'vault', credential: null, credentialRejectedAt: rejectedAt})).toBe(false);
	});

	test("a Google credential that won't decrypt or read covers no action, and is logged", async () => {
		const {findIntegration} = await import('@proxy/integrations');
		const {unavailableActions} = await import('./unavailable');
		const every = findIntegration('google')?.actions.map((action) => action.id);

		for (const credential of ['v1.other-key', 'enc:{"scopes":1}', 'enc:not json', null]) {
			expect(unavailableActions({id: 'google-1', integrationId: 'google', credential, credentialRejectedAt: null})).toEqual(every ?? []);
		}
		expect(warn).toHaveBeenCalledWith('A credential could not be read', {connectionId: 'google-1'});
	});
});

function cloudflare(credential: Record<string, unknown>) {
	return {id: 'cloudflare-1', integrationId: 'cloudflare', credential: `enc:${JSON.stringify(credential)}`, credentialRejectedAt: null};
}

const signIn = (scopes?: string[]) => cloudflare({auth: 'oauth', clientId: 'client-1', accessToken: 'access-1', refreshToken: null, expiresAt: null, ...(scopes ? {scopes} : {})});

describe('Cloudflare', () => {
	test('a sign-in that granted every scope covers all of every action', async () => {
		const {connectionGrant} = await import('./unavailable');

		expect(connectionGrant(signIn(CLOUDFLARE_SCOPES))).toEqual({unavailable: [], notGranted: {}});
	});

	test('a sign-in narrowed on Cloudflare’s page covers its actions, naming the fewer of the products they reach and those they don’t', async () => {
		const {connectionGrant} = await import('./unavailable');
		const narrowed = signIn(CLOUDFLARE_SCOPES.filter((scope) => !['workers-scripts.write', 'd1.read', 'd1.write'].includes(scope)));
		const fewWrites = signIn(CLOUDFLARE_SCOPES.filter((scope) => !scope.endsWith('.write') || ['zone.write', 'dns.write'].includes(scope)));

		expect(connectionGrant(narrowed)).toEqual({
			unavailable: [],
			notGranted: {read: {not: ['D1']}, write: {not: ['Workers Scripts', 'D1']}, delete: {not: ['Workers Scripts', 'D1']}},
		});
		expect(connectionGrant(fewWrites)).toEqual({unavailable: [], notGranted: {write: {only: ['Zone', 'DNS', 'Cache Purge']}, delete: {only: ['Zone', 'DNS']}}});
	});

	test('a sign-in that may only read the accounts, as one made for its server as a custom MCP server, can change and delete nothing', async () => {
		const {connectionGrant} = await import('./unavailable');

		expect(connectionGrant(signIn(['user:read', 'account:read']))).toEqual({
			unavailable: ['write', 'delete'],
			notGranted: {read: {only: ['Accounts']}},
		});
	});

	test('purging the cache alone changes, but deletes nothing', async () => {
		const {unavailableActions} = await import('./unavailable');

		expect(unavailableActions(signIn(['user:read', 'account:read', 'zone.read', 'cache.purge']))).toEqual(['delete']);
	});

	test('a sign-in that kept no scopes covers its actions, what it was granted not known; an API token is the person’s to set', async () => {
		const {connectionGrant} = await import('./unavailable');

		expect(connectionGrant(signIn())).toEqual({unavailable: [], notGranted: null});
		expect(connectionGrant(cloudflare({auth: 'token', token: 'cf-token'}))).toEqual({unavailable: [], notGranted: {}});
	});
});

describe('refuseUnavailable', () => {
	test('refuses turning an unavailable action on, not off or back to the default', async () => {
		const {findIntegration} = await import('@proxy/integrations');
		const {refuseUnavailable} = await import('./unavailable');
		const integration = findIntegration('google');
		if (!integration) {
			throw new Error('No Google integration');
		}

		expect(refuseUnavailable(integration, ['readFiles'], {readFiles: true}).unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message: "Google didn't allow Read files at sign-in. Sign in to Google again to allow it.",
		});
		expect(refuseUnavailable(integration, ['readFiles'], {readFiles: false}).isOk()).toBe(true);
		expect(refuseUnavailable(integration, ['readFiles'], {readFiles: null}).isOk()).toBe(true);
		expect(refuseUnavailable(integration, [], {readFiles: true}).isOk()).toBe(true);
	});
});
