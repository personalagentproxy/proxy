import {describe, expect, test} from 'bun:test';

import {NOTION, notionId, parseNotionPage, parseNotionRecent, parseNotionSearch, propertyLines} from './notion-mcp';

const PAGE = '3e4955a63d7e8069a438e7961ef050ef';
const ROW = '3e9955a63d7e81a0b356e2f6608e90e1';
const DATABASE = '3e4955a63d7e80fbb098de47972ece1a';
const DATA_SOURCE = '3e4955a6-3d7e-8086-b78e-000b4f38d6a4';
const url = (id: string) => `https://app.notion.com/p/${id}`;

// What notion-fetch answers, its text as Notion writes it for models.
function fetched(args: {type?: string; url: string; title: string; icon?: object | null; path?: string; edited?: string; body: string}): string {
	return JSON.stringify({
		metadata: {type: args.type ?? 'page'},
		title: args.title,
		url: `${args.url}?pvs=204`,
		cover: null,
		icon: args.icon ?? null,
		...(args.path ? {path: args.path} : {}),
		...(args.edited ? {page_last_edited_at: args.edited} : {}),
		text: `Here is the result of "fetch" for the Page with URL ${args.url} as of 2026-09-28T22:43:27.600Z:\n<page url="${args.url}">\n${args.body}\n</page>`,
	});
}

describe('notionId', () => {
	test("takes a page's or database's id, with or without dashes, and nothing else", () => {
		expect(notionId('3E4955A6-3d7e-8069-a438-e7961ef050ef')).toBe(PAGE);
		expect(notionId('memory')).toBeNull();
		expect(notionId(url(PAGE))).toBeNull();
		expect(notionId(`collection://${DATA_SOURCE}`)).toBeNull();
	});
});

describe('parseNotionRecent', () => {
	test('reads pages and databases by the id in their address, and the next cursor', () => {
		const text = JSON.stringify({
			results: [
				{type: 'page', url: `${url(PAGE)}?pvs=204`, title: 'Outreach', icon: '🦁'},
				{type: 'database', url: `${url(DATABASE)}?pvs=204`, title: 'Companies'},
				{type: 'page', url: `${url(ROW)}?pvs=204`, title: ''},
			],
			nextCursor: 'offset:3',
		});

		expect(parseNotionRecent(text).unwrap()).toEqual({
			nodes: [
				{id: PAGE, kind: 'Page', title: 'Outreach', url: url(PAGE), path: '', day: null},
				{id: DATABASE, kind: 'Database', title: 'Companies', url: url(DATABASE), path: '', day: null},
				{id: ROW, kind: 'Page', title: 'Untitled', url: url(ROW), path: '', day: null},
			],
			nextCursor: 'offset:3',
		});
	});
});

describe('parseNotionSearch', () => {
	test("reads what it found, where it is and the day it was edited, and leaves other tools' results out", () => {
		const text = JSON.stringify({
			results: [
				{id: '3e9955a6-3d7e-81a0-b356-e2f6608e90e1', title: 'Acme GmbH', url: `${url(ROW)}?pvs=204`, type: 'page', timestamp: '9 days ago (2026-09-28)', path: 'Outreach / Companies'},
				{id: 'C0123', title: 'Message in #sales', url: 'https://acme.slack.com/archives/C0123', type: 'slack'},
			],
			type: 'ai_search',
		});

		expect(parseNotionSearch(text).unwrap()).toEqual([{id: ROW, kind: 'Page', title: 'Acme GmbH', url: url(ROW), path: 'Outreach / Companies', day: '2026-09-28'}]);
		expect(parseNotionSearch('Something else').isErr()).toBe(true);
	});
});

describe('parseNotionPage', () => {
	test('reads a page: its title without the emoji Notion puts first, and its content as written', () => {
		const text = fetched({
			url: url(PAGE),
			title: '🦁 Outreach',
			icon: {type: 'emoji', emoji: '🦁'},
			edited: '2026-09-24T00:38:13.331Z',
			body: `<ancestor-path></ancestor-path>\n<properties>\n{"title":"Outreach"}\n</properties>\n<content>\n<database url="${url(DATABASE)}" inline="false"></database>\n> **How we keep this**\n</content>`,
		});

		expect(parseNotionPage(text).unwrap()).toEqual({
			id: PAGE,
			title: 'Outreach',
			url: url(PAGE),
			path: '',
			edited: '2026-09-24T00:38:13.331Z',
			properties: {},
			content: `<database url="${url(DATABASE)}" inline="false"></database>\n> **How we keep this**`,
		});
	});

	test('reads a database row: its properties without the one holding its title, and its address', () => {
		const properties = {Company: 'Acme GmbH', Status: 'Contacted', Size: 100, Contacts: [url(PAGE)], url: url(ROW)};
		const text = fetched({
			url: url(ROW),
			title: 'Acme GmbH',
			path: 'Outreach / Companies',
			body: `<properties>\n${JSON.stringify(properties)}\n</properties>\n<blank-page>This page is blank and has no content.</blank-page>`,
		});

		expect(parseNotionPage(text).unwrap()).toMatchObject({path: 'Outreach / Companies', properties: {Status: 'Contacted', Size: 100, Contacts: [url(PAGE)]}, content: ''});
	});

	test('anything but a page is not found', () => {
		const database = fetched({type: 'database', url: url(DATABASE), title: 'Companies', body: ''});
		expect(parseNotionPage(database).unwrapErr().kind).toBe('not_found');
		expect(parseNotionPage('Something else').isErr()).toBe(true);
	});
});

describe('propertyLines', () => {
	test("writes each property on a line, lists joined, leaving out empty ones and what Notion doesn't resolve", () => {
		const lines = propertyLines({Status: 'Contacted', Size: 100, Contacts: ['https://app.notion.com/p/a', 'https://app.notion.com/p/b'], Notes: '', Last: 'formulaResult://x/y/z', Done: null});
		expect(lines).toBe('Status: Contacted\nSize: 100\nContacts: https://app.notion.com/p/a, https://app.notion.com/p/b');
	});
});

describe("Notion's tool errors", () => {
	test('a page it cannot find is not found, and an edit it turns down says why', () => {
		const notFound = JSON.stringify({name: 'APIResponseError', code: 'object_not_found', status: 404, message: 'Could not find page'});
		const invalid = JSON.stringify({name: 'APIResponseError', code: 'validation_error', status: 400, message: 'Would delete 1 child page'});

		expect(NOTION.toolError?.(notFound)?.kind).toBe('not_found');
		expect(NOTION.toolError?.(invalid)).toMatchObject({kind: 'validation_error', message: 'Notion turned it down: Would delete 1 child page'});
		expect(NOTION.toolError?.('{"code":"rate_limited"}')).toBeNull();
		expect(NOTION.toolError?.('Something broke')).toBeNull();
	});
});
