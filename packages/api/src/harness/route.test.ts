import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok} from 'ts-results-es';

import {ApiErr} from '@proxy/utils';
import {ATTACHMENT_MARK} from '@proxy/utils/harness';

import type {HarnessBackend} from '@proxy/backends/harness/backend';
import {fakeHarness} from '@proxy/backends/harness/fake';
import type {ChatRow, EntryRow, ThreadRow} from '@proxy/db/harness';

import type {HarnessRegistry} from '../backends/harness';
import type {ChatFiles} from './attachments';
import {type FakeStore, fakeStore} from './fake-store';

const viewer = {orgId: 'org-1', userId: 'user-1', slug: 'acme', name: 'Acme', role: 'member' as 'member' | 'owner', onboarded: true, experiments: ['openrouter']};
const requireViewer = mock(async () => Ok(viewer));
mock.module('../utils/user-org', () => ({requireViewer}));

const getBuiltInAgent = mock(async () => Ok({id: 'login-1'}));
mock.module('./built-in-agent', () => ({getBuiltInAgent}));

const now = new Date('2026-10-21T10:00:00Z');
const look = {nose: 0.48, noseOut: 0.35, eye: 27, eyeTheta: 55, eyeLat: 8, eyes: 2 as const};
const persona = {id: 'persona-1', name: 'Finance', look, color: 'blue', harness: 'proxy', chatModel: 'claude', ownerUserId: 'user-1', createdById: 'user-1', createdAt: now};
const personaResponse = {
	id: 'persona-1',
	name: 'Finance',
	look,
	color: 'blue' as const,
	harness: 'proxy',
	chatModel: 'claude',
	shared: false,
	mayChange: true,
	lastMessage: null,
	draft: null,
	createdAt: '2026-10-21T10:00:00.000Z',
};

// The harnesses the server has, unless a test says otherwise: the loop over OpenRouter, with its
// two models, which the viewer's organization is offered with the `openrouter` experiment, and
// the Claude Agent SDK's, with its three.
const proxy: HarnessBackend = {
	...fakeHarness('proxy'),
	label: 'OpenRouter',
	models: [
		{id: 'claude', label: 'Claude Sonnet 5.5'},
		{id: 'glm', label: 'GLM 5.3'},
	],
};
const sdk: HarnessBackend = {
	...fakeHarness('claude-agent-sdk'),
	label: 'Claude',
	models: [
		{id: 'sonnet', label: 'Claude Sonnet 5.5'},
		{id: 'opus', label: 'Claude Opus 5.5'},
		{id: 'fable', label: 'Claude Fable 5.2'},
	],
};
let registry: HarnessRegistry = {proxy, claudeAgentSdk: sdk};
const offered = [
	{id: 'claude-agent-sdk', label: 'Claude', models: sdk.models},
	{id: 'proxy', label: 'OpenRouter', models: proxy.models},
];
// The viewer's chat with the persona.
const chat: ThreadRow = {
	id: 'chat-1',
	orgId: 'org-1',
	agentId: 'login-1',
	personaId: 'persona-1',
	userId: 'user-1',
	subAgentOfId: null,
	parentCallId: null,
	title: null,
	taskId: null,
	harness: null,
	harnessSession: null,
	createdAt: now,
};

function request(params: Record<string, string> = {}, body: unknown = undefined) {
	return {user: {userId: 'user-1', email: 'a@example.com'}, params, body} as never;
}

let store: FakeStore;
let routes: ReturnType<typeof import('./route').chatRoutes>;

// A file as the log keeps it once attached, and as the page shows it.
const attached = {connectionId: 'drive-1', fileId: 'file-1', version: 'v1', name: 'pricing.md', type: 'text/markdown', size: 42, text: '# Pricing', cut: false};
const shownAttachment = {connectionId: 'drive-1', fileId: 'file-1', version: 'v1', name: 'pricing.md', type: 'text/markdown', size: 42, shown: false, gone: false};

// Where a chat's files are kept, as the routes are given it: a drive that has the one file.
const files = {
	upload: mock<ChatFiles['upload']>(async () => Ok(shownAttachment)),
	discard: mock<ChatFiles['discard']>(async () => Ok(undefined)),
	resolve: mock<ChatFiles['resolve']>(async (_viewer, refs) => (refs.every((ref) => ref.fileId === 'file-1') ? Ok(refs.map(() => attached)) : Err(ApiErr.notFound('file', 'file-2')))),
	shown: mock<ChatFiles['shown']>(() => shownAttachment),
};

// An entry of the log, as the store gives it.
function logEntry(entry: Pick<EntryRow, 'id' | 'seq' | 'kind' | 'text'> & Partial<EntryRow>): EntryRow {
	return {
		threadId: 'chat-1',
		pending: false,
		toolCalls: null,
		callId: null,
		isError: false,
		inputTokens: null,
		outputTokens: null,
		coversSeq: null,
		system: null,
		harness: null,
		model: null,
		jobId: null,
		createdAt: now,
		...entry,
	};
}

