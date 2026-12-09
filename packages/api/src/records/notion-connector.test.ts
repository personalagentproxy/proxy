import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Err, Ok, type Result} from 'ts-results-es';

import {ApiErr, type ApiError} from '@proxy/utils';
import {findCollection, findIntegration, type Collection} from '@proxy/integrations';

// Notion's tools by name, answering as its MCP server does.
type Call = {name: string; args: Record<string, unknown>};
const tools = {calls: [] as Call[], answer: (_call: Call): Result<string, ApiError> => Ok('')};

mock.module('../connections/mcp/mcp-session', () => ({
	callMcpToolFor: async (_server: unknown, _connection: unknown, name: string, args: Record<string, unknown>) => {
		tools.calls.push({name, args});
		return tools.answer({name, args});
	},
}));

function pages(): Collection {
	const integration = findIntegration('notion');
	const found = integration && findCollection(integration, 'pages');
	if (!found) {
		throw new Error('No pages collection');
	}
	return found;
}

const target = {
	connection: {
		id: 'notion-1',
		integrationId: 'notion',
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		account: 'alex@example.com · Acme',
		createdAt: new Date(),
		tools: null,
		name: null,
		defaults: [],
		credentialRejectedAt: null,
		credential: 'v1.encrypted',
	},
	collection: pages(),
};

const PAGE = '3e4955a63d7e8069a438e7961ef050ef';
const ROW = '3e9955a63d7e81a0b356e2f6608e90e1';
const DATABASE = '3e4955a63d7e80fbb098de47972ece1a';
const url = (id: string) => `https://app.notion.com/p/${id}`;
const query = (changes: object = {}) => ({search: null, page: null, filter: null, parent: null, ...changes});

const listed = JSON.stringify({
	results: [
		{type: 'page', url: url(PAGE), title: 'Outreach', timestamp: '13 days ago (2026-09-24)'},
		{type: 'database', url: url(DATABASE), title: 'Companies', path: 'Outreach'},
	],
	nextCursor: 'offset:50',
});

const ROW_PROPERTIES = {Company: 'Acme GmbH', Status: 'Contacted', Size: 100, Notes: '', url: url(ROW)};

function fetched(type: string, id: string, title: string, body: string): string {
	return JSON.stringify({
		metadata: {type},
		title,
		url: `${url(id)}?pvs=204`,
		path: 'Outreach / Companies',
		page_last_edited_at: '2026-09-24T00:38:13.331Z',
		text: `<${type} url="${url(id)}">\n${body}\n</${type}>`,
	});
}

// A row of a database of companies, and the database it is in.
function answer({name, args}: Call): Result<string, ApiError> {
	if (name === 'notion-fetch' && args.id === ROW) {
		return Ok(fetched('page', ROW, 'Acme GmbH', `<properties>\n${JSON.stringify(ROW_PROPERTIES)}\n</properties>\n<content>\nCalled in March.\n</content>`));
	}
	if (name === 'notion-fetch' && args.id === DATABASE) {
		return Ok(fetched('database', DATABASE, 'Companies', ''));
	}
	if (name === 'notion-fetch') {
		return Err(ApiErr.notFound('page'));
	}
	return Ok(listed);
}

beforeEach(() => {
	tools.calls = [];
	tools.answer = answer;
});

describe('notionConnector.list', () => {
	test("without a search, the person's recent pages and databases, 50 to a page, from the cursor", async () => {
		const {notionConnector} = await import('./notion-connector');
		const page = (await notionConnector.list(target, query({page: 'offset:0'}))).unwrap();

		expect(tools.calls).toEqual([{name: 'notion-list-recent-pages', args: {limit: 50, cursor: 'offset:0'}}]);
		expect(page).toEqual({
			records: [
				{id: PAGE, values: {title: 'Outreach', kind: 'Page', path: ''}, updatedAt: '2026-09-24', url: url(PAGE)},
				{id: DATABASE, values: {title: 'Companies', kind: 'Database', path: 'Outreach'}, updatedAt: '', url: url(DATABASE)},
			],
			nextPage: 'offset:50',
		});
	});

	test("a search, Notion's 50 best matches, all on one page", async () => {
		const {notionConnector} = await import('./notion-connector');
		const page = (await notionConnector.list(target, query({search: 'acme'}))).unwrap();

		expect(tools.calls).toEqual([{name: 'notion-search', args: {query: 'acme', page_size: 50, max_highlight_length: 0}}]);
		expect(page.records.map((record) => record.id)).toEqual([PAGE, DATABASE]);
		expect(page.nextPage).toBeNull();

		const paged = await notionConnector.list(target, query({search: 'acme', page: 'next'}));
		expect(paged.isErr() && paged.error.kind).toBe('validation_error');
	});
});

describe('notionConnector.get', () => {
	test('opens a database row, its properties written out without the one holding its title', async () => {
		const {notionConnector} = await import('./notion-connector');
		const record = (await notionConnector.get(target, ROW)).unwrap();

		expect(tools.calls).toEqual([{name: 'notion-fetch', args: {id: ROW}}]);
		expect(record).toEqual({
			id: ROW,
			values: {title: 'Acme GmbH', kind: 'Page', path: 'Outreach / Companies', edited: '2026-09-24T00:38:13.331Z', properties: 'Status: Contacted\nSize: 100', content: 'Called in March.'},
			updatedAt: '2026-09-24T00:38:13.331Z',
			url: url(ROW),
		});
	});

	test("only a page's id goes to Notion; anything else, or one it can't find, is not found", async () => {
		const {notionConnector} = await import('./notion-connector');
		expect((await notionConnector.get(target, 'memory')).unwrapErr()).toMatchObject({kind: 'not_found', id: 'memory'});
		expect(tools.calls).toEqual([]);
		expect((await notionConnector.get(target, DATABASE)).unwrapErr()).toMatchObject({kind: 'not_found', id: DATABASE});
		expect((await notionConnector.get(target, '00000000000000000000000000000000')).unwrapErr()).toMatchObject({kind: 'not_found', resource: 'record'});
	});
});
