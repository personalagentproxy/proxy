import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {readyForInference} from '@proxy/utils/harness';

import {db} from '.';
import {completeSetAlert, fireAlert, listChatAlerts, listMemberAlerts} from './alerts';
import {getOrgSlug} from './chat';
import {createStarterConnections} from './organization';
import {
	addDraftAttachment,
	appendTurnEntries,
	completeInference,
	createPersona,
	ensureMemberChat,
	failJob,
	getChat,
	getMemberChat,
	listAnswers,
	listDraftAttachments,
	listEntries,
	listPersonas,
	lockThread,
	markChatRead,
	postMessage,
	saveChatDraft,
	type EntryRow,
	type JobRow,
	type TaskWork,
	type ThreadRow,
} from './harness';

// A member's chat with a persona, against a database, as harness.test.ts runs: with `bun run
// test:db` from the repository's root; skipped without DATABASE_URL. Everything made here is one
// organization's, deleted at the end. The agent is woken as the api wakes it (@proxy/utils/harness
// readyForInference). A job is claimed here by its chat rather than as the worker claims the next
// one due, so that nothing another test left queued is taken. Each test talks to a persona of its
// own, so each chat starts empty.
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

// The piece of work a message is, as the api composes it from what was said.
function workOf(text: string): TaskWork {
	return {title: text, goal: text};
}

const TWENTY_ONE_MINUTES = 21 * 60 * 1000;

