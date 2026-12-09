import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok} from 'ts-results-es';

import {findCollection, findIntegration, type Collection} from '@proxy/integrations';
import type {MemberAlertRow} from '@proxy/db/alerts';
mock.module('../../utils/env', () => ({env: {APP_URL: 'https://app.example.test'}}));

const getOrgSlug = mock();
mock.module('@proxy/db/chat', () => ({getOrgSlug}));

const listMemberAlerts = mock();
const deleteAlert = mock();
mock.module('@proxy/db/alerts', () => ({listMemberAlerts, deleteAlert}));

function collection(id: string): Collection {
	const integration = findIntegration('chat');
	const found = integration && findCollection(integration, id);
	if (!found) {
		throw new Error(`No ${id} collection`);
	}
	return found;
}

const connection = {
	id: 'chat-1',
	integrationId: 'chat',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'Acme',
	createdAt: new Date(),
	tools: null,
	name: null,
	defaults: [],
	credentialRejectedAt: null,
	credential: null,
};
const alerts = {connection, collection: collection('alerts')};
const all = {search: null, page: null, filter: null, parent: null};

const at = (minute: number) => new Date(Date.UTC(2026, 9, 21, 10, minute));

beforeEach(() => {
	mock.clearAllMocks();
	getOrgSlug.mockResolvedValue(Ok('acme'));
});

describe('the Chat connection', () => {
	test('has the alerts alone, to read and cancel', () => {
		const integration = findIntegration('chat');
		expect(integration?.collections.map((one) => one.id)).toEqual(['alerts']);
		expect(integration?.actions.map((action) => action.id)).toEqual(['readAlerts', 'cancelAlerts']);
	});
});

describe('the Chat connection’s alerts', () => {
	const look = {nose: 0.5, noseOut: 0.3, eye: 25, eyeTheta: 50, eyeLat: 8, eyes: 2 as const};
	const alert: MemberAlertRow = {
		id: 'alert-1',
		orgId: 'org-1',
		userId: 'user-1',
		chatId: 'chat-1',
		title: 'Morning check',
		brief: 'See whether Dana moved the review.',
		at: at(30),
		nextAt: at(30),
		every: null,
		timeZone: null,
		collectionId: null,
		connectionIds: [],
		terms: [],
		lastMatchedAt: null,
		createdAt: at(0),
		persona: {id: 'persona-1', name: 'Finance', look, color: 'teal', harness: 'proxy', chatModel: 'claude', ownerUserId: null, createdById: null, createdAt: at(0)},
	};
	const record = {
		id: 'alert-1',
		values: {title: 'Morning check', comes: 'due 2026-10-21T10:30:00.000Z', note: 'See whether Dana moved the review.', agent: 'Finance'},
		updatedAt: at(0).toISOString(),
		url: 'https://app.example.test/acme/chat/persona-1',
	};

	beforeEach(() => {
		listMemberAlerts.mockResolvedValue(Ok([alert]));
	});

	test('are every one the member has, each with when it comes, its note and the agent whose chat it comes back to, by that chat’s page', async () => {
		const {alertsConnector} = await import('./connector');

		expect((await alertsConnector.list(alerts, all)).unwrap()).toEqual({records: [record], nextPage: null});
		expect(listMemberAlerts).toHaveBeenCalledWith('org-1', 'user-1');
		expect((await alertsConnector.get(alerts, 'alert-1')).unwrap()).toEqual(record);
		expect((await alertsConnector.get(alerts, 'alert-9')).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'record'});
		expect((await alertsConnector.list(alerts, {...all, page: '2'})).unwrapErr().kind).toBe('validation_error');

		listMemberAlerts.mockResolvedValue(Ok([]));
		expect((await alertsConnector.list(alerts, all)).unwrap()).toEqual({records: [], nextPage: null});
	});

	test('are cancelled as the member’s, whichever chat one was set in', async () => {
		const {alertsConnector} = await import('./connector');
		deleteAlert.mockResolvedValue(Ok(true));

		expect((await alertsConnector.remove(alerts, 'alert-1')).isOk()).toBe(true);
		expect(deleteAlert).toHaveBeenCalledWith('alert-1', {orgId: 'org-1', userId: 'user-1'});

		deleteAlert.mockResolvedValue(Ok(false));
		expect((await alertsConnector.remove(alerts, 'alert-9')).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'record'});
	});
});
