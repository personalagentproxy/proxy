import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {readyForInference} from '@proxy/utils/harness';

import {db} from '.';
import {listChatAlerts, setAlertInline} from './alerts';
import {
	type AfterAnswer,
	claimJob,
	type ClaimedJob,
	completeInference,
	ensureFirstPersona,
	ensureMemberChat,
	failJob,
	finishJob,
	getChat,
	getJobThread,
	getTaskThread,
	getThreadModel,
	listAnswers,
	listEntries,
	listSubAgents,
	type PersonaRow,
	postMessage,
	type SubAgentStart,
	tellParentInline,
	type ThreadEnd,
	type ThreadRow,
	wakeThread,
} from './harness';

// A chat's sub-agents, against a database: run with `bun run test:db` from the repository's
// root, which gives the tests a database of their own, since a running `bun run dev` claims the
// jobs they queue; skipped without DATABASE_URL. Everything made here is one organization's, deleted at the end.
const databaseUrl = process.env.DATABASE_URL;

function unwrap<T>(result: Result<T, ApiError>): T {
	if (result.isErr()) {
		throw new Error(JSON.stringify(result.error));
	}
	return result.value;
}

// The end of a turn that says `text`, as the api composes it (chat-rules.ts threadEnd).
function end(text: string, isError = false): ThreadEnd {
	return {
		outcome: text,
		toParent: {stopped: {text: `${text} (stopped)`, isError}, goingOn: {text, isError}},
	};
}

function said(text: string, toolCalls: Array<{id: string; name: string; arguments: string}> = []) {
	return {text, toolCalls, inputTokens: 1, outputTokens: 1, system: null};
}