describe.skipIf(!databaseUrl)('a member’s chat, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';
	let agentId = '';

	beforeAll(async () => {
		const user = await db.user.create({data: {email: `chat-test-${stamp}@example.test`}});
		userId = user.id;
		const org = await db.organization.create({
			data: {name: 'Chat test', slug: `chat-test-${stamp}`, ownerUserId: userId},
		});
		orgId = org.id;
		const agent = await db.agent.create({
			data: {
				orgId,
				providerId: 'proxy',
				name: 'Built in',
				username: `chat-test-${stamp}`,
				passwordHash: '',
			},
		});
		agentId = agent.id;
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

	// The member's chat with a new persona of theirs, named `name`.
	async function newChat(name: string): Promise<ThreadRow> {
		const look = {nose: 0.5, noseOut: 0.3, eye: 25, eyeTheta: 50, eyeLat: 8, eyes: 2 as const};
		const persona = unwrap(await createPersona(orgId, userId, {name, look, color: 'teal'}));
		return unwrap(await ensureMemberChat({orgId, agentId, personaId: persona.id, userId}));
	}

	// What the member says in the chat, from its own input unless `fromInput` says otherwise, which
	// wakes it.
	async function post(
		chat: ThreadRow,
		text: string,
		work: TaskWork = workOf(text),
		attachments: Parameters<typeof postMessage>[4] = [],
		fromInput = true,
	): Promise<EntryRow> {
		const entry = unwrap(
			await postMessage(chat.id, text, work, readyForInference, attachments, fromInput),
		);
		if (!entry) {
			throw new Error('no chat');
		}
		return entry;
	}

	// The chat's turn queued, claimed by `workerId`.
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

	// Ends the chat's queued turn with an answer of `text`, as `workerId`.
	async function answer(chat: ThreadRow, workerId: string, text: string): Promise<void> {
		const job = await claim(chat.id, workerId);
		unwrap(
			await completeInference(
				job.id,
				workerId,
				chat.id,
				said(text),
				{end: {outcome: text}},
				readyForInference,
			),
		);
	}

	// The chat's turns still to run or running.
	function openTurns(threadId: string) {
		return db.agentJob.count({
			where: {threadId, kind: {in: ['inference', 'wake']}, status: {in: ['queued', 'running']}},
		});
	}

	// The chat's task as it is now.
	async function taskOf(chat: ThreadRow) {
		const now = await db.agentThread.findUniqueOrThrow({where: {id: chat.id}});
		return db.agentTask.findUniqueOrThrow({where: {id: now.taskId ?? ''}});
	}

	test('the member’s message lands in their chat with their files and wakes its agent, its task made for it; what they typed and the files in its input go with it, and the chat is read up to it', async () => {
		const chat = await newChat('Finance');
		expect(chat).toMatchObject({subAgentOfId: null, title: null, taskId: null, userId});
		// Their chat is the one there is, however often it is asked for.
		expect(
			unwrap(await ensureMemberChat({orgId, agentId, personaId: chat.personaId, userId})).id,
		).toBe(chat.id);
		expect(unwrap(await getMemberChat(chat.personaId, userId))?.id).toBe(chat.id);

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
		const {text: _text, cut: _cut, ...waiting} = file;
		unwrap(await saveChatDraft(chat.id, 'Find the pricing review with Dana'));
		unwrap(await addDraftAttachment(chat.id, waiting, 5));

		const entry = await post(
			chat,
			'Find the pricing review with Dana',
			{title: 'Pricing review with Dana', goal: 'Find the pricing review with Dana'},
			[file],
		);
		expect(entry).toMatchObject({
			threadId: chat.id,
			kind: 'person',
			text: 'Find the pricing review with Dana',
			pending: false,
		});
		expect(await taskOf(chat)).toMatchObject({
			title: 'Pricing review with Dana',
			goal: 'Find the pricing review with Dana',
			ownerUserId: userId,
			personaId: chat.personaId,
			agentId,
			parentId: null,
			via: 'harness',
			finishedAt: null,
		});
		expect(await openTurns(chat.id)).toBe(1);
		const after = await db.agentThread.findUniqueOrThrow({where: {id: chat.id}});
		expect(after.draft).toBeNull();
		expect(after.readSeq).toBeGreaterThanOrEqual(entry.seq);
		expect(unwrap(await listDraftAttachments(chat.id))).toEqual([]);

		const shown = unwrap(await getChat(chat.id, []));
		expect(shown?.state).toEqual({kind: 'working'});
		expect(shown?.alerts).toBe(0);
		expect(shown?.subAgents).toEqual([]);
		expect(shown?.attachments).toEqual([{...file, entryId: entry.id, gone: true}]);
		// Each entry as the chat shows it, without what the model was sent for it.
		expect(Object.keys(shown?.entries[0] ?? {}).toSorted()).toEqual(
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

		// Only a chat is said something in: no sub-agent, and nothing that isn't there.
		const sub = await db.agentThread.create({
			data: {
				orgId,
				agentId,
				personaId: chat.personaId,
				userId,
				subAgentOfId: chat.id,
				title: 'Read it',
			},
		});
		expect(unwrap(await postMessage(sub.id, 'Hi', workOf('Hi'), readyForInference))).toBeNull();
		expect(
			unwrap(await postMessage('no-such-chat', 'Hi', workOf('Hi'), readyForInference)),
		).toBeNull();
		expect(unwrap(await getChat(sub.id, []))).toBeNull();
		expect(unwrap(await getChat('no-such-chat', []))).toBeNull();
		await db.agentThread.delete({where: {id: sub.id}});

		await answer(chat, 'worker-open', 'Found it.');
		expect(unwrap(await getChat(chat.id, []))?.state).toEqual({kind: 'stopped'});
	});

	test('a message sent from elsewhere, as from the command bar, leaves what the member typed in the chat and the files in its input', async () => {
		const chat = await newChat('Errands');
		const waiting = {
			connectionId: 'drive-1',
			fileId: 'list-1',
			version: 'v1',
			name: 'list.txt',
			type: 'text/plain',
			size: 12,
		};
		unwrap(await saveChatDraft(chat.id, 'Half a thought'));
		unwrap(await addDraftAttachment(chat.id, waiting, 5));

		const entry = await post(chat, 'Book the dentist', workOf('Book the dentist'), [], false);

		const after = await db.agentThread.findUniqueOrThrow({where: {id: chat.id}});
		expect(after.draft).toBe('Half a thought');
		expect(after.readSeq).toBeGreaterThanOrEqual(entry.seq);
		expect(unwrap(await listDraftAttachments(chat.id))).toEqual([waiting]);
	});

	test('an answer without calls ends the turn, its task finished with the outcome; a message within 20 minutes takes the same task up, and one that came meanwhile is read next', async () => {
		const chat = await newChat('Invoices');
		await post(chat, 'List the invoices from Dana');
		await answer(chat, 'worker-a', 'Three invoices.');
		const first = await taskOf(chat);
		expect(first).toMatchObject({outcome: 'Three invoices.', title: 'List the invoices from Dana'});
		expect(first.finishedAt).not.toBeNull();
		expect(await openTurns(chat.id)).toBe(0);

		// The member says more: the same task is under way again, whatever the message is about.
		await post(chat, 'And from before October?', {title: 'October', goal: 'Before October'});
		expect(await taskOf(chat)).toMatchObject({
			id: first.id,
			title: 'List the invoices from Dana',
			finishedAt: null,
			outcome: null,
		});
		const second = await claim(chat.id, 'worker-b');
		// Another message lands while it answers, pending, and is read next.
		const meanwhile = await post(chat, 'Only paid ones.');
		expect(meanwhile.pending).toBe(true);
		unwrap(
			await completeInference(
				second.id,
				'worker-b',
				chat.id,
				said('Two more.'),
				{end: {outcome: 'Two more.'}},
				readyForInference,
			),
		);

		expect((await taskOf(chat)).finishedAt).toBeNull();
		expect(unwrap(await listEntries(chat.id)).map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'List the invoices from Dana'],
			['assistant', 'Three invoices.'],
			['person', 'And from before October?'],
			['assistant', 'Two more.'],
			['person', 'Only paid ones.'],
		]);
		expect(await openTurns(chat.id)).toBe(1);
		await answer(chat, 'worker-c', 'One is paid.');
		expect(await taskOf(chat)).toMatchObject({id: first.id, outcome: 'One is paid.'});
	});

	test('a message after the task ended more than 20 minutes ago makes a new task of what it says, the old one left as it was', async () => {
		const chat = await newChat('Budget');
		await post(chat, 'Sum up the travel costs', {title: 'Travel costs', goal: 'Sum them up'});
		await answer(chat, 'worker-n1', 'Twelve hundred.');
		const ended = await taskOf(chat);
		const longAgo = new Date(Date.now() - TWENTY_ONE_MINUTES);
		await db.agentTask.update({
			where: {id: ended.id},
			data: {finishedAt: longAgo, lastActiveAt: longAgo},
		});

		await post(chat, 'Draft next year’s budget', {title: 'Budget', goal: 'Draft next year’s'});
		const renewed = await taskOf(chat);
		expect(renewed.id).not.toBe(ended.id);
		expect(renewed).toMatchObject({
			title: 'Budget',
			goal: 'Draft next year’s',
			parentId: null,
			personaId: chat.personaId,
			finishedAt: null,
			outcome: null,
		});
		expect(await db.agentTask.findUniqueOrThrow({where: {id: ended.id}})).toMatchObject({
			title: 'Travel costs',
			outcome: 'Twelve hundred.',
			finishedAt: longAgo,
		});
		await answer(chat, 'worker-n2', 'Drafted.');
	});

	test('a message wakes a chat asleep now', async () => {
		const chat = await newChat('Sleeper');
		await post(chat, 'Check the invoices again in an hour');
		const job = await claim(chat.id, 'worker-s');
		const sleep = {id: 'c1', name: 'sleep_until', arguments: '{"seconds":3600}'};
		const wakeAt = new Date(Date.now() + 3_600_000);
		unwrap(
			await completeInference(
				job.id,
				'worker-s',
				chat.id,
				{...said(''), toolCalls: [sleep]},
				{plans: {c1: {kind: 'job', runAt: wakeAt}}},
				readyForInference,
			),
		);
		expect(unwrap(await getChat(chat.id, []))?.state).toEqual({kind: 'asleep', until: wakeAt});

		await post(chat, 'Check now instead.');
		const sleeping = await db.agentJob.findFirstOrThrow({where: {threadId: chat.id, kind: 'tool'}});
		expect(sleeping.runAt.getTime()).toBeLessThanOrEqual(Date.now());
		expect(unwrap(await getChat(chat.id, []))?.state).toEqual({kind: 'working'});
		await db.agentJob.updateMany({where: {threadId: chat.id}, data: {status: 'done'}});
	});

	test('a turn that failed answers the member with the failure and ends the turn', async () => {
		const chat = await newChat('Failing');
		await post(chat, 'Summarize the pricing review');
		const job = await claim(chat.id, 'worker-f');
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
			unwrap(await listEntries(chat.id)).map((entry) => [entry.kind, entry.text, entry.isError]),
		).toEqual([
			['person', 'Summarize the pricing review', false],
			['assistant', text, true],
		]);
		expect(await taskOf(chat)).toMatchObject({outcome: text});
		expect(await openTurns(chat.id)).toBe(0);
	});

	test('the chat shows what the member sees of it: what they said, its events, the answers in words and those that made a call named, not the other calls or what they answered; and how many alerts come to it', async () => {
		const chat = await newChat('Calendar');
		await post(chat, 'Move the pricing review to Friday');
		const job = await claim(chat.id, 'worker-l');
		const told = {
			id: 'c1',
			name: 'send_to_person',
			arguments: '{"text":"Looking at the calendar."}',
		};
		const script = {id: 'c2', name: 'script', arguments: '{"code":"return 1"}'};
		unwrap(
			await appendTurnEntries(job.id, 'worker-l', chat.id, [
				{kind: 'assistant', text: '', toolCalls: [told, script]},
				{kind: 'tool_result', callId: 'c1', text: 'Sent.', isError: false},
				{kind: 'tool_result', callId: 'c2', text: '1', isError: false},
			]),
		);
		unwrap(
			await completeInference(
				job.id,
				'worker-l',
				chat.id,
				said('Moved it to Friday.'),
				{end: {outcome: 'Moved it to Friday.'}},
				readyForInference,
			),
		);
		await db.agentAlert.create({
			data: {
				orgId,
				userId,
				chatId: chat.id,
				threadId: chat.id,
				title: 'Friday',
				brief: 'Remind them.',
			},
		});

		const shown = unwrap(await getChat(chat.id, ['send_to_person']));
		expect(shown?.state).toEqual({kind: 'stopped'});
		expect(shown?.alerts).toBe(1);
		expect(shown?.entries.map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'Move the pricing review to Friday'],
			['assistant', ''],
			['assistant', 'Moved it to Friday.'],
		]);
		expect(unwrap(await getChat(chat.id, []))?.entries).toHaveLength(2);
	});

	test('the chat’s last message and its last answer in words are listed, one per persona: unread until read up to, never back, and ended once its turn is', async () => {
		const chat = await newChat('Answers');
		const persona = chat.personaId;
		const lastMessage = async () =>
			unwrap(await listPersonas(orgId, userId)).find((one) => one.id === persona)?.lastMessage;
		const answersOf = async () =>
			unwrap(await listAnswers(orgId, userId)).filter((one) => one.personaId === persona);
		const lastAnswer = async () => (await answersOf())[0];

		await post(chat, 'Who wrote about the pricing review?');
		expect((await lastMessage())?.text).toBe('Who wrote about the pricing review?');
		// Nothing answered yet: nothing to list.
		expect(await answersOf()).toEqual([]);

		await answer(chat, 'worker-r', 'Dana did.');
		const dana = unwrap(await listEntries(chat.id)).at(-1);
		expect(await lastMessage()).toMatchObject({kind: 'assistant', text: 'Dana did.'});
		expect(await answersOf()).toEqual([
			{
				personaId: persona,
				personaName: 'Answers',
				answer: {id: dana?.id ?? '', text: 'Dana did.'},
				unread: true,
				ended: true,
			},
		]);

		// Its turn has ended while it sleeps until later, and not while a job of it is due.
		const sleep = await db.agentJob.create({
			data: {threadId: chat.id, kind: 'wake', runAt: new Date(Date.now() + 60 * 60 * 1000)},
		});
		expect((await lastAnswer())?.ended).toBe(true);
		await db.agentJob.update({where: {id: sleep.id}, data: {runAt: new Date(Date.now() - 1000)}});
		expect((await lastAnswer())?.ended).toBe(false);
		await db.agentJob.update({where: {id: sleep.id}, data: {status: 'done'}});
		expect((await lastAnswer())?.ended).toBe(true);

		// An answer at work is unread too, not ended; read up to it, it is read.
		const looking = await db.agentEntry.create({
			data: {threadId: chat.id, kind: 'assistant', text: 'Looking.'},
		});
		const turn = await db.agentJob.create({data: {threadId: chat.id, kind: 'inference'}});
		expect(await lastAnswer()).toMatchObject({
			answer: {id: looking.id, text: 'Looking.'},
			unread: true,
			ended: false,
		});
		expect(unwrap(await markChatRead(chat.id, looking.id))).toBe(true);
		expect((await lastAnswer())?.unread).toBe(false);
		// Never back.
		expect(unwrap(await markChatRead(chat.id, dana?.id ?? ''))).toBe(true);
		expect((await lastAnswer())?.unread).toBe(false);
		await db.agentJob.update({where: {id: turn.id}, data: {status: 'done'}});

		// An answer of no words, as when the agent let an alert pass in silence, is no answer: the
		// one before stays the last, read as it was.
		await db.agentEntry.create({data: {threadId: chat.id, kind: 'assistant', text: ''}});
		expect(await answersOf()).toEqual([
			{
				personaId: persona,
				personaName: 'Answers',
				answer: {id: looking.id, text: 'Looking.'},
				unread: false,
				ended: true,
			},
		]);

		// An entry of another chat's is not this chat's to be read up to, and a sub-agent is no
		// chat to be read.
		const other = await newChat('Elsewhere');
		await post(other, 'Find the invoices');
		const elsewhere = unwrap(await listEntries(other.id)).at(-1);
		expect(unwrap(await markChatRead(chat.id, elsewhere?.id ?? ''))).toBe(false);
		const sub = await db.agentThread.create({
			data: {orgId, agentId, personaId: persona, userId, subAgentOfId: chat.id, title: 'Read'},
		});
		const subAnswer = await db.agentEntry.create({
			data: {threadId: sub.id, kind: 'assistant', text: 'Read it.'},
		});
		expect(unwrap(await markChatRead(sub.id, subAnswer.id))).toBe(false);
		expect(unwrap(await markChatRead(chat.id, 'no-such-entry'))).toBe(false);
		// What a sub-agent says is the chat's agent's to read, not an answer of the chat's.
		expect((await lastAnswer())?.answer.text).toBe('Looking.');
		await db.agentThread.delete({where: {id: sub.id}});
		await db.agentJob.updateMany({where: {threadId: other.id}, data: {status: 'done'}});
	});

	test('the member’s message reads the chat, which isn’t unread while its agent works on it; what the agent says after is', async () => {
		const chat = await newChat('Reading');
		const lastAnswer = async () =>
			unwrap(await listAnswers(orgId, userId)).find((one) => one.personaId === chat.personaId);
		await post(chat, 'Which invoices are overdue?');
		await answer(chat, 'worker-u', 'Three are.');
		expect(await lastAnswer()).toMatchObject({answer: {text: 'Three are.'}, unread: true});

		await post(chat, 'Which ones?');
		expect(await lastAnswer()).toMatchObject({
			answer: {text: 'Three are.'},
			unread: false,
			ended: false,
		});

		await answer(chat, 'worker-u', 'March, April and May.');
		expect(await lastAnswer()).toMatchObject({
			answer: {text: 'March, April and May.'},
			unread: true,
			ended: true,
		});
	});

	test('an alert set in the chat is the chat’s: listed with its persona and with the chat’s alerts, and when it fires it lands in the chat, its task taken up or made anew of what it is', async () => {
		const chat = await newChat('Reminders');
		await post(chat, 'Remind me about the pricing review tomorrow');
		const job = await claim(chat.id, 'worker-al');
		const set = {id: 'c1', name: 'set_alert', arguments: '{}'};
		unwrap(
			await completeInference(
				job.id,
				'worker-al',
				chat.id,
				{...said('Setting it.'), toolCalls: [set]},
				{plans: {c1: {kind: 'job', runAt: new Date()}}},
				readyForInference,
			),
		);
		const tool = await db.agentJob.findFirstOrThrow({
			where: {threadId: chat.id, kind: 'tool', status: 'queued'},
		});
		await db.agentJob.update({
			where: {id: tool.id},
			data: {status: 'running', claimedBy: 'worker-al'},
		});
		const at = new Date(Date.now() + 86_400_000);
		unwrap(
			await completeSetAlert(
				{jobId: tool.id, workerId: 'worker-al', threadId: chat.id, callId: 'c1'},
				{kind: 'time', title: 'Pricing review', brief: 'Remind them.', at, every: null},
				(made) => `Set ${made.id}.`,
				readyForInference,
			),
		);
		await answer(chat, 'worker-al2', 'Set for tomorrow.');
		const first = await taskOf(chat);
		expect(first.finishedAt).not.toBeNull();

		// The member's alerts have it, with the persona whose chat it comes to.
		const alerts = unwrap(await listMemberAlerts(orgId, userId)).filter(
			(one) => one.chatId === chat.id,
		);
		expect(alerts.map((one) => [one.chatId, one.title, one.persona.id, one.persona.name])).toEqual([
			[chat.id, 'Pricing review', chat.personaId, 'Reminders'],
		]);
		expect(unwrap(await listChatAlerts(chat.id)).map((one) => one.title)).toEqual([
			'Pricing review',
		]);
		const alert = alerts[0];
		if (!alert) {
			throw new Error('no alert');
		}

		// Its task ended long ago: the alert makes one of its own, as the api composes it.
		const longAgo = new Date(Date.now() - TWENTY_ONE_MINUTES);
		await db.agentTask.update({
			where: {id: first.id},
			data: {finishedAt: longAgo, lastActiveAt: longAgo},
		});
		expect(
			unwrap(
				await fireAlert(
					alert,
					'The alert “Pricing review” is due now.',
					{title: 'Pricing review', goal: 'Remind them.'},
					null,
					readyForInference,
				),
			),
		).toBe(true);
		expect(unwrap(await listEntries(chat.id)).at(-1)).toMatchObject({
			kind: 'event',
			text: 'The alert “Pricing review” is due now.',
		});
		const renewed = await taskOf(chat);
		expect(renewed.id).not.toBe(first.id);
		expect(renewed).toMatchObject({
			title: 'Pricing review',
			goal: 'Remind them.',
			finishedAt: null,
		});
		expect(await openTurns(chat.id)).toBe(1);
		expect(unwrap(await listChatAlerts(chat.id))).toEqual([]);
		await db.agentJob.updateMany({where: {threadId: chat.id}, data: {status: 'done'}});
	});

	test('a sub-agent is locked by its chat’s row, and given as it is', async () => {
		const chat = await newChat('Locks');
		const sub = await db.agentThread.create({
			data: {
				orgId,
				agentId,
				personaId: chat.personaId,
				userId,
				subAgentOfId: chat.id,
				title: 'Read the contract',
			},
		});
		// The chat's row is the one held (`COALESCE("subAgentOfId", "id")`); the test database runs
		// one connection, so no other transaction can be seen to wait for it here.
		expect(await db.$transaction((tx) => lockThread(tx, sub.id))).toMatchObject({
			id: sub.id,
			subAgentOfId: chat.id,
			title: 'Read the contract',
		});
		expect(await db.$transaction((tx) => lockThread(tx, chat.id))).toMatchObject({
			id: chat.id,
			subAgentOfId: null,
		});
		expect(await db.$transaction((tx) => lockThread(tx, 'no-such-thread'))).toBeNull();
		await db.agentThread.delete({where: {id: sub.id}});
	});

	test('the organization’s address is read by its id', async () => {
		expect(unwrap(await getOrgSlug(orgId))).toBe(`chat-test-${stamp}`);
		expect(unwrap(await getOrgSlug('no-such-org'))).toBeNull();
	});

	test('a member’s Chat connection, made with their membership, is given to the organization’s built-in agent alone', async () => {
		await db.$transaction((tx) =>
			createStarterConnections(
				tx,
				[{integrationId: 'chat', defaults: [], builtInGrants: ['readAlerts', 'cancelAlerts']}],
				{orgId, userId, name: 'Chat test'},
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
				account: 'Chat test',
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
			{agentId, actionId: 'cancelAlerts', allowed: true},
			{agentId, actionId: 'readAlerts', allowed: true},
		]);
	});
});
