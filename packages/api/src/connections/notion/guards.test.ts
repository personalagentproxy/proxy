import {describe, expect, test} from 'bun:test';

import {NOTION_MCP} from './built-in';

describe("Notion's guards", () => {
	const guard = (tool: string, params: Record<string, unknown>) => NOTION_MCP.guards?.[tool]?.(params) ?? [];

	test('trashing a database or dropping a column through the tool that edits its columns needs Delete', () => {
		expect(guard('notion-update-data-source', {statements: 'ADD COLUMN "Due" DATE; RENAME COLUMN "A" TO "B"'})).toEqual([]);
		expect(guard('notion-update-data-source', {statements: 'ALTER COLUMN "Stage" SET SELECT(\'A\'); Drop  Column "Notes"'})).toEqual(['delete']);
		expect(guard('notion-update-data-source', {in_trash: true})).toEqual(['delete']);
		expect(guard('notion-update-data-source', {in_trash: false, title: 'Leads'})).toEqual([]);
	});

	test("replacing a page's content where it deletes the pages and databases in it needs Delete", () => {
		expect(guard('notion-update-page', {command: 'replace_content', new_str: '# Plan'})).toEqual([]);
		expect(guard('notion-update-page', {command: 'replace_content', new_str: '# Plan', allow_deleting_content: true})).toEqual(['delete']);
		expect(guard('notion-search', {query: 'drop column'})).toEqual([]);
	});
});
