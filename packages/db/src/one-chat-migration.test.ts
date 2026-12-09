import {readdirSync, readFileSync} from 'node:fs';

import {PGlite} from '@electric-sql/pglite';
import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

// The migration that makes each chat one conversation (v078), run on rows of the shape before it:
// a database of its own, in this process, which PGlite keeps in memory, made with every migration
// before it, as reshape-chats-migration.test.ts runs v063. Nothing here needs the local database.
// The rows are read in SQL, since the client knows only the schema of now.
const MIGRATION = 'v078_make_each_chat_one_conversation';

const migrations = new URL('../prisma/migrations/', import.meta.url);

function migrationSql(name: string): string {
	return readFileSync(new URL(`${name}/migration.sql`, migrations), 'utf8');
}

// Prisma applies the migrations in the order their names sort as text (migrations.test.ts).
const before = readdirSync(migrations, {withFileTypes: true})
	.filter((entry) => entry.isDirectory() && entry.name < MIGRATION)
	.map((entry) => entry.name)
	.sort();

type Value = string | number | boolean | null;

const pg = new PGlite();

async function insert(table: string, row: Record<string, Value>): Promise<void> {
	const columns = Object.keys(row);
	await pg.query(
		`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
		Object.values(row),
	);
}

async function rows<T>(sql: string, params: Value[] = []): Promise<T[]> {
	return (await pg.query<T>(sql, params)).rows;
}

// A time as a column without a time zone keeps it, and as it reads as text: the UTC wall clock,
// as Prisma writes one.
function wallClock(time: Date): string {
	return time.toISOString().slice(0, 19).replace('T', ' ');
}

// A time of the fixtures', `seconds` after the first, long before now.
function at(seconds: number): string {
	return wallClock(new Date(Date.UTC(2026, 2, 2, 9, 0, seconds)));
}

async function thread(id: string, fields: Record<string, Value>): Promise<void> {
	await insert('AgentThread', {
		id,
		orgId: 'org',
		agentId: 'agent',
		personaId: 'general',
		userId: 'dana',
		createdAt: at(0),
		...fields,
	});
}

async function task(id: string, title: string, fields: Record<string, Value> = {}): Promise<void> {
	await insert('AgentTask', {
		id,
		orgId: 'org',
		agentId: 'agent',
		ownerUserId: 'dana',
		personaId: 'general',
		title,
		goal: title,
		via: 'harness',
		createdAt: at(0),
		lastActiveAt: at(0),
		...fields,
	});
}

// An entry of a log, with a file attached to it, and a job of the log with what happened to it.
async function logOf(threadId: string, seq: number): Promise<void> {
	const entryId = `entry-${threadId}`;
	await insert('AgentEntry', {id: entryId, seq, threadId, kind: 'person', text: 'Hello'});
	await insert('AgentEntryAttachment', {
		id: `file-${threadId}`,
		entryId,
		threadId,
		position: 0,
		connectionId: 'drive',
		fileId: `file-${threadId}`,
		version: 'v1',
		name: 'notes.txt',
		type: 'text/plain',
		size: 4,
	});
	await insert('AgentJob', {id: `job-${threadId}`, threadId, kind: 'inference'});
	await insert('AgentJobEvent', {
		id: `event-${threadId}`,
		jobId: `job-${threadId}`,
		threadId,
		kind: 'claimed',
		workerId: 'worker',
	});
}

async function alert(id: string, fields: Record<string, Value>): Promise<void> {
	await insert('AgentAlert', {
		id,
		orgId: 'org',
		userId: 'dana',
		chatId: 'chat-a',
		threadId: 'chat-a',
		title: id,
		brief: id,
		...fields,
	});
}

async function transcript(id: string, sessionId: string): Promise<void> {
	await insert('AgentHarnessTranscript', {
		id,
		projectKey: 'threads',
		sessionId,
		entry: '{"type":"user"}',
	});
}

async function sandbox(id: string, heldByTaskId: string): Promise<void> {
	await insert('Sandbox', {
		id,
		orgId: 'org',
		connectionId: 'sandboxes',
		name: id,
		state: 'running',
		backendId: 'local',
		backendRef: id,
		heldByTaskId,
		heldAt: at(10),
	});
}

// The shape before: Dana's chat with General, with what she typed and the files in its input, a
// log of its own, which no chat should have, a thread under way with a sub-agent at work, an old
// thread whose task ended long ago, and an alert set in the chat itself; her chat with Writer, empty; Sam's with General; and Dana's Chat
// connection, whose action that read the threads her agent has, and gives by default.
async function seed(): Promise<void> {
	await insert('User', {id: 'dana', email: 'dana@example.com'});
	await insert('User', {id: 'sam', email: 'sam@example.com'});
	await insert('Organization', {id: 'org', name: 'Example', slug: 'example', ownerUserId: 'dana'});
	await insert('Agent', {
		id: 'agent',
		orgId: 'org',
		name: 'Built-in',
		username: 'built-in',
		passwordHash: '-',
		providerId: 'built-in',
	});
	await insert('Persona', {
		id: 'general',
		orgId: 'org',
		name: 'General',
		look: '{}',
		color: 'blue',
	});
	await insert('Persona', {id: 'writer', orgId: 'org', name: 'Writer', look: '{}', color: 'green'});

	await insert('Connection', {
		id: 'chat-connection',
		orgId: 'org',
		integrationId: 'chat',
		account: 'Example',
		ownerUserId: 'dana',
	});
	await insert('Connection', {
		id: 'sandboxes',
		orgId: 'org',
		integrationId: 'sandboxes',
		account: 'Sandboxes',
	});
	for (const actionId of ['readThreads', 'readAlerts']) {
		await insert('AgentGrant', {
			id: `grant-${actionId}`,
			agentId: 'agent',
			connectionId: 'chat-connection',
			actionId,
			allowed: true,
		});
		await insert('ConnectionDefault', {
			id: `default-${actionId}`,
			connectionId: 'chat-connection',
			actionId,
		});
	}
	// Another integration's action of the same name is not the Chat connection's.
	await insert('AgentGrant', {
		id: 'grant-sandboxes',
		agentId: 'agent',
		connectionId: 'sandboxes',
		actionId: 'readThreads',
		allowed: true,
	});

	await thread('chat-a', {
		draft: 'Half a thought',
		readSeq: 40,
		harness: 'proxy',
		chosenHarness: 'proxy',
		chosenModel: 'opus',
	});
	await logOf('chat-a', 5);
	await insert('AgentEntryAttachment', {
		id: 'input-a',
		entryId: null,
		threadId: 'chat-a',
		position: 0,
		connectionId: 'drive',
		fileId: 'agenda.pdf',
		version: 'v1',
		name: 'agenda.pdf',
		type: 'application/pdf',
		size: 1200,
	});

	// A thread under way, and its sub-agent at work under a sub-task holding a sandbox.
	const now = wallClock(new Date());
	await task('task-pricing', 'Pricing review', {lastActiveAt: now});
	await task('task-read', 'Read the drive', {parentId: 'task-pricing', lastActiveAt: now});
	await task('task-read-deeper', 'Read one file', {parentId: 'task-read', lastActiveAt: now});
	await thread('thread-1', {
		parentThreadId: 'chat-a',
		title: 'Pricing review',
		taskId: 'task-pricing',
		harness: 'claude-agent-sdk',
		harnessSession: JSON.stringify({id: 'session-1', state: {}}),
	});
	await logOf('thread-1', 10);
	await thread('sub-1', {
		parentThreadId: 'chat-a',
		subAgentOfId: 'thread-1',
		parentCallId: 'call-1',
		title: 'Read the drive',
		taskId: 'task-read',
		harness: 'claude-agent-sdk',
		harnessSession: JSON.stringify({id: 'session-sub', state: {}}),
	});
	await logOf('sub-1', 11);
	await sandbox('box-held', 'task-read-deeper');

	// An old thread whose task was left open long ago, and one whose task was finished.
	await task('task-old', 'Old work');
	await thread('thread-2', {parentThreadId: 'chat-a', title: 'Old work', taskId: 'task-old'});
	await logOf('thread-2', 12);
	await task('task-done', 'Done work', {
		finishedAt: at(60),
		lastActiveAt: at(60),
		outcome: 'Done.',
	});
	await thread('thread-3', {
		parentThreadId: 'chat-a',
		title: 'Done work',
		taskId: 'task-done',
		harnessSession: 'not json',
	});

	// Alerts: two that came back to threads, by where they come or where they were set, and one
	// set in the chat itself.
	await alert('alert-thread', {threadId: 'thread-1', setInThreadId: 'thread-1'});
	await alert('alert-set-in', {threadId: 'chat-a', setInThreadId: 'thread-2'});
	await alert('alert-chat', {});

	await transcript('line-1', 'session-1');
	await transcript('line-sub', 'session-sub');
	await transcript('line-other', 'session-other');

	// Work that is no thread's: a task, and the sandbox it holds.
	await task('task-script', 'A script’s work', {lastActiveAt: now});
	await sandbox('box-other', 'task-script');

	await thread('chat-w', {personaId: 'writer'});
	await thread('chat-s', {userId: 'sam', draft: 'Sam’s', readSeq: 3});
}

type ChatRecord = {
	id: string;
	draft: string | null;
	readSeq: number;
	taskId: string | null;
	harness: string | null;
	harnessSession: string | null;
	chosenHarness: string | null;
	chosenModel: string | null;
};

type TaskRecord = {
	id: string;
	finishedAt: string | null;
	lastActiveAt: string;
	outcome: string | null;
};

function ids(table: string, where = 'TRUE'): Promise<string[]> {
	return rows<{id: string}>(`SELECT "id" FROM "${table}" WHERE ${where} ORDER BY "id"`).then(
		(found) => found.map((one) => one.id),
	);
}

function taskRow(id: string): Promise<TaskRecord | undefined> {
	return rows<TaskRecord>(
		`SELECT "id", "finishedAt"::text AS "finishedAt", "lastActiveAt"::text AS "lastActiveAt", "outcome" FROM "AgentTask" WHERE "id" = $1`,
		[id],
	).then((found) => found[0]);
}

function chatRow(id: string): Promise<ChatRecord | undefined> {
	return rows<ChatRecord>(
		`SELECT "id", "draft", "readSeq", "taskId", "harness", "harnessSession", "chosenHarness", "chosenModel" FROM "AgentThread" WHERE "id" = $1`,
		[id],
	).then((found) => found[0]);
}

let migratedAt = '';

beforeAll(async () => {
	for (const name of before) {
		await pg.exec(migrationSql(name));
	}
	await seed();
	migratedAt = wallClock(new Date(Date.now() - 1000));
	await pg.exec(migrationSql(MIGRATION));
}, 120_000);

afterAll(async () => {
	await pg.close();
});

describe('the chats', () => {
	test('are all that is left of the threads, every member’s', async () => {
		expect(await ids('AgentThread')).toEqual(['chat-a', 'chat-s', 'chat-w']);
	});

	test('keep what was typed, the files in the input, and start afresh: nothing read, no task, on their persona’s model', async () => {
		expect(await chatRow('chat-a')).toEqual({
			id: 'chat-a',
			draft: 'Half a thought',
			readSeq: 0,
			taskId: null,
			harness: null,
			harnessSession: null,
			chosenHarness: null,
			chosenModel: null,
		});
		expect(
			await rows(`SELECT "id", "entryId" FROM "AgentEntryAttachment" WHERE "threadId" = 'chat-a'`),
		).toEqual([{id: 'input-a', entryId: null}]);
		expect(await chatRow('chat-s')).toMatchObject({draft: 'Sam’s', readSeq: 0});
		expect(await chatRow('chat-w')).toMatchObject({draft: null, readSeq: 0, taskId: null});
	});
});

describe('what the threads held', () => {
	test('their entries, the files of those, their jobs and what happened to them are gone, and any a chat had', async () => {
		expect(await ids('AgentEntry')).toEqual([]);
		expect(await ids('AgentEntryAttachment')).toEqual(['input-a']);
		expect(await ids('AgentJob')).toEqual([]);
		expect(await ids('AgentJobEvent')).toEqual([]);
	});

	test('the alerts that came back to them are gone; the one set in the chat stays', async () => {
		expect(await ids('AgentAlert')).toEqual(['alert-chat']);
	});

	test('the transcripts of their sessions are gone, no other session’s', async () => {
		expect(await ids('AgentHarnessTranscript')).toEqual(['line-other']);
	});
});

describe('the threads’ work', () => {
	test('a task under way, and its sub-tasks at every depth, end now', async () => {
		for (const id of ['task-pricing', 'task-read', 'task-read-deeper']) {
			const ended = await taskRow(id);
			expect((ended?.finishedAt ?? '') >= migratedAt).toBe(true);
			expect(ended?.outcome).toBeNull();
		}
	});

	test('a task left open long ago ends 20 minutes after it was last at work, which stays as it was', async () => {
		expect(await taskRow('task-old')).toEqual({
			id: 'task-old',
			finishedAt: at(20 * 60),
			lastActiveAt: at(0),
			outcome: null,
		});
	});

	test('a finished task stays as it was, and so does work that was no thread’s', async () => {
		expect(await taskRow('task-done')).toEqual({
			id: 'task-done',
			finishedAt: at(60),
			lastActiveAt: at(60),
			outcome: 'Done.',
		});
		expect((await taskRow('task-script'))?.finishedAt).toBeNull();
	});

	test('a sandbox held for one of their tasks is free; one held for other work stays held', async () => {
		expect(
			await rows(`SELECT "id", "heldByTaskId", "heldAt" FROM "Sandbox" ORDER BY "id"`),
		).toEqual([
			{id: 'box-held', heldByTaskId: null, heldAt: null},
			{id: 'box-other', heldByTaskId: 'task-script', heldAt: expect.any(Date)},
		]);
	});
});

describe('the Chat connection', () => {
	test('gives no agent the action that read the threads, nor by default; its other actions and other integrations’ stay', async () => {
		expect(await ids('AgentGrant')).toEqual(['grant-readAlerts', 'grant-sandboxes']);
		expect(await ids('ConnectionDefault')).toEqual(['default-readAlerts']);
	});
});
