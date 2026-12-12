import {describe, expect, test} from 'bun:test';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

import * as harness from './harness';
import * as intent from './intent';
import * as widgets from './widgets';

// What a contract may import: zod, the shared packages the web app takes too, and other contracts.
const ALLOWED = /^(zod|@proxy\/utils(\/.*)?|@proxy\/integrations|\.\.?\/.*)$/;

const SOURCES = readdirSync(import.meta.dir).filter(
	(file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
);

// Every module a file imports or re-exports from, statically or dynamically.
function importsOf(text: string): string[] {
	const found = [
		...text.matchAll(/\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g),
		...text.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
		...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
	];
	return found.flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

describe('contracts', () => {
	test.each(SOURCES)(
		'%s imports only zod, @proxy/utils, @proxy/integrations or a contract',
		(file) => {
			const imports = importsOf(readFileSync(join(import.meta.dir, file), 'utf8'));
			expect(imports.filter((one) => !ALLOWED.test(one))).toEqual([]);
		},
	);

	test('the import check sees every kind of import', () => {
		const text = [
			"import {z} from 'zod';",
			"import type {Viewer} from '@proxy/db/viewer';",
			"export {thing} from '../server/thing';",
			"import 'node:fs';",
			"const later = import('@proxy/db');",
		].join('\n');
		expect(importsOf(text)).toEqual([
			'zod',
			'@proxy/db/viewer',
			'../server/thing',
			'node:fs',
			'@proxy/db',
		]);
	});

	test('widgets has a schema for every answer the web app asks for, and for the bodies it sends', () => {
		const schemas = [
			widgets.peopleSchema,
			widgets.agendaSchema,
			widgets.foundEventsSchema,
			widgets.madeEventSchema,
			widgets.foundEmailsSchema,
			widgets.writtenEmailSchema,
			widgets.mailboxesSchema,
			widgets.foundFilesSchema,
			widgets.foundMeetingsSchema,
			widgets.foundRecordsSchema,
			widgets.answerSchema,
			widgets.dayRatesSchema,
			widgets.bankAccountsSchema,
			widgets.bankTransactionsSchema,
			widgets.newEventBodySchema,
			widgets.eventChangeBodySchema,
			widgets.newEmailBodySchema,
			widgets.emailReplyBodySchema,
			widgets.askBodySchema,
		];
		for (const schema of schemas) {
			expect(typeof schema.safeParse).toBe('function');
		}
		expect(widgets.failureSchema.parse({connectionId: 'c', account: 'a', message: 'm'})).toEqual({
			connectionId: 'c',
			account: 'a',
			message: 'm',
		});
	});

	test('intent lists every widget once, each field once within it, and answers only their ids', () => {
		const ids = intent.WIDGETS.map((widget) => widget.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect([...intent.WIDGET_IDS]).toEqual(ids);
		for (const widget of intent.WIDGETS) {
			expect(intent.WIDGET_NAMES[widget.id]).toBe(widget.name);
		}
		for (const widget of intent.WIDGETS) {
			const fields = widget.fields.map((field) => field.id);
			expect(new Set(fields).size).toBe(fields.length);
		}
		expect([...intent.FIELD_IDS].sort()).toEqual(
			[
				...new Set(intent.WIDGETS.flatMap((widget) => widget.fields.map((field) => field.id))),
			].sort(),
		);
		expect(ids).not.toContain(intent.NO_WIDGET);
		expect(ids).not.toContain(intent.INCOMPLETE);
		const answers: Array<intent.Picked['widget']> = [...ids, intent.NO_WIDGET, intent.INCOMPLETE];
		for (const widget of answers) {
			expect(intent.pickedSchema.parse({widget, ms: 1}).widget).toBe(widget);
		}
		expect(intent.pickedSchema.safeParse({widget: 'nope', ms: 1}).success).toBe(false);
	});

	test('a chat says what it is up to, by its state, and what was said in it, and its answers whether they are unread and the turn ended', () => {
		const persona: harness.ChatPersona = {
			id: 'p1',
			name: 'Finance',
			look: {nose: 0.5, noseOut: 0.3, eye: 25, eyeTheta: 50, eyeLat: 8, eyes: 2},
			color: 'teal',
			harness: 'proxy',
			chatModel: 'claude',
			shared: false,
			mayChange: true,
			lastMessage: null,
			draft: null,
			createdAt: '2026-03-02T09:24:00.000Z',
		};
		const view: harness.ChatView = {
			id: 'c1',
			persona,
			state: {kind: 'stopped'},
			busy: false,
			messages: [
				{
					id: 'e1',
					kind: 'person',
					text: 'add a date filter to the activity log, plan first',
					isError: false,
					at: '2026-03-02T09:24:00.000Z',
					attachments: [],
				},
			],
			alerts: 1,
			draft: null,
			draftAttachments: [],
			tabs: [
				{
					id: 'tab-1',
					connectionId: 'profile-1',
					controller: 'person',
					agentsTab: true,
					task: 'Book a table',
					reason: 'Sign in to the booking site.',
					url: 'https://tables.example.com/',
					title: 'Sign in',
					asleep: false,
					computer: null,
					at: '2026-03-02T09:25:00.000Z',
				},
			],
		};
		expect(harness.chatViewSchema.parse(view)).toEqual(view);
		expect(
			harness.chatViewSchema.parse({
				...view,
				state: {kind: 'asleep', until: '2026-03-02T10:00:00.000Z'},
			}).state.kind,
		).toBe('asleep');
		expect(harness.chatViewSchema.safeParse({...view, state: {kind: 'waiting'}}).success).toBe(
			false,
		);
		const {id: _id, ...noId} = view;
		expect(harness.chatViewSchema.safeParse(noId).success).toBe(false);

		const answer: harness.ChatAnswer = {
			personaId: 'p1',
			name: 'Finance',
			answer: {id: 'e2', text: 'I have a plan.'},
			unread: true,
			ended: false,
		};
		expect(harness.chatAnswerSchema.parse(answer)).toEqual(answer);
		expect(harness.chatAnswerSchema.safeParse({...answer, unread: []}).success).toBe(false);
	});
});
