import {requiredAction} from './access';
import {
	mcpToolReadsOnly,
	mcpToolRisk,
	mcpToolTitle,
	type McpInputSchema,
	type McpTool,
} from './mcp-tools';
import type {Action, Collection, Command, Condition, Field, Integration} from './types';

// What an agent can do with a connection, as tools: listing and opening each collection's
// records, writing them, and each command, generated from the catalog; and the integration's own
// tools, where it has any (`native`), with their own params. The agent side's pages and the MCP
// server both run them, so the catalog is all an integration needs to describe. A custom MCP
// server's tools are passed on as they are, each a tool of its own (`call`).

// Every input is text: a select's options are its enum.
export type JsonSchemaProperty = {
	type: 'string';
	description: string;
	enum?: string[];
	format?: 'date' | 'date-time';
};

export type JsonSchemaObject = {
	type: 'object';
	properties: Record<string, JsonSchemaProperty>;
	required: string[];
	additionalProperties: false;
};

// What a tool does with its collection: lists it, opens one record, writes one, or runs one of
// its commands on a record (`command`) or on values typed in (`newCommand`); or, for a custom MCP
// server, calls one of the server's own tools (`call`); or runs one of the integration's own
// tools, in the api (`native`).
export type ToolKind =
	'list' | 'get' | 'create' | 'update' | 'delete' | 'command' | 'newCommand' | 'call' | 'native';

type ToolBase = {
	// The collection and what it does, unique within an integration: `emails_archive`; a custom
	// server's tool keeps its own name.
	name: string;
	// "Archive", "List Email".
	title: string;
	description: string;
	// What the activity log calls it, and what `requiredAction` takes: list, view, create, update,
	// delete, or the command's id; a custom server's tool its name.
	operation: string;
	// The integration's action it needs, and one it needs beside it, as sending a reply needs Read.
	action: string;
	requires?: string;
	// Lists and opens, never changes anything.
	readOnly: boolean;
	risk: Action['risk'];
	reachesOthers: boolean;
};

/** A tool generated from the catalog: one of a collection's lists, opens, writes or commands. */
export type CollectionTool = ToolBase & {
	collectionId: string;
	kind: Exclude<ToolKind, 'call' | 'native'>;
	// The records it applies to, when not every one: only drafts are edited or sent.
	where?: Condition;
	inputSchema: JsonSchemaObject;
};

/**
 * A custom MCP server's own tool, its params as the server describes them; or one an integration
 * passes on, with the action a run changing the record its `id` names needs instead (`PassedTool`).
 */
export type ServerTool = ToolBase & {kind: 'call'; inputSchema: McpInputSchema; updating?: string};

/** One of an integration's own tools (`NativeTool`), run by the api, its params as the catalog describes them. */
export type ApiTool = ToolBase & {kind: 'native'; inputSchema: McpInputSchema};

export type Tool = CollectionTool | ServerTool | ApiTool;

const ID_PROPERTY: JsonSchemaProperty = {
	type: 'string',
	description: 'The record’s id, from a list',
};

// "Inbox", "Draft or Sent", "Inbox, Draft or Sent".
function orList(values: string[]): string {
	if (values.length < 2) {
		return values.join('');
	}
	return `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`;
}

function conditionText(collection: Collection, condition: Condition | undefined): string {
	if (!condition) {
		return '';
	}
	const field = collection.fields.find((candidate) => candidate.key === condition.field);
	return ` Only where ${field?.label ?? condition.field} is ${orList(condition.values)}.`;
}

function fieldProperty(field: Field): JsonSchemaProperty {
	const label = field.description ? `${field.label}: ${field.description}` : field.label;
	if (field.options) {
		return {type: 'string', description: label, enum: field.options};
	}
	if (field.type === 'email') {
		return {type: 'string', description: `${label}: one or more addresses, comma-separated`};
	}
	if (field.type === 'date') {
		return {type: 'string', description: `${label}, as YYYY-MM-DD`, format: 'date'};
	}
	if (field.type === 'datetime') {
		return {type: 'string', description: label, format: 'date-time'};
	}
	return {type: 'string', description: label};
}

function objectSchema(
	properties: Record<string, JsonSchemaProperty>,
	required: string[] = [],
): JsonSchemaObject {
	return {type: 'object', properties, required, additionalProperties: false};
}

