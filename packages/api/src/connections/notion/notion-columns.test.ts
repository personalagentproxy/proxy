import {describe, expect, test} from 'bun:test';

import {columnChanges, columnLines, columnType, createTable, readColumnLines} from './notion-columns';

describe('columnType', () => {
	test("writes Notion's type as its database tools take it, a select with its options", () => {
		expect(columnType({type: 'title'})).toBe('TITLE');
		expect(columnType({type: 'text'})).toBe('RICH_TEXT');
		expect(columnType({type: 'person'})).toBe('PEOPLE');
		expect(columnType({type: 'multi_select', options: [{name: 'eng', color: 'blue'}, {name: "Bob's"}]})).toBe("MULTI_SELECT('eng':blue, 'Bob''s')");
		expect(columnType({type: 'select', options: []})).toBe('SELECT');
		expect(columnType({type: 'status', groups: {complete: [{name: 'Won', color: 'green'}], in_progress: [], to_do: [{name: 'Lead', color: 'gray'}, {name: 'New'}]}})).toBe(
			"STATUS('Lead':gray:to_do, 'New':default:to_do, 'Won':green:complete)",
		);
		expect(columnType({type: 'formula'})).toBe('FORMULA');
	});
});

describe('readColumnLines', () => {
	test('reads one "Name: TYPE" a line, a name holding a colon of its own, blank lines skipped', () => {
		const text = "Name: TITLE\n\nStage: SELECT('Lead':blue, 'Won':green)\nQ1: revenue: NUMBER FORMAT 'dollar'";

		expect(readColumnLines(text).unwrap()).toEqual([
			{name: 'Name', type: 'TITLE'},
			{name: 'Stage', type: "SELECT('Lead':blue, 'Won':green)"},
			{name: 'Q1: revenue', type: "NUMBER FORMAT 'dollar'"},
		]);
		expect(columnLines({Name: 'TITLE', Due: 'DATE'})).toBe('Name: TITLE\nDue: DATE');
	});

	test('turns down a line without a type, a name written twice and one with a double quote', () => {
		expect(readColumnLines('Stage select').unwrapErr().kind).toBe('validation_error');
		expect(readColumnLines('Stage: select').unwrapErr().kind).toBe('validation_error');
		expect(readColumnLines('Due: DATE\nDue: DATE').unwrapErr().kind).toBe('validation_error');
		expect(readColumnLines('The "big" one: NUMBER').unwrapErr().kind).toBe('validation_error');
	});
});

describe('createTable', () => {
	test('quotes each name', () => {
		expect(
			createTable([
				{name: 'Name', type: 'TITLE'},
				{name: 'Due date', type: 'DATE'},
			]),
		).toBe('CREATE TABLE ("Name" TITLE, "Due date" DATE)');
	});
});

describe('columnChanges', () => {
	const existing = {Name: 'TITLE', Stage: "SELECT('Lead':blue, 'Won':green)", Score: 'FORMULA'};

	test('adds a column not there yet and changes one written differently, its spacing aside; one left out stays', () => {
		const written = [
			{name: 'Name', type: 'TITLE'},
			{name: 'Stage', type: "SELECT('Lead':blue,'Won':green, 'Lost':red)"},
			{name: 'Due', type: 'DATE'},
		];

		expect(columnChanges(written, existing, 'Name').unwrap()).toEqual([`ALTER COLUMN "Stage" SET SELECT('Lead':blue,'Won':green, 'Lost':red)`, 'ADD COLUMN "Due" DATE']);
		expect(columnChanges([{name: 'Stage', type: "SELECT('Lead':blue,  'Won':green)"}], existing, 'Name').unwrap()).toEqual([]);
	});

	test("turns down a change to the title column's type", () => {
		expect(columnChanges([{name: 'Name', type: 'RICH_TEXT'}], existing, 'Name').unwrapErr().kind).toBe('validation_error');
	});
});