describe.skipIf(!databaseUrl)('sub-agents, against the database', () => {
	const stamp = `${Date.now()}-${process.pid}`;
	let userId = '';
	let orgId = '';
	let agentId = '';
	let persona: PersonaRow;
	let chat: ThreadRow;
	let subAgentId = '';

	// Every job due now, each claimed by `workerId`, by the chat or the sub-agent it is of.
	async function claimDue(workerId: string): Promise<Map<string, ClaimedJob>> {
		const claimed = new Map<string, ClaimedJob>();
		for (;;) {
			const job = unwrap(await claimJob(workerId, 60_000));
			if (!job) {
				return claimed;
			}
			claimed.set(job.threadId, job);
		}
	}

	function start(callId: string): SubAgentStart {
		return {
			callId,
			title: 'Read the contract',
			model: 'fable',
			task: {
				orgId,
				agentId,
				ownerUserId: userId,
				personaId: chat.personaId,
				parentId: null,
				title: 'Read the contract',
				goal: 'Find the notice period.',
				via: 'harness',
			},
			entries: [{kind: 'person', text: 'Find the notice period.'}],
		};
	}

	beforeAll(async () => {
		const user = await db.user.create({data: {email: `sub-agents-test-${stamp}@example.test`}});
		userId = user.id;
		const org = await db.organization.create({
			data: {name: 'Sub-agents test', slug: `sub-agents-test-${stamp}`, ownerUserId: userId},
		});
		orgId = org.id;
		const agent = await db.agent.create({
			data: {
				orgId,
				providerId: 'built-in',
				name: 'Built in',
				username: `sub-agents-test-${stamp}`,
				passwordHash: '',
			},
		});
		agentId = agent.id;
		persona = unwrap(await ensureFirstPersona(orgId));
		chat = unwrap(await ensureMemberChat({orgId, agentId, personaId: persona.id, userId}));
		const work = {title: 'Contract', goal: 'Check the contract'};
		unwrap(await postMessage(chat.id, 'Check the contract', work, readyForInference));
		chat = unwrap(await getJobThread(chat.id)) ?? chat;
	});

	afterAll(async () => {
		if (orgId !== '') {
			await db.organization.delete({where: {id: orgId}});
		}
		await db.user.deleteMany({where: {id: userId}});
	});

	test('a chat’s call starts one: a row of its own under the chat, with its own task under the chat’s, woken by its brief', async () => {
		const jobs = await claimDue('w1');
		const job = jobs.get(chat.id);
		if (!job) {
			throw new Error('the chat was not woken');
		}
		const call = {id: 'c1', name: 'create_subagent', arguments: '{}'};
		const after: AfterAnswer = {
			plans: {c1: {kind: 'create_subagent', start: start('c1'), started: (id) => `Started ${id}.`}},
		};
		expect(
			unwrap(
				await completeInference(
					job.id,
					'w1',
					chat.id,
					said('Reading it.', [call]),
					after,
					readyForInference,
				),
			),
		).toBe(true);

		const entries = unwrap(await listEntries(chat.id));
		const result = entries.find((entry) => entry.kind === 'tool_result' && entry.callId === 'c1');
		subAgentId = result?.text.replace(/^Started (.*)\.$/, '$1') ?? '';
		const sub = unwrap(await getJobThread(subAgentId));
		expect(sub).toMatchObject({
			subAgentOfId: chat.id,
			parentCallId: 'c1',
			title: 'Read the contract',
		});
		expect(sub?.taskId).not.toBe(chat.taskId);
		// It runs on the model the call named, its persona's harness kept.
		expect(
			await db.agentThread.findUniqueOrThrow({
				where: {id: subAgentId},
				select: {chosenModel: true},
			}),
		).toEqual({chosenModel: 'fable'});
		// Its task is a sub-task of the chat's, so the activity log draws it under the chat's.
		expect(await db.agentTask.findUniqueOrThrow({where: {id: sub?.taskId ?? ''}})).toMatchObject({
			parentId: chat.taskId,
		});
		expect(unwrap(await listEntries(subAgentId)).map((entry) => [entry.kind, entry.text])).toEqual([
			['person', 'Find the notice period.'],
		]);
		// Its log is not the chat's.
		const shown = unwrap(await getChat(chat.id, ['create_subagent']));
		expect(
			shown?.entries
				.find((entry) => entry.kind === 'assistant')
				?.toolCalls?.map((made) => made.name),
		).toEqual(['create_subagent']);
		expect(
			unwrap(await listSubAgents(chat.id)).map((listed) => [listed.id, listed.state.kind]),
		).toEqual([[subAgentId, 'working']]);
	});

	test('what it says as its turn ends lands in the chat as an event on the call that started it, which wakes the chat, and its task is finished', async () => {
		const jobs = await claimDue('w1');
		const parentJob = jobs.get(chat.id);
		const subJob = jobs.get(subAgentId);
		if (!parentJob || !subJob) {
			throw new Error(`expected both to be at work, got ${[...jobs.keys()].join(', ')}`);
		}
		// The chat's agent answers first, telling the person it is looking, which ends its turn.
		expect(
			unwrap(
				await completeInference(
					parentJob.id,
					'w1',
					chat.id,
					said('Looking into it.'),
					{end: end('Looking into it.')},
					readyForInference,
				),
			),
		).toBe(true);
		// Its sub-agent is still at work, so the chat's task, which the sub-agent's is under, stays under way.
		expect(
			(await db.agentTask.findUniqueOrThrow({where: {id: chat.taskId ?? ''}})).finishedAt,
		).toBeNull();
		// And the chat is shown at work, its answer not the end of its turn, since its sub-agent does its work.
		expect(unwrap(await getChat(chat.id, []))?.state).toEqual({kind: 'working'});
		expect(
			unwrap(await listAnswers(orgId, userId)).find((one) => one.personaId === persona.id),
		).toMatchObject({answer: {text: 'Looking into it.'}, ended: false});
		expect(
			unwrap(
				await completeInference(
					subJob.id,
					'w1',
					subAgentId,
					said('Notice is 90 days.'),
					{end: end('Notice is 90 days.')},
					readyForInference,
				),
			),
		).toBe(true);

		const told = unwrap(await listEntries(chat.id)).at(-1);
		expect(told).toMatchObject({kind: 'event', callId: 'c1'});
		expect(told?.text).toContain('Notice is 90 days. (stopped)');
		expect(told?.text).toContain(subAgentId);
		const subTask = await db.agentTask.findUniqueOrThrow({
			where: {id: unwrap(await getJobThread(subAgentId))?.taskId ?? ''},
		});
		expect(subTask).toMatchObject({outcome: 'Notice is 90 days.'});
		expect(subTask.finishedAt).not.toBeNull();
		expect(unwrap(await listSubAgents(chat.id)).map((listed) => listed.state.kind)).toEqual([
			'stopped',
		]);
		expect([...(await claimDue('w1')).keys()]).toEqual([chat.id]);
	});

	test('the chat’s agent messages it, which takes it up again, answered with what it was up to', async () => {
		const job = await db.agentJob.findFirstOrThrow({
			where: {threadId: chat.id, status: 'running'},
		});
		const call = {id: 'c2', name: 'send_to_subagent', arguments: '{}'};
		const after: AfterAnswer = {
			plans: {
				c2: {
					kind: 'send_to_subagent',
					subAgentId,
					entry: {kind: 'person', text: 'And the renewal date?'},
					sent: (subAgent) => ({
						text: subAgent ? subAgent.state.kind : 'none',
						isError: subAgent === null,
					}),
				},
			},
		};
		expect(
			unwrap(
				await completeInference(job.id, 'w1', chat.id, said('', [call]), after, readyForInference),
			),
		).toBe(true);
		expect(unwrap(await listEntries(chat.id)).at(-1)).toMatchObject({
			kind: 'tool_result',
			callId: 'c2',
			text: 'stopped',
			isError: false,
		});
		expect(unwrap(await listEntries(subAgentId)).at(-1)).toMatchObject({
			kind: 'person',
			text: 'And the renewal date?',
		});
		const subTask = await db.agentTask.findUniqueOrThrow({
			where: {id: unwrap(await getJobThread(subAgentId))?.taskId ?? ''},
		});
		expect(subTask.finishedAt).toBeNull();
	});

	test('it tells the chat something as it goes, mid-turn, and a turn of its that failed tells the chat so, held while the chat is at work', async () => {
		const jobs = await claimDue('w2');
		const subJob = jobs.get(subAgentId);
		const parentJob = jobs.get(chat.id);
		if (!subJob || !parentJob) {
			throw new Error('expected both to be at work');
		}
		expect(
			unwrap(
				await tellParentInline(
					{jobId: subJob.id, workerId: 'w2', threadId: subAgentId},
					{text: 'Halfway.', isError: false},
					readyForInference,
				),
			),
		).toBe(true);
		const note = {kind: 'end' as const, text: 'Failed.', end: end('Failed.', true)};
		expect(unwrap(await failJob(subJob.id, 'w2', 'boom', () => note, readyForInference))).toBe(
			true,
		);

		// The chat is at work: what came waits until its turn is written.
		const held = await db.agentEntry.findMany({
			where: {threadId: chat.id, pending: true},
			orderBy: {seq: 'asc'},
		});
		expect(held.map((entry) => [entry.kind, entry.callId])).toEqual([
			['event', 'c1'],
			['event', 'c1'],
		]);
		expect(held[0]?.text).toContain('Halfway.');
		expect(held[1]?.text).toContain('which failed');
		expect(held[1]?.text).toContain('Failed. (stopped)');

		expect(
			unwrap(
				await completeInference(
					parentJob.id,
					'w2',
					chat.id,
					said('Still reading.'),
					{end: end('Still reading.')},
					readyForInference,
				),
			),
		).toBe(true);
		expect(await db.agentEntry.count({where: {threadId: chat.id, pending: true}})).toBe(0);
		expect(
			unwrap(await listEntries(chat.id))
				.slice(-2)
				.map((entry) => entry.kind),
		).toEqual(['event', 'event']);
	});

	test('a chat tells nobody as its turn ends', async () => {
		const jobs = await claimDue('w3');
		const job = jobs.get(chat.id);
		if (!job) {
			throw new Error('the chat was not woken');
		}
		const before = await db.agentEntry.count({
			where: {threadId: {not: chat.id}, thread: {orgId}},
		});
		expect(
			unwrap(
				await completeInference(
					job.id,
					'w3',
					chat.id,
					said('Notice is 90 days; renewal is in March.'),
					{end: end('Notice is 90 days; renewal is in March.')},
					readyForInference,
				),
			),
		).toBe(true);
		expect(await db.agentEntry.count({where: {threadId: {not: chat.id}, thread: {orgId}}})).toBe(
			before,
		);
		// No sub-agent has anything left to run, so the turn that ends finishes the chat's task.
		const after = unwrap(await getJobThread(chat.id));
		expect(
			(await db.agentTask.findUniqueOrThrow({where: {id: after?.taskId ?? ''}})).finishedAt,
		).not.toBeNull();
	});

	test('a sub-agent runs on its persona’s harness, with the model its call named, or its persona’s; the chat on its persona’s', async () => {
		const sub = unwrap(await getJobThread(subAgentId));
		if (!sub) {
			throw new Error('no sub-agent');
		}
		expect(unwrap(await getThreadModel(sub))).toEqual({
			harness: persona.harness,
			chatModel: 'fable',
		});
		await db.agentThread.update({where: {id: subAgentId}, data: {chosenModel: null}});
		expect(unwrap(await getThreadModel(sub))).toEqual({
			harness: persona.harness,
			chatModel: persona.chatModel,
		});
		await db.agentThread.update({where: {id: subAgentId}, data: {chosenModel: 'fable'}});
		expect(unwrap(await getThreadModel(chat))).toEqual({
			harness: persona.harness,
			chatModel: persona.chatModel,
		});
	});

	test('a sub-agent whose task ended long ago, messaged, takes a new one for the same work, under the chat’s task now', async () => {
		const longAgo = new Date(Date.now() - 21 * 60 * 1000);
		const before = unwrap(await getJobThread(subAgentId));
		const ended = before?.taskId ?? '';
		await db.agentTask.update({
			where: {id: ended},
			data: {finishedAt: longAgo, lastActiveAt: longAgo},
		});

		// The member says more: the chat's task, ended a moment ago, is taken up again.
		const work = {title: 'Renewal', goal: 'And the renewal terms?'};
		unwrap(await postMessage(chat.id, 'And the renewal terms?', work, readyForInference));
		const now = unwrap(await getJobThread(chat.id));
		expect(now?.taskId).toBe(chat.taskId);
		const job = (await claimDue('w4')).get(chat.id);
		if (!job) {
			throw new Error('the chat was not woken');
		}
		const call = {id: 'c3', name: 'send_to_subagent', arguments: '{}'};
		const after: AfterAnswer = {
			plans: {
				c3: {
					kind: 'send_to_subagent',
					subAgentId,
					entry: {kind: 'person', text: 'What are the renewal terms?'},
					sent: () => ({text: 'Sent.', isError: false}),
				},
			},
		};
		unwrap(
			await completeInference(job.id, 'w4', chat.id, said('', [call]), after, readyForInference),
		);

		const renewed = unwrap(await getJobThread(subAgentId))?.taskId ?? '';
		expect(renewed).not.toBe(ended);
		expect(await db.agentTask.findUniqueOrThrow({where: {id: renewed}})).toMatchObject({
			title: 'Read the contract',
			goal: 'Find the notice period.',
			parentId: now?.taskId,
			personaId: persona.id,
			ownerUserId: userId,
			finishedAt: null,
		});
		expect(await db.agentTask.findUniqueOrThrow({where: {id: ended}})).toMatchObject({
			finishedAt: longAgo,
		});
	});

	test('an alert a sub-agent sets is its chat’s; and a chat whose task ended long ago, told by its sub-agent, takes a new one for the same work', async () => {
		const jobs = await claimDue('w5');
		const chatJob = jobs.get(chat.id);
		const subJob = jobs.get(subAgentId);
		if (!chatJob || !subJob) {
			throw new Error(`expected both to be at work, got ${[...jobs.keys()].join(', ')}`);
		}
		const at = new Date(Date.now() + 60 * 60 * 1000);
		const made = unwrap(
			await setAlertInline(
				{jobId: subJob.id, workerId: 'w5', threadId: subAgentId},
				{kind: 'time', title: 'Renewal', brief: 'Remind them.', at, every: null},
			),
		);
		expect(made?.chatId).toBe(chat.id);
		expect(unwrap(await listChatAlerts(chat.id)).map((alert) => alert.id)).toEqual([
			made?.id ?? '',
		]);

		unwrap(
			await completeInference(
				chatJob.id,
				'w5',
				chat.id,
				said('Asking about the renewal.'),
				{end: end('Asking about the renewal.')},
				readyForInference,
			),
		);
		const longAgo = new Date(Date.now() - 21 * 60 * 1000);
		const ended = unwrap(await getJobThread(chat.id))?.taskId ?? '';
		const old = await db.agentTask.update({
			where: {id: ended},
			data: {finishedAt: longAgo, lastActiveAt: longAgo},
		});
		unwrap(
			await completeInference(
				subJob.id,
				'w5',
				subAgentId,
				said('Renewal is in March.'),
				{end: end('Renewal is in March.')},
				readyForInference,
			),
		);

		const renewed = unwrap(await getJobThread(chat.id))?.taskId ?? '';
		expect(renewed).not.toBe(ended);
		expect(await db.agentTask.findUniqueOrThrow({where: {id: renewed}})).toMatchObject({
			title: old.title,
			goal: old.goal,
			parentId: null,
			finishedAt: null,
		});
		expect(unwrap(await listEntries(chat.id)).at(-1)?.text).toContain('Renewal is in March.');

		// Left with nothing due for the tests that follow.
		for (const left of (await claimDue('w6')).values()) {
			unwrap(await finishJob(left.id, 'w6'));
		}
	});

	test('a sub-agent is found by the task it makes its calls for now, and woken from outside by an event, as a browser tab it waits on given back', async () => {
		const sub = unwrap(await getJobThread(subAgentId));
		const taskId = sub?.taskId ?? '';
		expect(unwrap(await getTaskThread(agentId, taskId))).toBe(subAgentId);
		const chatTask = unwrap(await getJobThread(chat.id))?.taskId ?? '';
		expect(unwrap(await getTaskThread(agentId, chatTask))).toBe(chat.id);
		expect(unwrap(await getTaskThread('another-agent', taskId))).toBeNull();
		expect(unwrap(await getTaskThread(agentId, 'no-such-task'))).toBeNull();

		// Stopped, its task finished long ago, as a person may come back to a tab days later.
		const longAgo = new Date(Date.now() - 21 * 60 * 1000);
		await db.agentTask.update({
			where: {id: taskId},
			data: {finishedAt: longAgo, lastActiveAt: longAgo},
		});
		const text = 'The person gave tab t-1 back, done with what you handed it to them for.';
		expect(unwrap(await wakeThread(subAgentId, text, readyForInference))).toBe(true);

		expect(unwrap(await listEntries(subAgentId)).at(-1)).toMatchObject({
			kind: 'event',
			text,
			callId: null,
			pending: false,
		});
		// It takes up the same work under a new task, and nothing lands in the chat until it speaks.
		const renewed = unwrap(await getJobThread(subAgentId))?.taskId ?? '';
		expect(renewed).not.toBe(taskId);
		expect(await db.agentTask.findUniqueOrThrow({where: {id: renewed}})).toMatchObject({
			title: 'Read the contract',
			finishedAt: null,
		});
		expect([...(await claimDue('w7')).keys()]).toEqual([subAgentId]);
		expect(unwrap(await getTaskThread(agentId, renewed))).toBe(subAgentId);
		expect(unwrap(await getTaskThread(agentId, taskId))).toBeNull();

		// Woken while at work, it reads the event once its turn ends.
		expect(unwrap(await wakeThread(subAgentId, 'Again.', readyForInference))).toBe(true);
		expect(unwrap(await listEntries(subAgentId)).at(-1)?.text).not.toBe('Again.');
		expect(await db.agentEntry.count({where: {threadId: subAgentId, pending: true}})).toBe(1);

		expect(unwrap(await wakeThread('no-such-thread', text, readyForInference))).toBe(false);

		for (const left of await db.agentJob.findMany({
			where: {thread: {orgId}, status: 'running'},
		})) {
			unwrap(await finishJob(left.id, 'w7'));
		}
	});
});