// The fields a write sets: every one that is typed in rather than set by the provider, saying
// which need an action of their own, as an event's guests need Invite guests.
function valueProperties(
	integration: Integration,
	collection: Collection,
	overrides: Command['fields'] = {},
): Record<string, JsonSchemaProperty> {
	return Object.fromEntries(
		collection.fields
			.filter((field) => !field.system)
			.map((field) => {
				const property = fieldProperty({...field, ...overrides[field.key]});
				const needed = integration.actions.find((action) => action.id === field.action);
				if (!needed) {
					return [field.key, property];
				}
				const description = `${property.description}. Only with ${needed.label}, as is changing a ${collection.singular} where it holds anything`;
				return [field.key, {...property, description}];
			}),
	);
}

// `markRead` is `mark_read`.
function snakeCase(id: string): string {
	return id.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export function toolName(collectionId: string, operation: string): string {
	const suffix = operation === 'view' ? 'get' : snakeCase(operation);
	return `${snakeCase(collectionId)}_${suffix}`;
}

// In a nested collection, the record a list is opened in, or a new record goes in.
function parentProperty(collection: Collection, what: string): Record<string, JsonSchemaProperty> {
	if (!collection.nested) {
		return {};
	}
	return {
		parent: {
			type: 'string',
			description: `The id of a ${collection.singular} ${what}; left out, the top`,
		},
	};
}

function listSchema(collection: Collection): JsonSchemaObject {
	const properties: Record<string, JsonSchemaProperty> = {
		...parentProperty(collection, 'to list what is inside it'),
	};
	if (collection.searchHint) {
		properties.search = {type: 'string', description: collection.searchHint};
	}
	const filter = collection.fields.find((field) => field.key === collection.filterField);
	if (filter?.options) {
		properties[filter.key] = {
			type: 'string',
			description: `Only ${collection.name.toLowerCase()} with this ${filter.label.toLowerCase()}`,
			enum: filter.options,
		};
	}
	properties.page = {
		type: 'string',
		description: 'The nextPage a list gave, for the page after it',
	};
	return objectSchema(properties);
}

// ", and its url, its link in Gmail for the person": what a record says beside its fields, where
// its records have an address of their own.
function urlText(collection: Collection): string {
	return collection.openIn ? `, and its url, its link in ${collection.openIn} for the person` : '';
}

function listDescription(collection: Collection): string {
	const search = collection.searchHint ? ' Can be searched.' : '';
	const nested = collection.nested
		? ` ${collection.name} hold others: one with hasChildren lists what is inside it as parent, and the list says where it is in trail.`
		: '';
	const order = collection.upcoming ? 'from now on, soonest first' : 'newest first';
	return `List ${collection.name.toLowerCase()}, ${order}, a page at a time, with each record’s id for ${toolName(collection.id, 'view')}${urlText(collection)}.${search}${nested}`;
}

function collectionTools(integration: Integration, collection: Collection): CollectionTool[] {
	const make = (
		kind: CollectionTool['kind'],
		operation: string,
		rest: Pick<CollectionTool, 'title' | 'description' | 'inputSchema'> & {
			where?: Condition;
			readOnly?: true;
			requires?: string;
		},
	): CollectionTool[] => {
		const action = requiredAction(collection, operation);
		const found = integration.actions.find((candidate) => candidate.id === action);
		if (!action || !found) {
			return [];
		}
		const {readOnly: commandReadOnly, ...tool} = rest;
		const readOnly = kind === 'list' || kind === 'get' || commandReadOnly === true;
		return [
			{
				name: toolName(collection.id, operation),
				collectionId: collection.id,
				kind,
				operation,
				action,
				readOnly,
				risk: found.risk,
				reachesOthers: found.reachesOthers ?? false,
				...tool,
			},
		];
	};
	const writes = collection.writes;
	const createLabel = collection.createLabel ?? `Create ${collection.singular}`;

	return [
		...make('list', 'list', {
			title: `List ${collection.name}`,
			description: listDescription(collection),
			inputSchema: listSchema(collection),
		}),
		...make('get', 'view', {
			title: `Open ${collection.singular}`,
			description: `Open one ${collection.singular} by its id, with every field${urlText(collection)}.`,
			inputSchema: objectSchema({id: ID_PROPERTY}, ['id']),
		}),
		...(writes.create
			? make('create', 'create', {
					title: createLabel,
					description: `${createLabel}: a new ${collection.singular} from the fields given; any left out are empty.`,
					inputSchema: objectSchema({
						...parentProperty(collection, 'to make it inside'),
						...valueProperties(integration, collection),
					}),
				})
			: []),
		...(writes.update
			? make('update', 'update', {
					title: `Edit ${collection.singular}`,
					description: `Edit a ${collection.singular}: only the fields given change.${conditionText(collection, collection.editable)}`,
					inputSchema: objectSchema(
						{id: ID_PROPERTY, ...valueProperties(integration, collection)},
						['id'],
					),
					where: collection.editable,
				})
			: []),
		...(writes.delete
			? make('delete', 'delete', {
					title: `Delete ${collection.singular}`,
					description: `Delete a ${collection.singular} for good.${conditionText(collection, collection.editable)}`,
					inputSchema: objectSchema({id: ID_PROPERTY}, ['id']),
					where: collection.editable,
				})
			: []),
		...(collection.commands ?? []).flatMap((command) => {
			const action = integration.actions.find((candidate) => candidate.id === command.action);
			const what = action?.description ? ` ${action.description}.` : '';
			if (command.on === 'new') {
				return make('newCommand', command.id, {
					title: command.label,
					description:
						command.description ??
						`${command.label} a new ${collection.singular} from the fields given, without saving it first.${what}`,
					inputSchema: objectSchema(valueProperties(integration, collection, command.fields)),
					readOnly: command.readOnly,
					...(command.requires ? {requires: command.requires} : {}),
				});
			}
			return make('command', command.id, {
				title: command.label,
				description: `${command.label}: one ${collection.singular}, by its id.${what}${conditionText(collection, command.where)}`,
				inputSchema: objectSchema({id: ID_PROPERTY}, ['id']),
				where: command.where,
			});
		}),
	];
}

// A server's tools: a custom server's, each needing the action of its own name, and read-only where
// it says so; or those an integration passes on, each needing the action it names, whose risk it
// has, and leaving out any it doesn't name.
function serverTools(integration: Integration, tools: McpTool[]): ServerTool[] {
	const passed = integration.passedTools;
	if (passed) {
		return tools.flatMap((tool) => {
			const rule = passed.tools[tool.name];
			const action = integration.actions.find((candidate) => candidate.id === rule?.action);
			if (!rule || !action) {
				return [];
			}
			return [
				{
					name: tool.name,
					title: mcpToolTitle(tool),
					description: tool.description ?? '',
					kind: 'call' as const,
					operation: tool.name,
					action: action.id,
					...(rule.requires ? {requires: rule.requires} : {}),
					...(rule.updating ? {updating: rule.updating} : {}),
					readOnly: mcpToolReadsOnly(tool),
					risk: action.risk,
					reachesOthers: action.reachesOthers ?? false,
					inputSchema: tool.inputSchema,
				},
			];
		});
	}
	return tools.map((tool) => ({
		name: tool.name,
		title: mcpToolTitle(tool),
		description: tool.description ?? '',
		kind: 'call',
		operation: tool.name,
		action: tool.name,
		readOnly: mcpToolReadsOnly(tool),
		risk: mcpToolRisk(tool),
		reachesOthers: tool.annotations?.openWorldHint === true,
		inputSchema: tool.inputSchema,
	}));
}

// An integration's own tools, each with the risk of the action it needs; one naming an action the
// integration lacks is left out, as a collection's would be.
function nativeTools(integration: Integration): ApiTool[] {
	return (integration.tools ?? []).flatMap((tool) => {
		const action = integration.actions.find((candidate) => candidate.id === tool.action);
		if (!action) {
			return [];
		}
		return [
			{
				name: tool.name,
				title: tool.title,
				description: tool.description,
				kind: 'native' as const,
				operation: tool.name,
				action: action.id,
				...(tool.requires ? {requires: tool.requires} : {}),
				readOnly: tool.readOnly === true,
				risk: action.risk,
				reachesOthers: action.reachesOthers ?? false,
				inputSchema: tool.inputSchema,
			},
		];
	});
}

/**
 * Every tool of an integration, whatever an agent may do: its collections' and then its own; or its
 * server's, for a custom server or one whose server's tools it passes on, none until the server
 * has listed them.
 */
export function integrationTools(integration: Integration): Tool[] {
	if (integration.mcpTools || integration.passedTools) {
		return serverTools(integration, integration.mcpTools ?? []);
	}
	return [
		...integration.collections.flatMap((collection) => collectionTools(integration, collection)),
		...nativeTools(integration),
	];
}

export function findTool(integration: Integration, name: string): Tool | undefined {
	return integrationTools(integration).find((tool) => tool.name === name);
}

/**
 * The action, of those a tool needs, that `actions`, as `effectiveActions` gives them for an agent,
 * lack: none where the agent can run it. A server's tool that both makes and changes records needs
 * either, each run checked for the one it does.
 */
export function missingAction(tool: Tool, actions: string[]): string | undefined {
	const updating = tool.kind === 'call' ? tool.updating : undefined;
	const acts =
		actions.includes(tool.action) || (updating !== undefined && actions.includes(updating));
	if (!acts) {
		return tool.action;
	}
	if (tool.requires !== undefined && !actions.includes(tool.requires)) {
		return tool.requires;
	}
	return undefined;
}
