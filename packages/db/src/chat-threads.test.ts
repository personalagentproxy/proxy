import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {readyForInference} from '@proxy/utils/harness';

import {db} from '.';
import {completeSetAlert, fireAlert, listMemberAlerts} from './alerts';
import {getOrgSlug, getThreadPlace, listMemberThreads} from './chat';
import {createStarterConnections} from './organization';
import {
	appendEntry,
	appendTurnEntries,
	completeInference,
	createPersona,
	ensureMemberChat,
	failJob,
	getChatThread,
	getMemberThread,
	hasChatThread,
	listAnswers,
	listChatThreads,
	listEntries,
	listPersonas,
	lockThread,
	markThreadRead,
	openThread,
	replyInThread,
	saveChatDraft,
	type JobRow,
	type ThreadOpening,
	type ThreadRow,
} from './harness';

// A chat's threads, against a database, as harness.test.ts runs: with `bun run test:db` from the
// repository's root; skipped without DATABASE_URL. Everything made here is one organization's, deleted at the end. The
// agent is woken as the api wakes it (@proxy/utils/harness readyForInference). A job is claimed
// here by its thread rather than as the worker claims the next one due, so that nothing another
// test left queued is taken.
const databaseUrl = process.env.DATABASE_URL;

function unwrap<T>(result: Result<T, ApiError>): T {
	if (result.isErr()) {
		throw new Error(JSON.stringify(result.error));
	}
	return result.value;
}

// A turn of the agent's that says `text`, with no calls.
function said(text: string) {
	return {text, toolCalls: [], inputTokens: 1, outputTokens: 1, system: null};
}

