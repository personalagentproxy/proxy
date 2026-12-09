import {readdirSync, readFileSync} from 'node:fs';

import {PGlite} from '@electric-sql/pglite';
import {afterAll, beforeAll, describe, expect, test} from 'bun:test';

// The migration that drops what only threads of a chat had (v079), run on rows of the shape before
// it, as one-chat-migration.test.ts runs v078: a database of its own, in this process, which PGlite
// keeps in memory, made with every migration before it. The rows are read in SQL, since the client
// knows only the schema of now.
const MIGRATION = 'v079_drop_what_threads_left';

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

function ids(table: string): Promise<string[]> {
	return rows<{id: string}>(`SELECT "id" FROM "${table}" ORDER BY "id"`).then((found) =>
		found.map((one) => one.id),
	);
}

async function thread(id: string, fields: Record<string, Value>): Promise<void> {
	await insert('AgentThread', {
		id,
		orgId: 'org',
		agentId: 'agent',
		personaId: 'general',
		userId: 'dana',
		...fields,
	});
}

async function task(id: string, title: string): Promise<void> {
	await insert('AgentTask', {
		id,
		orgId: 'org',
		agentId: 'agent',
		ownerUserId: 'dana',
		personaId: 'general',
		title,
		goal: title,
		via: 'harness',
		lastActiveAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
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

// The shape before: Dana's chat with General, with a log, an alert and a sub-agent of its own;
// and a thread an instance before v078 opened in it as v078 was rolled out, at work under a task,
// with a sub-agent, a log, its session's transcript and alerts that come back to it or were set
// in it.
async function seed(): Promise<void> {
	await insert('User', {id: 'dana', email: 'dana@example.com'});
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

	await thread('chat-a', {draft: 'Half a thought', readSeq: 5});
	await logOf('chat-a', 5);
	await thread('sub-a', {subAgentOfId: 'chat-a', parentCallId: 'call-a', chosenModel: 'fable'});
	await logOf('sub-a', 6);
	await alert('alert-chat', {});

	await task('task-late', 'Pricing review');
	await thread('thread-late', {
		parentThreadId: 'chat-a',
		title: 'Pricing review',
		taskId: 'task-late',
		harnessSession: JSON.stringify({id: 'session-late', state: {}}),
	});
	await logOf('thread-late', 10);
	await thread('sub-late', {
		parentThreadId: 'chat-a',
		subAgentOfId: 'thread-late',
		parentCallId: 'call-late',
	});
	await logOf('sub-late', 11);
	await alert('alert-thread', {threadId: 'thread-late'});
	await alert('alert-set-in', {setInThreadId: 'thread-late'});

	await insert('AgentHarnessTranscript', {
		id: 'line-late',
		projectKey: 'threads',
		sessionId: 'session-late',
		entry: '{"type":"user"}',
	});
}

beforeAll(async () => {
	for (const name of before) {
		await pg.exec(migrationSql(name));
	}
	await seed();
	await pg.exec(migrationSql(MIGRATION));
}, 120_000);

afterAll(async () => {
	await pg.close();
});

describe('a thread an instance before v078 wrote', () => {
	test('goes, with its sub-agent; the chat and its own sub-agent stay', async () => {
		expect(await ids('AgentThread')).toEqual(['chat-a', 'sub-a']);
	});

	test('takes its log, its alerts and its transcript with it, and ends its task', async () => {
		expect(await ids('AgentEntry')).toEqual(['entry-chat-a', 'entry-sub-a']);
		expect(await ids('AgentEntryAttachment')).toEqual(['file-chat-a', 'file-sub-a']);
		expect(await ids('AgentJob')).toEqual(['job-chat-a', 'job-sub-a']);
		expect(await ids('AgentJobEvent')).toEqual(['event-chat-a', 'event-sub-a']);
		expect(await ids('AgentAlert')).toEqual(['alert-chat']);
		expect(await ids('AgentHarnessTranscript')).toEqual([]);
		const [ended] = await rows<{finishedAt: Date | null}>(
			`SELECT "finishedAt" FROM "AgentTask" WHERE "id" = 'task-late'`,
		);
		expect(ended?.finishedAt).not.toBeNull();
	});
});

describe('the columns', () => {
	test('only a thread of a chat had are gone, and what a chat and its sub-agents keep stays', async () => {
		const columns = await rows<{table_name: string; column_name: string}>(
			`SELECT table_name, column_name FROM information_schema.columns WHERE table_name IN ('AgentThread', 'AgentAlert')`,
		);
		const names = columns.map((column) => `${column.table_name}.${column.column_name}`);
		for (const gone of [
			'AgentThread.parentThreadId',
			'AgentThread.titleWritten',
			'AgentThread.waitingForMember',
			'AgentThread.summary',
			'AgentThread.summarySeq',
			'AgentThread.archived',
			'AgentThread.openedByAlert',
			'AgentThread.chosenHarness',
			'AgentAlert.threadId',
			'AgentAlert.setInThreadId',
			'AgentAlert.split',
		]) {
			expect(names).not.toContain(gone);
		}
		expect(names).toContain('AgentThread.chosenModel');
		expect(names).toContain('AgentAlert.chatId');
		expect(await rows(`SELECT 1 FROM pg_type WHERE typname = 'AlertSplit'`)).toEqual([]);
	});
});
