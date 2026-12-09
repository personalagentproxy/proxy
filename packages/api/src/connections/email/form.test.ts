import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';

const findAccountConnection = mock();
const createConnection = mock();

mock.module('@proxy/db/connection', () => ({
	findAccountConnection,
	createConnection,
	getConnectionWithCredential: mock(),
	renewConnection: mock(),
	setConnectionSharing: mock(),
	updateConnectionName: mock(),
	updateConnectionTools: mock(),
	updateListedTools: mock(async () => Ok(undefined)),
}));

mock.module('@proxy/db/organization', () => ({getMembership: mock(async () => Ok({role: 'owner'})), listMemberNames: mock(async () => Ok([]))}));

const requireViewer = mock(async () => Ok({orgId: 'org-1', userId: 'user-1', slug: 'org-1', name: 'Workspace', role: 'owner', onboarded: true, experiments: []}));

mock.module('../../utils/user-org', () => ({requireViewer, requireOwner: requireViewer}));

const checkMailbox = mock();

mock.module('./mail-check', () => ({checkMailbox}));

const encryptSecret = mock((plaintext: string): Result<string, ApiError> => Ok(`encrypted:${plaintext}`));

mock.module('../../utils/secret-crypto', () => ({encryptSecret, decryptSecret: (stored: string) => Ok(stored)}));

mock.module('../../utils/env', () => ({env: {}}));

// None of the integrations' modules is needed here: what they declare is the integrations' own.
mock.module('../integrations', () => ({apiIntegration: () => undefined, apiIntegrations: () => []}));

const createdRow = {
	id: 'conn-1',
	integrationId: 'email',
	orgId: 'org-1',
	ownerUserId: 'user-1',
	sharedWithEveryone: false,
	shares: [],
	account: 'alex@gmail.com',
	createdAt: new Date('2026-10-01T00:00:00Z'),
	tools: null,
	name: null,
	defaults: [],
};

const {formConnectRoutes} = await import('../form-connect');
const {EMAIL_FORM} = await import('./form');
const {handleConnect: handleConnectEmailRoute, handleTest: handleTestEmailRoute} = formConnectRoutes('email', EMAIL_FORM);

function makeRequest(body: unknown) {
	return {user: {userId: 'user-1', email: 'alex@gmail.com'}, params: {}, body} as never;
}

beforeEach(() => {
	mock.clearAllMocks();
	findAccountConnection.mockResolvedValue(Ok(null));
	createConnection.mockResolvedValue(Ok(createdRow));
	checkMailbox.mockResolvedValue(Ok(undefined));
});

describe('connecting a mailbox', () => {
	test("signs in with the provider's servers, then stores the encrypted credential", async () => {
		const result = await handleConnectEmailRoute(makeRequest({provider: 'gmail', email: ' Alex@Gmail.com ', password: 'abcd efgh ijkl mnop'}));

		const credential = {imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465, username: 'alex@gmail.com', password: 'abcdefghijklmnop'};
		expect(checkMailbox).toHaveBeenCalledWith(credential);
		expect(createConnection).toHaveBeenCalledWith({
			orgId: 'org-1',
			ownerUserId: 'user-1',
			sharedWithEveryone: false,
			integrationId: 'email',
			account: 'alex@gmail.com',
			providerAccountId: null,
			credential: `encrypted:${JSON.stringify(credential)}`,
			defaults: [],
		});
		expect(findAccountConnection).toHaveBeenCalledWith(expect.objectContaining({orgId: 'org-1'}), {integrationId: 'email', account: 'alex@gmail.com', providerAccountId: null});
		const connection = result.unwrap();
		expect(connection.id).toBe('conn-1');
		expect(connection.defaults).toEqual([]);
	});

	test('takes typed-in servers for another provider, and its password as typed', async () => {
		await handleConnectEmailRoute(
			makeRequest({provider: 'other', email: 'alex@example.com', password: 'pass word', servers: {imapHost: 'Mail.Example.com', smtpHost: 'mail.example.com', smtpPort: 587}}),
		);

		expect(checkMailbox).toHaveBeenCalledWith({imapHost: 'mail.example.com', smtpHost: 'mail.example.com', smtpPort: 587, username: 'alex@example.com', password: 'pass word'});
	});

	test('another provider needs its servers', async () => {
		const result = await handleConnectEmailRoute(makeRequest({provider: 'other', email: 'alex@example.com', password: 'secret'}));

		expect(result.unwrapErr().kind).toBe('validation_error');
		expect(checkMailbox).not.toHaveBeenCalled();
	});

	test('refuses ports other than the mail ports', async () => {
		const result = await handleConnectEmailRoute(
			makeRequest({provider: 'other', email: 'alex@example.com', password: 'secret', servers: {imapHost: 'mail.example.com', smtpHost: 'mail.example.com', smtpPort: 5432}}),
		);

		expect(result.unwrapErr().kind).toBe('parse_error');
	});

	test('refuses a mailbox that is already connected', async () => {
		findAccountConnection.mockResolvedValue(Ok({...createdRow, id: 'conn-0'}));

		const result = await handleConnectEmailRoute(makeRequest({provider: 'gmail', email: 'alex@gmail.com', password: 'secret'}));

		expect(result.unwrapErr().kind).toBe('conflict');
		expect(checkMailbox).not.toHaveBeenCalled();
	});

	test('saves nothing when the mailbox turns the password down', async () => {
		checkMailbox.mockResolvedValue(Err(ApiErr.credentialsRejected()));

		const result = await handleConnectEmailRoute(makeRequest({provider: 'gmail', email: 'alex@gmail.com', password: 'wrong'}));

		expect(result.unwrapErr().kind).toBe('credentials_rejected');
		expect(createConnection).not.toHaveBeenCalled();
	});

	test('saves nothing without an encryption key', async () => {
		encryptSecret.mockReturnValueOnce(Err(ApiErr.internalError(new Error('ENCRYPTION_KEY is not set'))));

		const result = await handleConnectEmailRoute(makeRequest({provider: 'gmail', email: 'alex@gmail.com', password: 'secret'}));

		expect(result.unwrapErr().kind).toBe('internal_error');
		expect(checkMailbox).not.toHaveBeenCalled();
		expect(createConnection).not.toHaveBeenCalled();
	});
});

describe('testing a mailbox', () => {
	test('signs in to the mailbox and saves nothing', async () => {
		const result = await handleTestEmailRoute(makeRequest({provider: 'gmail', email: ' Alex@Gmail.com ', password: 'abcd efgh ijkl mnop'}));

		expect(result.isOk()).toBe(true);
		expect(checkMailbox).toHaveBeenCalledWith({imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465, username: 'alex@gmail.com', password: 'abcdefghijklmnop'});
		expect(createConnection).not.toHaveBeenCalled();
		expect(encryptSecret).not.toHaveBeenCalled();
	});

	test("reports the mailbox's refusal", async () => {
		checkMailbox.mockResolvedValue(Err(ApiErr.credentialsRejected()));

		const result = await handleTestEmailRoute(makeRequest({provider: 'gmail', email: 'alex@gmail.com', password: 'wrong'}));

		expect(result.unwrapErr().kind).toBe('credentials_rejected');
	});

	test('another provider needs its servers', async () => {
		const result = await handleTestEmailRoute(makeRequest({provider: 'other', email: 'alex@example.com', password: 'secret'}));

		expect(result.isErr()).toBe(true);
		expect(checkMailbox).not.toHaveBeenCalled();
	});
});