describe.skipIf(!databaseUrl)('a chat’s threads, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';
	let agentId = '';
	let chat: ThreadRow;

	beforeAll(async () => {
		const user = await db.user.create({data: {email: `chat-threads-test-${stamp}@example.test`}});
		userId = user.id;
		const org = await db.organization.create({
			data: {name: 'Chat threads test', slug: `chat-threads-test-${stamp}`, ownerUserId: userId},
		});
		orgId = org.id;
		const agent = await db.agent.create({
			data: {
				orgId,
				providerId: 'proxy',
				name: 'Built in',
				username: `chat-threads-test-${stamp}`,
				passwordHash: '',
			},
		});
		agentId = agent.id;
		const look = {nose: 0.5, noseOut: 0.3, eye: 25, eyeTheta: 50, eyeLat: 8, eyes: 2 as const};
		const persona = unwrap(
			await createPersona(orgId, userId, {name: 'Finance', look, color: 'teal'}),
		);
		chat = unwrap(await ensureMemberChat({orgId, agentId, personaId: persona.id, userId}));
	});

	afterAll(async () => {
		if (orgId !== '') {
			await db.organization.delete({where: {id: orgId}});
		}
		if (userId !== '') {
			await db.user.delete({where: {id: userId}});
		}
		await db.$disconnect();
	});

	// A thread as the api opens one with `title`.
	function opening(title: string): ThreadOpening {
		return {
			title,
			task: {
				orgId,
				agentId,
				ownerUserId: userId,
				personaId: chat.personaId,
				parentId: null,
				title,
				goal: title,
				via: 'harness',
			},
		};
	}

	// Opens a thread with what the member says.
	async function open(text: string): Promise<ThreadRow> {
		const opened = unwrap(await openThread(chat.id, text, opening(text), readyForInference));
		if (!opened) {
			throw new Error('no chat');
		}
		return opened.thread;
	}

	// The thread's turn queued, claimed by `workerId`.
	async function claim(threadId: string, workerId: string): Promise<JobRow> {
		const queued = await db.agentJob.findFirstOrThrow({
			where: {threadId, kind: {in: ['inference', 'wake']}, status: 'queued'},
		});
		await db.agentJob.update({
			where: {id: queued.id},
			data: {status: 'running', claimedBy: workerId, attempts: {increment: 1}},
		});
		return {...queued, status: 'running', claimedBy: workerId, attempts: queued.attempts + 1};
	}

	// The thread's turns still to run or running.
	function openTurns(threadId: string) {
		return db.agentJob.count({
			where: {threadId, kind: {in: ['inference', 'wake']}, status: {in: ['queued', 'running']}},
		});
	}

	function taskOf(thread: ThreadRow) {
		return db.agentTask.findUniqueOrThrow({where: {id: thread.taskId ?? ''}});
	}

	test('a thread is opened under the chat with its task, the member’s message as its first entry with their files, which wakes it, and the chat’s draft goes with it', async () => {
		const file = {
			connectionId: 'drive-1',
			fileId: 'file-1',
			version: 'v1',
			name: 'pricing.md',
			type: 'text/markdown',
			size: 42,
			text: '# Pricing',
			cut: false,
		};
		unwrap(await saveChatDraft(chat.id, 'Find the pricing review with Dana'));

		const opened = unwrap(
			await openThread(
				chat.id,
				'Find the pricing review with Dana',
				opening('Pricing review with Dana'),
				readyForInference,
				[file],
			),
		);
		if (!opened) {
			throw new Error('no chat');
		}
		const {thread, entry} = opened;

		expect(thread).toMatchObject({
			parentThreadId: chat.id,
			title: 'Pricing review with Dana',
			personaId: chat.personaId,
			userId,
		});
		expect(await taskOf(thread)).toMatchObject({
			title: 'Pricing review with Dana',
			ownerUserId: userId,
			personaId: chat.personaId,
			finishedAt: null,
		});
		expect(entry).toMatchObject({
			threadId: thread.id,
			kind: 'person',
			text: 'Find the pricing review with Dana',
			pending: false,
		});
		expect(await openTurns(thread.id)).toBe(1);
		expect((await db.agentThread.findUniqueOrThrow({where: {id: chat.id}})).draft).toBeNull();
		// Nothing lands in the chat itself, and nothing wakes it.
		expect(unwrap(await listEntries(chat.id))).toEqual([]);
		expect(await openTurns(chat.id)).toBe(0);
		// A chat runs no turns: what lands in it wakes nothing.
		const landed = await db.$transaction(async (tx) => {
			const locked = await lockThread(tx, chat.id);
			if (!locked) {
				throw new Error('no chat');
			}
			return appendEntry(tx, locked, {kind: 'person', text: 'Hello?'}, readyForInference);
		});
		expect(await openTurns(chat.id)).toBe(0);
		await db.agentEntry.delete({where: {id: landed.id}});

		const listed = unwrap(await getChatThread(chat.id, thread.id, []));
		expect(listed?.state).toEqual({kind: 'working'});
		expect(listed?.attachments).toEqual([{...file, entryId: entry.id, gone: true}]);
		// Each entry as a thread shows it, without what the model was sent for it.
		expect(Object.keys(listed?.entries[0] ?? {}).toSorted()).toEqual(
			[
				'callId',
				'createdAt',
				'id',
				'isError',
				'kind',
				'pending',
				'seq',
				'text',
				'toolCalls',
			].toSorted(),
		);

		// The chat's list has the files of what opened each thread, not of what was said after.
		const chart = {...file, fileId: 'file-2', name: 'chart.png', type: 'image/png'};
		const reply = unwrap(
			await replyInThread(chat.id, thread.id, 'And this chart?', readyForInference, [chart]),
		);
		const inList = unwrap(await listChatThreads(chat.id, [])).find((one) => one.id === thread.id);
		expect(inList?.entries.map((one) => one.id)).toEqual([entry.id, reply?.id ?? '']);
		expect(inList?.attachments).toEqual([{...file, entryId: entry.id, gone: true}]);
		expect(
			unwrap(await getChatThread(chat.id, thread.id, []))?.attachments.map((one) => one.name),
		).toEqual(['pricing.md', 'chart.png']);
		await db.agentEntry.delete({where: {id: reply?.id ?? ''}});

		// Whether the chat has a thread is asked without reading it.
		expect(unwrap(await hasChatThread(chat.id, thread.id))).toBe(true);
		expect(unwrap(await hasChatThread(chat.id, 'no-such-thread'))).toBe(false);
		expect(unwrap(await hasChatThread(thread.id, thread.id))).toBe(false);

		// Only a chat opens threads.
		expect(unwrap(await openThread(thread.id, 'Hi', opening('Hi'), readyForInference))).toBeNull();
		expect(
			unwrap(await openThread('no-such-chat', 'Hi', opening('Hi'), readyForInference)),
		).toBeNull();

		const job = await claim(thread.id, 'worker-open');
		unwrap(
			await completeInference(
				job.id,
				'worker-open',
				thread.id,
				said('Found it.'),
				{end: {outcome: 'Found it.'}},
				readyForInference,
			),
		);
	});

	test('an answer without calls ends the thread’s turn, its task finished with the outcome, telling the chat nothing; a reply that came meanwhile is read next', async () => {
		const thread = await open('List the invoices from Dana');
		const first = await claim(thread.id, 'worker-a');
		unwrap(
			await completeInference(
				first.id,
				'worker-a',
				thread.id,
				said('Three invoices.'),
				{end: {outcome: 'Three invoices.'}},
				readyForInference,
			),
		);

		expect(await taskOf(thread)).toMatchObject({outcome: 'Three invoices.'});
		expect((await taskOf(thread)).finishedAt).not.toBeNull();
		expect(await openTurns(thread.id)).toBe(0);
		expect(unwrap(await listEntries(chat.id))).toEqual([]);
		expect(await openTurns(chat.id)).toBe(0);

		// The member replies: the thread is taken up, its task under way again.
		unwrap(await replyInThread(chat.id, thread.id, 'And from before October?', readyForInference));
		expect((await taskOf(thread)).finishedAt).toBeNull();
		const second = await claim(thread.id, 'worker-b');
		// Another reply lands while it answers, pending, and is read next.
		const meanwhile = unwrap(
			await replyInThread(chat.id, thread.id, 'Only paid ones.', readyForInference),
		);
		expect(meanwhile?.pending).toBe(true);
		unwrap(
			await completeInference(
				second.id,
				'worker-b',
				thread.id,
				said('Two more.'),
				{end: {outcome: 'Two more.'}},
				readyForInference,
			),
		);

		expect((await taskOf(thread)).finishedAt).toBeNull();
		expect(unwrap(await listEntries(thread.id)).map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'List the invoices from Dana'],
			['assistant', 'Three invoices.'],
			['person', 'And from before October?'],
			['assistant', 'Two more.'],
			['person', 'Only paid ones.'],
		]);
		expect(await openTurns(thread.id)).toBe(1);
		const third = await claim(thread.id, 'worker-c');
		unwrap(
			await completeInference(
				third.id,
				'worker-c',
				thread.id,
				said('One is paid.'),
				{end: {outcome: 'One is paid.'}},
				readyForInference,
			),
		);
		expect(await taskOf(thread)).toMatchObject({outcome: 'One is paid.'});
	});

	test('a reply wakes a thread asleep now, and lands only in a thread of the member’s chat', async () => {
		const thread = await open('Check the invoices again in an hour');
		const job = await claim(thread.id, 'worker-s');
		const sleep = {id: 'c1', name: 'sleep_until', arguments: '{"seconds":3600}'};
		const wakeAt = new Date(Date.now() + 3_600_000);
		unwrap(
			await completeInference(
				job.id,
				'worker-s',
				thread.id,
				{...said(''), toolCalls: [sleep]},
				{plans: {c1: {kind: 'job', runAt: wakeAt}}},
				readyForInference,
			),
		);
		expect(unwrap(await getChatThread(chat.id, thread.id, []))?.state).toEqual({
			kind: 'asleep',
			until: wakeAt,
		});

		unwrap(await replyInThread(chat.id, thread.id, 'Check now instead.', readyForInference));
		const sleeping = await db.agentJob.findFirstOrThrow({
			where: {threadId: thread.id, kind: 'tool'},
		});
		expect(sleeping.runAt.getTime()).toBeLessThanOrEqual(Date.now());

		expect(
			unwrap(await replyInThread(chat.id, 'no-such-thread', 'Hi', readyForInference)),
		).toBeNull();
		expect(unwrap(await replyInThread(thread.id, thread.id, 'Hi', readyForInference))).toBeNull();
		await db.agentJob.updateMany({where: {threadId: thread.id}, data: {status: 'done'}});
	});

	test('a thread whose turn failed answers the member with the failure and ends its turn', async () => {
		const thread = await open('Summarize the pricing review');
		const job = await claim(thread.id, 'worker-f');
		const text =
			'Something went wrong on my side, so I could not answer: boom. Say something to try again.';
		unwrap(
			await failJob(
				job.id,
				'worker-f',
				'boom',
				() => ({kind: 'end', text, end: {outcome: text}}),
				readyForInference,
			),
		);

		expect(
			unwrap(await listEntries(thread.id)).map((entry) => [entry.kind, entry.text, entry.isError]),
		).toEqual([
			['person', 'Summarize the pricing review', false],
			['assistant', text, true],
		]);
		expect(await taskOf(thread)).toMatchObject({outcome: text});
		expect(await openTurns(thread.id)).toBe(0);
		expect(unwrap(await listEntries(chat.id))).toEqual([]);
	});

	test('a thread lists what the member sees of it: what they said, its events, the answers in words and those that made a call named, not the other calls or what they answered', async () => {
		const thread = await open('Move the pricing review to Friday');
		const job = await claim(thread.id, 'worker-l');
		const told = {
			id: 'c1',
			name: 'send_to_person',
			arguments: '{"text":"Looking at the calendar."}',
		};
		const script = {id: 'c2', name: 'script', arguments: '{"code":"return 1"}'};
		unwrap(
			await appendTurnEntries(job.id, 'worker-l', thread.id, [
				{kind: 'assistant', text: '', toolCalls: [told, script]},
				{kind: 'tool_result', callId: 'c1', text: 'Sent.', isError: false},
				{kind: 'tool_result', callId: 'c2', text: '1', isError: false},
			]),
		);
		unwrap(
			await completeInference(
				job.id,
				'worker-l',
				thread.id,
				said('Moved it to Friday.'),
				{end: {outcome: 'Moved it to Friday.'}},
				readyForInference,
			),
		);

		const listed = unwrap(await getChatThread(chat.id, thread.id, ['send_to_person']));
		expect(listed?.state).toEqual({kind: 'stopped'});
		expect(listed?.entries.map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'Move the pricing review to Friday'],
			['assistant', ''],
			['assistant', 'Moved it to Friday.'],
		]);
		expect(unwrap(await getChatThread(chat.id, thread.id, []))?.entries).toHaveLength(2);
		expect(unwrap(await getChatThread(chat.id, 'no-such-thread', []))).toBeNull();
		expect(unwrap(await listChatThreads(chat.id, [])).map((one) => one.id)).toContain(thread.id);
	});

	test('the chat’s last message and its last answer take its threads in, and each thread is unread, and read, on its own', async () => {
		const persona = chat.personaId;
		const lastMessage = async () =>
			unwrap(await listPersonas(orgId, userId)).find((one) => one.id === persona)?.lastMessage;
		const lastAnswer = async () =>
			unwrap(await listAnswers(orgId, userId)).find((one) => one.personaId === persona);

		const thread = await open('Who wrote about the pricing review?');
		expect((await lastMessage())?.text).toBe('Who wrote about the pricing review?');

		const job = await claim(thread.id, 'worker-r');
		unwrap(
			await completeInference(
				job.id,
				'worker-r',
				thread.id,
				said('Dana did.'),
				{end: {outcome: 'Dana did.'}},
				readyForInference,
			),
		);
		const answer = unwrap(await listEntries(thread.id)).at(-1);
		expect(await lastMessage()).toMatchObject({kind: 'assistant', text: 'Dana did.'});
		const dana = {id: answer?.id ?? '', text: 'Dana did.'};
		expect((await lastAnswer())?.answer).toEqual(dana);
		// The thread is unread, its turn ended with it, as the chat's earlier threads are with theirs.
		const unreadIn = async (id: string) =>
			(await lastAnswer())?.unread.find((one) => one.threadId === id) ?? null;
		expect(await unreadIn(thread.id)).toEqual({threadId: thread.id, answer: dana, ended: true});

		// A thread's turn has ended while it sleeps until later, and not while a job of it is due.
		const sleep = await db.agentJob.create({
			data: {threadId: thread.id, kind: 'wake', runAt: new Date(Date.now() + 60 * 60 * 1000)},
		});
		expect((await unreadIn(thread.id))?.ended).toBe(true);
		await db.agentJob.update({where: {id: sleep.id}, data: {runAt: new Date(Date.now() - 1000)}});
		expect((await unreadIn(thread.id))?.ended).toBe(false);
		await db.agentJob.update({where: {id: sleep.id}, data: {status: 'done'}});
		expect((await unreadIn(thread.id))?.ended).toBe(true);

		// Another thread at work says something newer: it is the chat's last answer, unread with its
		// turn under way, and read on its own; the first thread's is still unread, apart.
		const other = await open('Find the October invoices');
		const looking = await db.agentEntry.create({
			data: {threadId: other.id, kind: 'assistant', text: 'Looking.'},
		});
		expect((await lastAnswer())?.answer).toEqual({id: looking.id, text: 'Looking.'});
		expect(await unreadIn(other.id)).toEqual({
			threadId: other.id,
			answer: {id: looking.id, text: 'Looking.'},
			ended: false,
		});
		expect(unwrap(await markThreadRead(chat.id, looking.id))).toBe(true);
		expect(await unreadIn(other.id)).toBeNull();
		expect((await unreadIn(thread.id))?.answer).toEqual(dana);
		await db.agentEntry.delete({where: {id: looking.id}});

		expect(unwrap(await markThreadRead(chat.id, answer?.id ?? ''))).toBe(true);
		expect(await unreadIn(thread.id)).toBeNull();

		// An entry of another chat's is not this chat's to be read up to.
		const elsewhere = await db.agentThread.create({
			data: {orgId, agentId, personaId: persona, userId, title: 'Find the invoices'},
		});
		const elsewhereAnswer = await db.agentEntry.create({
			data: {threadId: elsewhere.id, kind: 'assistant', text: 'Found them.'},
		});
		expect(unwrap(await markThreadRead(chat.id, elsewhereAnswer.id))).toBe(false);
		await db.agentThread.delete({where: {id: elsewhere.id}});
		expect((await lastAnswer())?.answer.text).toBe('Dana did.');
	});

	test('the member’s reply reads its thread, which isn’t unread while it works on it; what its agent says after is', async () => {
		const unreadIn = async (id: string) =>
			unwrap(await listAnswers(orgId, userId))
				.find((one) => one.personaId === chat.personaId)
				?.unread.find((one) => one.threadId === id) ?? null;
		const thread = await open('Which invoices are overdue?');
		const first = await claim(thread.id, 'worker-u');
		unwrap(
			await completeInference(
				first.id,
				'worker-u',
				thread.id,
				said('Three are.'),
				{end: {outcome: 'Three are.'}},
				readyForInference,
			),
		);
		expect((await unreadIn(thread.id))?.answer.text).toBe('Three are.');

		unwrap(await replyInThread(chat.id, thread.id, 'Which ones?', readyForInference));
		expect(await unreadIn(thread.id)).toBeNull();

		const next = await claim(thread.id, 'worker-u');
		unwrap(
			await completeInference(
				next.id,
				'worker-u',
				thread.id,
				said('March, April and May.'),
				{end: {outcome: 'Listed them.'}},
				readyForInference,
			),
		);
		expect((await unreadIn(thread.id))?.answer.text).toBe('March, April and May.');
	});

	test('an alert set in a thread is the thread’s: listed with it and with its persona, and when it fires it lands in the thread, taking it up', async () => {
		const thread = await open('Remind me about the pricing review tomorrow');
		const job = await claim(thread.id, 'worker-al');
		const set = {id: 'c1', name: 'set_alert', arguments: '{}'};
		unwrap(
			await completeInference(
				job.id,
				'worker-al',
				thread.id,
				{...said('Setting it.'), toolCalls: [set]},
				{plans: {c1: {kind: 'job', runAt: new Date()}}},
				readyForInference,
			),
		);
		const tool = await db.agentJob.findFirstOrThrow({
			where: {threadId: thread.id, kind: 'tool', status: 'queued'},
		});
		await db.agentJob.update({
			where: {id: tool.id},
			data: {status: 'running', claimedBy: 'worker-al'},
		});
		const at = new Date(Date.now() + 86_400_000);
		unwrap(
			await completeSetAlert(
				{jobId: tool.id, workerId: 'worker-al', threadId: thread.id, callId: 'c1'},
				{kind: 'time', opens: 'this_thread', title: 'Pricing review', brief: 'Remind them.', at},
				(made) => `Set ${made.id}.`,
				readyForInference,
			),
		);
		const next = await claim(thread.id, 'worker-al2');
		unwrap(
			await completeInference(
				next.id,
				'worker-al2',
				thread.id,
				said('Set for tomorrow.'),
				{end: {outcome: 'Set for tomorrow.'}},
				readyForInference,
			),
		);
		expect((await taskOf(thread)).finishedAt).not.toBeNull();

		// The member's alerts have it, with the thread it was set in, where it comes, and whom with.
		const alerts = unwrap(await listMemberAlerts(orgId, userId));
		expect(
			alerts.map((one) => [one.threadId, one.title, one.thread?.title, one.persona.id]),
		).toEqual([
			[thread.id, 'Pricing review', 'Remind me about the pricing review tomorrow', chat.personaId],
		]);
		const alert = alerts[0];
		if (!alert) {
			throw new Error('no alert');
		}
		expect(
			unwrap(
				await fireAlert(
					alert,
					{text: 'The alert “Pricing review” is due now.', opening: null},
					null,
					readyForInference,
				),
			),
		).toBe(true);
		expect(unwrap(await listEntries(thread.id)).at(-1)).toMatchObject({
			kind: 'event',
			text: 'The alert “Pricing review” is due now.',
		});
		expect((await taskOf(thread)).finishedAt).toBeNull();
		expect(await openTurns(thread.id)).toBe(1);
		expect(unwrap(await listEntries(chat.id))).toEqual([]);
		expect(await openTurns(chat.id)).toBe(0);
	});

	// Ends the thread's queued turn with an answer of `text`, as `workerId`.
	async function answer(thread: ThreadRow, workerId: string, text: string): Promise<void> {
		const job = await claim(thread.id, workerId);
		unwrap(
			await completeInference(
				job.id,
				workerId,
				thread.id,
				said(text),
				{end: {outcome: text}},
				readyForInference,
			),
		);
	}

	test('the member’s threads are listed for their Chat connection whichever persona each is with, the one opened last first, by their rows alone, searched, and one is read whole', async () => {
		const first = await open('Chat connection: find the invoices');
		await answer(first, 'worker-cc1', 'Which month?');
		const answered = unwrap(await listEntries(first.id)).at(-1)?.createdAt ?? new Date(0);
		const second = await open('Chat connection: book a room');
		const everything = {search: null, skip: 0, take: 10};

		const mine = async (query: Partial<Parameters<typeof listMemberThreads>[2]> = {}) => {
			const narrowed = {...everything, search: 'chat connection', ...query};
			return unwrap(await listMemberThreads(orgId, userId, narrowed))?.threads ?? [];
		};

		const both = await mine();
		expect(both.map((thread) => thread.id)).toEqual([second.id, first.id]);
		expect(both[1]).toEqual({
			id: first.id,
			personaId: chat.personaId,
			personaName: 'Finance',
			title: 'Chat connection: find the invoices',
			createdAt: expect.any(Date),
			last: {createdAt: answered},
		});
		expect(unwrap(await listMemberThreads(orgId, userId, everything))?.orgSlug).toBe(
			`chat-threads-test-${stamp}`,
		);

		// By the words of its title, in any case, and a page at a time.
		expect((await mine({search: 'BOOK A ROOM'})).map((thread) => thread.id)).toEqual([second.id]);
		expect((await mine({skip: 1, take: 1})).map((thread) => thread.id)).toEqual([first.id]);
		// Nobody else's, and no other organization's.
		expect(unwrap(await listMemberThreads(orgId, 'another-user', everything))?.threads).toEqual([]);
		expect(unwrap(await listMemberThreads('no-such-org', userId, everything))).toBeNull();

		// One of theirs is read whole, as its chat reads it; never the chat itself, or another's.
		const read = unwrap(await getMemberThread({orgId, userId}, first.id, []));
		expect(read?.entries.map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'Chat connection: find the invoices'],
			['assistant', 'Which month?'],
		]);
		expect(unwrap(await getMemberThread({orgId, userId}, chat.id, []))).toBeNull();
		expect(unwrap(await getMemberThread({orgId, userId: 'another-user'}, first.id, []))).toBeNull();

		expect(unwrap(await getThreadPlace(orgId, chat.personaId))).toEqual({
			orgSlug: `chat-threads-test-${stamp}`,
			personaName: 'Finance',
		});
		expect(unwrap(await getThreadPlace(orgId, 'no-such-persona'))).toBeNull();
		expect(unwrap(await getOrgSlug(orgId))).toBe(`chat-threads-test-${stamp}`);
		expect(unwrap(await getOrgSlug('no-such-org'))).toBeNull();
		await db.agentJob.updateMany({where: {threadId: second.id}, data: {status: 'done'}});
	});

	test('a member’s Chat connection, made with their membership, is given to the organization’s built-in agent alone', async () => {
		await db.$transaction((tx) =>
			createStarterConnections(
				tx,
				[{integrationId: 'chat', defaults: [], builtInGrants: ['readThreads', 'readAlerts']}],
				{
					orgId,
					userId,
					name: 'Chat threads test',
				},
			),
		);
		const connections = await db.connection.findMany({
			where: {orgId, integrationId: 'chat'},
			select: {id: true, ownerUserId: true, account: true, name: true, defaults: true},
		});
		expect(connections).toEqual([
			{
				id: expect.any(String),
				ownerUserId: userId,
				account: 'Chat threads test',
				name: null,
				defaults: [],
			},
		]);
		const grants = await db.agentGrant.findMany({
			where: {connectionId: connections[0]?.id ?? ''},
			select: {agentId: true, actionId: true, allowed: true},
			orderBy: {actionId: 'asc'},
		});
		expect(grants).toEqual([
			{agentId, actionId: 'readAlerts', allowed: true},
			{agentId, actionId: 'readThreads', allowed: true},
		]);
	});
});