// A call the model made, its arguments as JSON.
function call(id: string, name: string, args: Record<string, string>) {
	return {id, name, arguments: JSON.stringify(args)};
}

beforeEach(async () => {
	mock.clearAllMocks();
	store = fakeStore();
	registry = {proxy, claudeAgentSdk: sdk};
	routes = (await import('./route')).chatRoutes(store, () => registry, files);
	store.listAttachments.mockResolvedValue(Ok([]));
	store.listDraftAttachments.mockResolvedValue(Ok([]));
	store.addDraftAttachment.mockResolvedValue(Ok(true));
	store.removeDraftAttachment.mockResolvedValue(Ok(true));
	const {listPersonas, ensureFirstPersona, getPersona, createPersona, updatePersona, deletePersona, getMemberChat, ensureMemberChat, getChatDraft} = store;
	deletePersona.mockResolvedValue(Ok(true));
	ensureFirstPersona.mockResolvedValue(Ok({...persona, id: 'persona-9', name: 'General', ownerUserId: null, createdById: null}));
	requireViewer.mockResolvedValue(Ok(viewer));
	listPersonas.mockResolvedValue(Ok([{...persona, lastMessage: {kind: 'assistant', text: 'Your vault\n has  one entry.', createdAt: now}, draft: null, draftAttachments: []}]));
	getPersona.mockResolvedValue(Ok(persona));
	createPersona.mockResolvedValue(Ok({...persona, id: 'persona-2'}));
	updatePersona.mockResolvedValue(Ok(true));
	getMemberChat.mockResolvedValue(Ok(chat));
	ensureMemberChat.mockResolvedValue(Ok(chat));
	getChatDraft.mockResolvedValue(Ok(null));
	store.getChat.mockResolvedValue(Ok({...chat, state: {kind: 'stopped'}, alerts: 0, entries: [], attachments: [], subAgents: []}));
});

