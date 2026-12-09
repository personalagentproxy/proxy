import {Err, type Result} from 'ts-results-es';
import {z} from 'zod';

import {ApiErr, type ApiError, Do} from '@proxy/utils';

/**
 * A database's columns as an agent reads and writes them: one "Name: TYPE" a line, the type as
 * Notion's database tools take it, `SELECT('Lead':blue, 'Won':green)`, `NUMBER FORMAT 'dollar'`,
 * `DATE`. A new database is made with a `CREATE TABLE` of them; on one there is, a column written
 * differently from how it reads is changed with `ALTER COLUMN … SET`, and a new one added with
 * `ADD COLUMN`. One left out stays as it is: columns aren't removed or renamed here.
 *
 * Notion describes a column's type in a database's `<data-source-state>` by its own name for it,
 * `text` or `multi_select`, with a select's options, or a status's in its groups, `to_do`,
 * `in_progress` and `complete`, which a status's options are written with: `'Lead':gray:to_do`. A type whose settings aren't in it, such as a
 * formula's expression or a relation's database, reads as the type alone, and is only sent back
 * where it is written differently.
 */

const optionSchema = z.object({name: z.string(), color: z.string().optional()});

/** A column as `<data-source-state>` describes it. */
export const columnStateSchema = z.object({type: z.string(), options: z.array(optionSchema).optional(), groups: z.record(z.string(), z.array(optionSchema)).optional()});

type ColumnState = z.infer<typeof columnStateSchema>;

/** A column as written: its name and its type, `SELECT('Lead', 'Won')`. */
export type Column = {name: string; type: string};

// Notion's names for types whose DDL name isn't the same name in capitals.
const DDL_NAMES: Record<string, string> = {text: 'RICH_TEXT', person: 'PEOPLE', file: 'FILES', phone: 'PHONE_NUMBER', auto_increment_id: 'UNIQUE_ID'};

// The types whose options are written out with them.
const WITH_OPTIONS = ['SELECT', 'MULTI_SELECT', 'STATUS'];

// A status's groups, in the order Notion shows them.
const GROUP_ORDER = ['to_do', 'in_progress', 'complete'];

type Option = z.infer<typeof optionSchema> & {group?: string};

// `'Bob''s'`: a single quote in an option doubled, as SQL writes it.
function quoted(text: string): string {
	return `'${text.replace(/'/g, "''")}'`;
}

/** A column's type as Notion's database tools take it: `SELECT('Lead':blue, 'Won':green)`. */
export function columnType(state: ColumnState): string {
	const name = DDL_NAMES[state.type] ?? state.type.toUpperCase();
	const options = optionsOf(state);
	if (!WITH_OPTIONS.includes(name) || options.length === 0) {
		return name;
	}
	return `${name}(${options.map((option) => [quoted(option.name), option.color ?? (option.group ? 'default' : null), option.group].filter(Boolean).join(':')).join(', ')})`;
}

// A select's options, or a status's, each with its group, those of the groups Notion shows first.
function optionsOf(state: ColumnState): Option[] {
	const groups = Object.entries(state.groups ?? {}).sort(([a], [b]) => rank(a) - rank(b));
	return [...(state.options ?? []), ...groups.flatMap(([group, options]) => options.map((option) => ({...option, group})))];
}

function rank(group: string): number {
	const index = GROUP_ORDER.indexOf(group);
	return index === -1 ? GROUP_ORDER.length : index;
}

/** The columns written out, one "Name: TYPE" a line. */
export function columnLines(columns: Record<string, string>): string {
	return Object.entries(columns)
		.map(([name, type]) => `${name}: ${type}`)
		.join('\n');
}

// "Name: TYPE…", the type starting with a word in capitals; a name may hold a colon of its own.
const LINE = /^(.+?):\s+([A-Z][A-Z_]*\b.*)$/;

/** The columns "Name: TYPE" lines give, in order; a line that isn't one, a name twice or a name with a double quote is turned down. */
export function readColumnLines(text: string): Result<Column[], ApiError> {
	return Do<Column[], ApiError>(($): Column[] => {
		const columns: Column[] = [];
		for (const line of text.split('\n')) {
			if (line.trim() === '') {
				continue;
			}
			const match = LINE.exec(line.trim());
			const name = match?.[1]?.trim();
			const type = match?.[2]?.trim();
			if (!name || !type) {
				return $(Err(ApiErr.validationError(`“${line}” isn’t a column: write one "Name: TYPE" a line, such as "Stage: SELECT('Lead', 'Won')"`)));
			}
			if (name.includes('"')) {
				return $(Err(ApiErr.validationError(`A column’s name can’t hold a double quote: ${name}`)));
			}
			if (columns.some((column) => column.name === name)) {
				return $(Err(ApiErr.validationError(`${name} is written twice`)));
			}
			columns.push({name, type});
		}
		return columns;
	});
}

function definition(column: Column): string {
	return `"${column.name}" ${column.type}`;
}

/** The `CREATE TABLE` Notion's `notion-create-database` makes a database of. */
export function createTable(columns: Column[]): string {
	return `CREATE TABLE (${columns.map(definition).join(', ')})`;
}

// A type as written, its spacing aside: `SELECT('A','B')` is `SELECT('A', 'B')`.
function sameType(a: string, b: string): boolean {
	const plain = (type: string) => type.replace(/\s+/g, '');
	return plain(a) === plain(b);
}

/**
 * The statements `notion-update-data-source` takes for the columns written, beside those the
 * database has, by name, and the one its titles are in: a new column added, one written
 * differently changed, the rest left as they are. Notion's title column can't be changed.
 */
export function columnChanges(written: Column[], existing: Record<string, string>, titleColumn: string | null): Result<string[], ApiError> {
	return Do<string[], ApiError>(($): string[] => {
		const statements: string[] = [];
		for (const column of written) {
			const now = existing[column.name];
			if (now === undefined) {
				statements.push(`ADD COLUMN ${definition(column)}`);
				continue;
			}
			if (sameType(now, column.type)) {
				continue;
			}
			if (column.name === titleColumn) {
				return $(Err(ApiErr.validationError(`${column.name} holds the rows’ titles, and stays ${now}`)));
			}
			statements.push(`ALTER COLUMN "${column.name}" SET ${column.type}`);
		}
		return statements;
	});
}

/** The columns `<data-source-state>`'s schema describes, by name, each's type written out. */
export function columnsOf(schema: Record<string, ColumnState>): Record<string, string> {
	return Object.fromEntries(Object.entries(schema).map(([name, state]) => [name, columnType(state)]));
}