describe('the chat routes', () => {
	test('offer OpenRouter only with the openrouter experiment: without it, a persona on it is shown on Claude, and none is made or switched to it', async () => {
		const {handleCreatePersonaRoute, handleListPersonasRoute, handleUpdatePersonaRoute} = routes;
		requireViewer.mockResolvedValue(Ok({...viewer, experiments: []}));
		store.listPersonas.mockResolvedValue(Ok([{...persona, ownerUserId: null, lastMessage: null, draft: null, draftAttachments: []}]));

		const listed = (await handleListPersonasRoute(request())).unwrap();
		expect(listed.harnesses.map((harness) => harness.id)).toEqual(['claude-agent-sdk']);
		expect(listed.personas.map(({harness, chatModel}) => [harness, chatModel])).toEqual([['claude-agent-sdk', 'sonnet']]);

		const body = {name: 'Finance', look, color: 'blue', harness: 'proxy'};
		expect((await handleCreatePersonaRoute(request({}, body))).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'This server has no harness proxy.'});
		expect((await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, body))).unwrapErr().kind).toBe('validation_error');
		expect(store.createPersona).not.toHaveBeenCalled();
		expect(store.updatePersona).not.toHaveBeenCalled();

		await handleCreatePersonaRoute(request({}, {name: 'Finance', look, color: 'blue'}));
		expect(store.createPersona).toHaveBeenCalledWith('org-1', 'user-1', {name: 'Finance', look, color: 'blue', harness: 'claude-agent-sdk', chatModel: 'sonnet'});
	});

	test('list the personas the viewer sees, their own and every member’s, with their heads, what runs each, whether the viewer may change each, and the last thing said with each and what the viewer typed and hasn’t sent, on one line, and the harnesses the server has with their models', async () => {
		const {handleListPersonasRoute} = routes;
		store.listPersonas.mockResolvedValue(
			Ok([
				{...persona, lastMessage: {kind: 'assistant', text: 'Your vault\n has  one entry.', createdAt: now}, draft: null, draftAttachments: []},
				{...persona, id: 'persona-3', ownerUserId: null, createdById: 'user-2', lastMessage: null, draft: 'Move the **pricing review**\nto Friday', draftAttachments: []},
				{
					...persona,
					id: 'persona-4',
					lastMessage: {kind: 'assistant', text: '## Found\n\n- **Three** invoices, see [the list](https://x.test)\n\n| Who | Sum |\n| --- | --- |\n| Dana | 40 |\n\n```\ncode\n```', createdAt: now},
					draft: null,
					draftAttachments: [],
				},
			]),
		);

		const listed = (await handleListPersonasRoute(request())).unwrap();

		expect(store.listPersonas).toHaveBeenCalledWith('org-1', 'user-1');
		expect(listed).toEqual({
			personas: [
				{...personaResponse, lastMessage: {kind: 'assistant', text: 'Your vault has one entry.', at: '2026-10-21T10:00:00.000Z'}},
				{...personaResponse, id: 'persona-3', shared: true, mayChange: false, draft: 'Move the pricing review to Friday'},
				{...personaResponse, id: 'persona-4', lastMessage: {kind: 'assistant', text: 'Found Three invoices, see the list Who Sum Dana 40', at: '2026-10-21T10:00:00.000Z'}},
			],
			harnesses: offered,
		});
	});

	test('list the persona’s last answer in each of the viewer’s chats, on one line, whether they haven’t seen it and whether the chat’s turn ended, making nothing', async () => {
		const {handleListAnswersRoute} = routes;
		store.listAnswers.mockResolvedValue(
			Ok([
				{personaId: 'persona-1', personaName: 'Finance', answer: {id: 'e9', text: 'Your vault\n has  one entry.'}, unread: true, ended: true},
				{personaId: 'persona-3', personaName: 'General', answer: {id: 'e4', text: 'Paid\n both.'}, unread: false, ended: false},
			]),
		);

		const listed = (await handleListAnswersRoute(request())).unwrap();

		expect(store.listAnswers).toHaveBeenCalledWith('org-1', 'user-1');
		expect(store.ensureFirstPersona).not.toHaveBeenCalled();
		expect(listed).toEqual({
			answers: [
				{personaId: 'persona-1', name: 'Finance', answer: {id: 'e9', text: 'Your vault has one entry.'}, unread: true, ended: true},
				{personaId: 'persona-3', name: 'General', answer: {id: 'e4', text: 'Paid both.'}, unread: false, ended: false},
			],
		});
	});

	test('a viewer who sees no persona gets the organization’s General one, every member’s, on their first listing', async () => {
		const {handleListPersonasRoute} = routes;
		store.listPersonas.mockResolvedValue(Ok([]));
		store.ensureFirstPersona.mockResolvedValue(Ok({...persona, id: 'persona-9', name: 'General', ownerUserId: null, createdById: null}));

		const listed = (await handleListPersonasRoute(request())).unwrap();

		expect(store.ensureFirstPersona).toHaveBeenCalledWith('org-1');
		expect(listed).toEqual({personas: [{...personaResponse, id: 'persona-9', name: 'General', shared: true, mayChange: false}], harnesses: offered});
	});

	test('a viewer who sees personas of their own but none every member’s, as where General was deleted, gets General made again, after their own', async () => {
		const {handleListPersonasRoute} = routes;

		const listed = (await handleListPersonasRoute(request())).unwrap();

		expect(store.ensureFirstPersona).toHaveBeenCalledWith('org-1');
		expect(listed.personas.map(({id, shared}) => [id, shared])).toEqual([
			['persona-1', false],
			['persona-9', true],
		]);
	});

	test('make a persona as given, the viewer’s own, on the server’s first harness with its first model where none was chosen, with the organization’s built-in login where there is none', async () => {
		const {handleCreatePersonaRoute} = routes;

		const made = await handleCreatePersonaRoute(request({}, {name: ' Finance ', look, color: 'blue'}));

		expect(store.createPersona).toHaveBeenCalledWith('org-1', 'user-1', {name: 'Finance', look, color: 'blue', harness: 'claude-agent-sdk', chatModel: 'sonnet'});
		expect(made.unwrap().persona).toEqual({...personaResponse, id: 'persona-2'});
	});

	test('refuse a persona without a name, with a look outside the lab’s range, or a color outside the catalog', async () => {
		const {handleCreatePersonaRoute} = routes;

		expect((await handleCreatePersonaRoute(request({}, {name: ' ', look, color: 'blue'}))).unwrapErr().kind).toBe('parse_error');
		expect((await handleCreatePersonaRoute(request({}, {name: 'Finance', look: {...look, nose: 2}, color: 'blue'}))).unwrapErr().kind).toBe('parse_error');
		expect((await handleCreatePersonaRoute(request({}, {name: 'Finance', look, color: 'brown'}))).unwrapErr().kind).toBe('parse_error');
		expect(store.createPersona).not.toHaveBeenCalled();
	});

	test('rename a persona or change its head, and delete one with every chat, for whose it is, and of one every member sees, for whoever made it or owns the organization', async () => {
		const {handleDeletePersonaRoute, handleUpdatePersonaRoute} = routes;
		const changed = {name: 'Money', look: {...look, eyes: 1 as const}, color: 'green' as const};

		const updated = await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, changed));
		expect(store.getPersona).toHaveBeenCalledWith('org-1', 'user-1', 'persona-1');
		expect(store.updatePersona).toHaveBeenCalledWith('org-1', 'persona-1', changed);
		expect(updated.unwrap().persona).toEqual({...personaResponse, ...changed});

		store.getPersona.mockResolvedValue(Ok({...persona, ownerUserId: null, createdById: 'user-2'}));
		expect((await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, changed))).unwrapErr().kind).toBe('forbidden');
		expect((await handleDeletePersonaRoute(request({personaId: 'persona-1'}))).unwrapErr().kind).toBe('forbidden');
		expect(store.deletePersona).not.toHaveBeenCalled();

		requireViewer.mockResolvedValue(Ok({...viewer, role: 'owner'}));
		expect((await handleDeletePersonaRoute(request({personaId: 'persona-1'}))).isOk()).toBe(true);
		expect(store.deletePersona).toHaveBeenCalledWith('org-1', 'persona-1');

		store.getPersona.mockResolvedValue(Ok(null));
		expect((await handleDeletePersonaRoute(request({personaId: 'nope'}))).unwrapErr()).toMatchObject({kind: 'not_found'});
	});

	test('make a persona on the harness and the model chosen, switch it to another of either, and show what runs it', async () => {
		const {handleCreatePersonaRoute, handleUpdatePersonaRoute} = routes;
		const onSdk = {name: 'Finance', look, color: 'blue' as const, harness: 'claude-agent-sdk', chatModel: 'opus'};
		store.createPersona.mockResolvedValue(Ok({...persona, id: 'persona-2', harness: 'claude-agent-sdk', chatModel: 'opus'}));

		const made = await handleCreatePersonaRoute(request({}, onSdk));
		expect(store.createPersona).toHaveBeenCalledWith('org-1', 'user-1', onSdk);
		expect(made.unwrap().persona).toEqual({...personaResponse, id: 'persona-2', harness: 'claude-agent-sdk', chatModel: 'opus'});

		// Another model of the harness it has, the harness left out.
		const switched = await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, {name: 'Finance', look, color: 'blue', chatModel: 'glm'}));
		expect(store.updatePersona).toHaveBeenLastCalledWith('org-1', 'persona-1', {name: 'Finance', look, color: 'blue', harness: 'proxy', chatModel: 'glm'});
		expect(switched.unwrap().persona).toMatchObject({harness: 'proxy', chatModel: 'glm'});

		// Another harness, the model left out: the harness's first, not the one it had on the other.
		const moved = await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, {name: 'Finance', look, color: 'blue', harness: 'claude-agent-sdk'}));
		expect(store.updatePersona).toHaveBeenLastCalledWith('org-1', 'persona-1', {name: 'Finance', look, color: 'blue', harness: 'claude-agent-sdk', chatModel: 'sonnet'});
		expect(moved.unwrap().persona).toMatchObject({harness: 'claude-agent-sdk', chatModel: 'sonnet'});

		// Neither named, a persona changed keeps what it has.
		const renamed = await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, {name: 'Money', look, color: 'blue'}));
		expect(store.updatePersona).toHaveBeenLastCalledWith('org-1', 'persona-1', {name: 'Money', look, color: 'blue'});
		expect(renamed.unwrap().persona).toMatchObject({harness: 'proxy', chatModel: 'claude'});
	});

	test('refuse a harness the server hasn’t got, and a model the harness hasn’t got, another harness’s among them', async () => {
		const {handleCreatePersonaRoute, handleUpdatePersonaRoute} = routes;
		const body = {name: 'Finance', look, color: 'blue'};

		expect((await handleCreatePersonaRoute(request({}, {...body, harness: 'codex'}))).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'This server has no harness codex.'});
		expect((await handleCreatePersonaRoute(request({}, {...body, harness: 'proxy', chatModel: 'opus'}))).unwrapErr()).toMatchObject({
			kind: 'validation_error',
			message: 'OpenRouter has no model opus.',
		});
		expect((await handleUpdatePersonaRoute(request({personaId: 'persona-1'}, {...body, chatModel: 'gpt'}))).unwrapErr().kind).toBe('validation_error');

		registry = {proxy, claudeAgentSdk: null};
		expect((await handleCreatePersonaRoute(request({}, {...body, harness: 'claude-agent-sdk'}))).unwrapErr().kind).toBe('validation_error');
		expect(store.createPersona).not.toHaveBeenCalled();
		expect(store.updatePersona).not.toHaveBeenCalled();
	});

	test('a persona on a harness the server hasn’t got, or a model its harness no longer has, is shown as what runs it here: the server’s first harness, the harness’s first model', async () => {
		const {handleListPersonasRoute} = routes;
		registry = {proxy, claudeAgentSdk: null};
		store.listPersonas.mockResolvedValue(
			Ok([
				{...persona, harness: 'claude-agent-sdk', chatModel: 'opus', lastMessage: null, draft: null, draftAttachments: []},
				{...persona, id: 'persona-3', ownerUserId: null, chatModel: 'dropped-long-ago', lastMessage: null, draft: null, draftAttachments: []},
			]),
		);

		const listed = (await handleListPersonasRoute(request())).unwrap();

		expect(listed.personas.map(({harness, chatModel}) => [harness, chatModel])).toEqual([
			['proxy', 'claude'],
			['proxy', 'claude'],
		]);
		expect(listed.harnesses.map((harness) => harness.id)).toEqual(['proxy']);

		// A server with no harness at all shows what is kept, and offers none.
		registry = {proxy: null, claudeAgentSdk: null};
		const bare = (await handleListPersonasRoute(request())).unwrap();
		expect(bare.personas[0]).toMatchObject({harness: 'claude-agent-sdk', chatModel: 'opus'});
		expect(bare.harnesses).toEqual([]);
	});

	test('keep a file put in the chat’s input in the person’s drive and in the input, where it waits with what they typed; a full input takes no more', async () => {
		const {handleUploadAttachmentRoute, handleGetChatRoute, handleListPersonasRoute} = routes;
		const {shown: _shown, gone: _gone, ...kept} = shownAttachment;

		const uploaded = await handleUploadAttachmentRoute(request({personaId: 'persona-1'}));

		expect(uploaded.unwrap()).toEqual({attachment: shownAttachment});
		expect(files.upload).toHaveBeenCalledWith(viewer, persona, expect.anything());
		expect(store.addDraftAttachment).toHaveBeenCalledWith('chat-1', kept, 10);

		// The chat opens with it there, and the list says it is waiting where nothing was typed.
		store.listDraftAttachments.mockResolvedValue(Ok([kept]));
		expect((await handleGetChatRoute(request({personaId: 'persona-1'}))).unwrap().draftAttachments).toEqual([shownAttachment]);
		store.listPersonas.mockResolvedValue(Ok([{...persona, lastMessage: null, draft: null, draftAttachments: [kept, {...kept, fileId: 'file-2', name: 'chart.png'}]}]));
		expect((await handleListPersonasRoute(request())).unwrap().personas[0]?.draft).toBe('pricing.md, chart.png');
		store.listPersonas.mockResolvedValue(Ok([{...persona, lastMessage: null, draft: 'Book the train', draftAttachments: [kept]}]));
		expect((await handleListPersonasRoute(request())).unwrap().personas[0]?.draft).toBe('Book the train');

		// With as many there as a message carries, the next is refused before its bytes are taken.
		files.upload.mockClear();
		store.listDraftAttachments.mockResolvedValue(Ok(Array.from({length: 10}, () => kept)));
		expect((await handleUploadAttachmentRoute(request({personaId: 'persona-1'}))).unwrapErr()).toEqual(ApiErr.conflict('A message carries at most 10 files.'));
		expect(files.upload).not.toHaveBeenCalled();

		// Filled by another upload while this one's bytes came, the input refuses it, and the file goes from the drive again.
		expect(files.discard).not.toHaveBeenCalled();
		store.listDraftAttachments.mockResolvedValue(Ok([kept]));
		store.addDraftAttachment.mockResolvedValue(Err(ApiErr.conflict('A message carries at most 10 files.')));
		expect((await handleUploadAttachmentRoute(request({personaId: 'persona-1'}))).unwrapErr()).toEqual(ApiErr.conflict('A message carries at most 10 files.'));
		expect(files.discard).toHaveBeenCalledWith(viewer, shownAttachment);

		store.getPersona.mockResolvedValue(Ok(null));
		expect((await handleUploadAttachmentRoute(request({personaId: 'nope'}))).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'persona'});
	});

	test('take a file out of the chat’s input, by where it is and the version it held', async () => {
		const {handleRemoveAttachmentRoute} = routes;
		const file = {connectionId: 'drive-1', fileId: 'file-1', version: 'v1'};

		expect((await handleRemoveAttachmentRoute(request({personaId: 'persona-1'}, file))).isOk()).toBe(true);
		expect(store.removeDraftAttachment).toHaveBeenCalledWith('chat-1', file);
		expect((await handleRemoveAttachmentRoute(request({personaId: 'persona-1'}, {fileId: 'file-1'}))).unwrapErr().kind).toBe('parse_error');
	});

	test('keep what the viewer typed and hasn’t sent as it is, forget nothing but whitespace, and refuse too much', async () => {
		const {handleSaveDraftRoute} = routes;
		store.saveChatDraft.mockResolvedValue(Ok(true));

		expect((await handleSaveDraftRoute(request({personaId: 'persona-1'}, {text: '  Move the pricing review\n'}))).isOk()).toBe(true);
		expect(store.saveChatDraft).toHaveBeenLastCalledWith('chat-1', '  Move the pricing review\n', undefined);

		expect((await handleSaveDraftRoute(request({personaId: 'persona-1'}, {text: ' \n '}))).isOk()).toBe(true);
		expect(store.saveChatDraft).toHaveBeenLastCalledWith('chat-1', null, undefined);

		// Where files sit among the words, the save says which file each mark is, in their order.
		const order = [
			{connectionId: 'drive-1', fileId: 'file-2', version: 'v1'},
			{connectionId: 'drive-1', fileId: 'file-1', version: 'v1'},
		];
		expect((await handleSaveDraftRoute(request({personaId: 'persona-1'}, {text: `Does ${ATTACHMENT_MARK} match ${ATTACHMENT_MARK}?`, attachments: order}))).isOk()).toBe(true);
		expect(store.saveChatDraft).toHaveBeenLastCalledWith('chat-1', `Does ${ATTACHMENT_MARK} match ${ATTACHMENT_MARK}?`, order);

		expect((await handleSaveDraftRoute(request({personaId: 'persona-1'}, {text: 'x'.repeat(20_001)}))).unwrapErr().kind).toBe('parse_error');
		expect((await handleSaveDraftRoute(request({personaId: 'persona-1'}, {}))).unwrapErr().kind).toBe('parse_error');

		store.getPersona.mockResolvedValue(Ok(null));
		expect((await handleSaveDraftRoute(request({personaId: 'persona-9'}, {text: 'Hi'}))).unwrapErr().kind).toBe('not_found');
		expect(store.saveChatDraft).toHaveBeenCalledTimes(3);
	});

	test('mark the viewer’s chat with the persona read up to the answer shown, beginning none, and say where the answer, the chat or the persona is gone', async () => {
		const {handleMarkReadRoute} = routes;
		store.markChatRead.mockResolvedValue(Ok(true));

		expect((await handleMarkReadRoute(request({personaId: 'persona-1'}, {entryId: 'e9'}))).isOk()).toBe(true);
		expect(store.markChatRead).toHaveBeenCalledWith('chat-1', 'e9');

		expect((await handleMarkReadRoute(request({personaId: 'persona-1'}, {}))).unwrapErr().kind).toBe('parse_error');

		store.markChatRead.mockResolvedValue(Ok(false));
		expect((await handleMarkReadRoute(request({personaId: 'persona-1'}, {entryId: 'elsewhere'}))).unwrapErr().kind).toBe('not_found');

		store.getMemberChat.mockResolvedValue(Ok(null));
		expect((await handleMarkReadRoute(request({personaId: 'persona-1'}, {entryId: 'e9'}))).unwrapErr().kind).toBe('not_found');
		expect(store.ensureMemberChat).not.toHaveBeenCalled();
		expect(getBuiltInAgent).not.toHaveBeenCalled();

		store.getPersona.mockResolvedValue(Ok(null));
		expect((await handleMarkReadRoute(request({personaId: 'persona-9'}, {entryId: 'e9'}))).unwrapErr().kind).toBe('not_found');
		expect(store.markChatRead).toHaveBeenCalledTimes(2);
	});
});

describe('the chat', () => {
	const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

	// The viewer's chat as the store shows it, stopped unless the test says otherwise.
	function shownChat(row: Partial<ChatRow> = {}): ChatRow {
		return {...chat, taskId: 'task-1', state: {kind: 'stopped'}, alerts: 0, entries: [], attachments: [], subAgents: [], ...row};
	}

	const review = shownChat({
		alerts: 2,
		entries: [
			logEntry({id: 'e1', seq: 1, kind: 'person', text: 'Find the pricing review with Dana'}),
			logEntry({
				id: 'e2',
				seq: 2,
				kind: 'assistant',
				text: '',
				toolCalls: [call('c1', 'send_to_person', {text: 'Looking through the shared drive.'}), call('c2', 'script', {code: 'return 1'})],
				createdAt: later(1),
			}),
			logEntry({id: 'e3', seq: 4, kind: 'assistant', text: 'It moved to **Friday**, with the new prices attached.', createdAt: later(2)}),
			logEntry({id: 'e4', seq: 5, kind: 'event', text: 'The alert “Dana” is due now, which you set for 2026-10-21T10:30:00.000Z. What you noted for it: Check.', createdAt: later(30)}),
		],
		attachments: [{...attached, entryId: 'e1', gone: false}],
	});

	beforeEach(() => {
		store.getChat.mockResolvedValue(Ok(review));
		store.postMessage.mockResolvedValue(Ok(logEntry({id: 'e5', seq: 6, kind: 'person', text: 'And the old prices?'})));
		store.setPersonaModel.mockResolvedValue(Ok(true));
	});

	test('is given begun where there was none, with its id, its persona, what is up with it, what was said in it, how many alerts come to it, and its draft with the files in its input', async () => {
		const {handleGetChatRoute} = routes;
		store.getMemberChat.mockResolvedValue(Ok(null));
		store.getChatDraft.mockResolvedValue(Ok('Move the review'));
		store.listDraftAttachments.mockResolvedValue(Ok([{connectionId: 'drive-1', fileId: 'file-1', version: 'v1', name: 'pricing.md', type: 'text/markdown', size: 42}]));

		const view = (await handleGetChatRoute(request({personaId: 'persona-1'}))).unwrap();

		expect(store.ensureMemberChat).toHaveBeenCalledWith({orgId: 'org-1', agentId: 'login-1', personaId: 'persona-1', userId: 'user-1'});
		expect(store.getChat).toHaveBeenCalledWith('chat-1', ['send_to_person', 'create_subagent', 'send_to_subagent'], expect.any(Date));
		expect(store.getChatDraft).toHaveBeenCalledWith('chat-1');
		expect(view).toEqual({
			id: 'chat-1',
			persona: personaResponse,
			state: {kind: 'stopped'},
			busy: false,
			messages: [
				{id: 'e1', kind: 'person', text: 'Find the pricing review with Dana', isError: false, at: now.toISOString(), attachments: [shownAttachment]},
				{id: 'e2:c1', kind: 'assistant', text: 'Looking through the shared drive.', isError: false, at: later(1).toISOString(), attachments: []},
				{id: 'e3', kind: 'assistant', text: 'It moved to **Friday**, with the new prices attached.', isError: false, at: later(2).toISOString(), attachments: []},
				{
					id: 'e4',
					kind: 'event',
					text: 'The alert “Dana” is due now, which you set for 2026-10-21T10:30:00.000Z. What you noted for it: Check.',
					line: '“Dana” is due',
					isError: false,
					at: later(30).toISOString(),
					attachments: [],
				},
			],
			alerts: 2,
			draft: 'Move the review',
			draftAttachments: [shownAttachment],
		});
	});

	test('is at work while its agent works or sleeps until it wakes, and not once it stopped; one gone, or a persona the viewer doesn’t see, is not found', async () => {
		const {handleGetChatRoute} = routes;
		const get = () => handleGetChatRoute(request({personaId: 'persona-1'}));

		store.getChat.mockResolvedValueOnce(Ok({...review, state: {kind: 'working'}}));
		expect((await get()).unwrap()).toMatchObject({state: {kind: 'working'}, busy: true});
		store.getChat.mockResolvedValueOnce(Ok({...review, state: {kind: 'asleep', until: later(60)}}));
		expect((await get()).unwrap()).toMatchObject({state: {kind: 'asleep', until: later(60).toISOString()}, busy: true});

		store.getChat.mockResolvedValueOnce(Ok(null));
		expect((await get()).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'chat'});
		store.getPersona.mockResolvedValue(Ok(null));
		expect((await get()).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'persona'});
	});

	test('shows each sub-agent the persona started as a line where it started it, at work while it is or asleep, in place of what it said, which the persona passes on', async () => {
		const {handleGetChatRoute} = routes;
		const started = logEntry({
			id: 'e7',
			seq: 7,
			kind: 'assistant',
			text: '',
			toolCalls: [call('c5', 'create_subagent', {title: 'Read the contract', brief: 'Find the notice period.'})],
			createdAt: later(3),
		});
		const said = logEntry({id: 'e8', seq: 8, kind: 'event', text: 'Notice is 90 days.', callId: 'c5', createdAt: later(4)});
		const sub = {id: 'sub-1', title: 'Read the contract', parentCallId: 'c5'};
		const withSub = (state: ChatRow['state']) => Ok(shownChat({entries: [started, said], subAgents: [{...sub, state}]}));
		const messages = async () => (await handleGetChatRoute(request({personaId: 'persona-1'}))).unwrap().messages;

		store.getChat.mockResolvedValue(withSub({kind: 'working'}));
		expect(await messages()).toEqual([
			{id: 'e7:c5', kind: 'event', text: 'Read the contract', isError: false, at: later(3).toISOString(), attachments: [], subAgent: {id: 'sub-1', title: 'Read the contract', working: true}},
		]);
		store.getChat.mockResolvedValue(withSub({kind: 'asleep', until: later(60)}));
		expect((await messages())[0]?.subAgent?.working).toBe(true);
		store.getChat.mockResolvedValue(withSub({kind: 'stopped'}));
		expect((await messages())[0]?.subAgent?.working).toBe(false);
	});

	test('shows a follow-up to a sub-agent as its line again, where it was sent, the latest line alone at work', async () => {
		const {handleGetChatRoute} = routes;
		const started = logEntry({
			id: 'e7',
			seq: 7,
			kind: 'assistant',
			text: '',
			toolCalls: [call('c5', 'create_subagent', {title: 'Prime counter', brief: 'Count them.'})],
			createdAt: later(3),
		});
		const followed = logEntry({
			id: 'e9',
			seq: 9,
			kind: 'assistant',
			text: '',
			toolCalls: [call('c7', 'send_to_subagent', {subagent: 'sub-1', text: 'Below 2,000,000 too.'}), call('c8', 'send_to_subagent', {subagent: 'sub-9', text: 'Nobody.'})],
			createdAt: later(5),
		});
		const sub = {id: 'sub-1', title: 'Prime counter', parentCallId: 'c5', state: {kind: 'working' as const}};
		store.getChat.mockResolvedValue(Ok(shownChat({entries: [started, followed], subAgents: [sub]})));

		const lines = (await handleGetChatRoute(request({personaId: 'persona-1'}))).unwrap().messages;
		expect(lines.map((message) => [message.id, message.subAgent])).toEqual([
			['e7:c5', {id: 'sub-1', title: 'Prime counter', working: false}],
			['e9:c7', {id: 'sub-1', title: 'Prime counter', working: true}],
		]);
	});

	test('takes what the viewer says, trimmed, with the files they attach, its task’s work a line of it, and answers with the message', async () => {
		const {handlePostMessageRoute} = routes;
		const ref = {connectionId: 'drive-1', fileId: 'file-1', version: 'v1'};

		const posted = (await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: ' And the old prices? \n', attachments: [ref], fromInput: true}))).unwrap();

		// Sent from the chat's own input, which goes with it.
		expect(store.postMessage).toHaveBeenCalledWith('chat-1', 'And the old prices?', {title: 'And the old prices?', goal: 'And the old prices?'}, [attached], true);
		expect(posted.message).toEqual({id: 'e5', kind: 'person', text: 'And the old prices?', isError: false, at: now.toISOString(), attachments: [shownAttachment]});

		// With files alone, the work is named by them.
		// Sent from elsewhere, as from the command bar, the chat's input stays as it is.
		await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: '', attachments: [ref]}));
		expect(store.postMessage).toHaveBeenLastCalledWith('chat-1', '', {title: 'pricing.md', goal: 'pricing.md'}, [attached], false);

		// A file sits where its mark is in the words; a mark beyond the files named is taken out,
		// and marks alone, with no file, are nothing said.
		const mark = ATTACHMENT_MARK;
		await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: `Does ${mark} match ${mark}?`, attachments: [ref]}));
		expect(store.postMessage).toHaveBeenLastCalledWith('chat-1', `Does ${mark} match ?`, {title: 'Does match ?', goal: 'Does [pricing.md] match ?'}, [attached], false);
		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: ` ${mark} `}))).unwrapErr()).toEqual(ApiErr.validationError('Say something, or attach a file'));

		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: ' '}))).unwrapErr().kind).toBe('parse_error');
		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: 'x'.repeat(20_001)}))).unwrapErr().kind).toBe('parse_error');
		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: 'Too many', attachments: Array.from({length: 11}, () => ref)}))).unwrapErr().kind).toBe('parse_error');
		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: 'And this', attachments: [{...ref, fileId: 'file-2'}]}))).unwrapErr()).toMatchObject({
			kind: 'not_found',
			resource: 'file',
		});
		expect(store.postMessage).toHaveBeenCalledTimes(3);
	});

	test('begins the chat with the viewer’s first message, and says where the chat went meanwhile', async () => {
		const {handlePostMessageRoute} = routes;
		store.getMemberChat.mockResolvedValue(Ok(null));

		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: 'Hi'}))).isOk()).toBe(true);
		expect(store.ensureMemberChat).toHaveBeenCalledWith({orgId: 'org-1', agentId: 'login-1', personaId: 'persona-1', userId: 'user-1'});

		store.postMessage.mockResolvedValue(Ok(null));
		expect((await handlePostMessageRoute(request({personaId: 'persona-1'}, {text: 'Hi'}))).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'chat'});
	});

	test('switches what runs the persona, for every member’s chat with it, by any viewer who sees it; refuses a harness or a model the server hasn’t got', async () => {
		const {handleSetModelRoute} = routes;
		// General, which the viewer may not rename, as a member.
		store.getPersona.mockResolvedValue(Ok({...persona, ownerUserId: null, createdById: 'user-2'}));
		const asked = (body: unknown) => handleSetModelRoute(request({personaId: 'persona-1'}, body));

		expect((await asked({harness: 'claude-agent-sdk', chatModel: 'opus'})).isOk()).toBe(true);
		expect(store.setPersonaModel).toHaveBeenCalledWith('org-1', 'persona-1', {harness: 'claude-agent-sdk', chatModel: 'opus'});
		expect(store.updatePersona).not.toHaveBeenCalled();

		expect((await asked({harness: 'claude-agent-sdk', chatModel: 'gpt'})).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'Claude has no model gpt.'});
		expect((await asked({harness: 'gone', chatModel: 'opus'})).unwrapErr()).toMatchObject({kind: 'validation_error', message: 'This server has no harness gone.'});
		expect((await asked({harness: 'proxy'})).unwrapErr().kind).toBe('parse_error');
		// OpenRouter is the server's, offered only with the experiment.
		requireViewer.mockResolvedValueOnce(Ok({...viewer, experiments: []}));
		expect((await asked({harness: 'proxy', chatModel: 'glm'})).unwrapErr().kind).toBe('validation_error');
		expect(store.setPersonaModel).toHaveBeenCalledTimes(1);

		store.setPersonaModel.mockResolvedValue(Ok(false));
		expect((await asked({harness: 'proxy', chatModel: 'glm'})).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'persona'});
		store.getPersona.mockResolvedValue(Ok(null));
		expect((await asked({harness: 'proxy', chatModel: 'glm'})).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'persona'});
		expect(store.setPersonaModel).toHaveBeenCalledTimes(2);
	});
});
