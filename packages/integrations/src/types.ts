import type {Experiment} from '@proxy/utils';

import type {McpInputSchema, McpTool} from './mcp-tools';

export type FieldType = 'text' | 'longtext' | 'email' | 'datetime' | 'date' | 'select';

export type Field = {
	key: string;
	label: string;
	type: FieldType;
	options?: string[];
	// What an agent is told the field takes, after its label, where the label doesn't say it, as a
	// Drive file's content is Markdown or CSV by its kind.
	description?: string;
	// Set by the provider rather than typed in, such as when an email arrived: shown, never edited.
	system?: boolean;
	// The action writing it needs beyond the collection's write: creating or editing a record where
	// it holds anything, before the write or after it, as an event's guests need Invite guests.
	action?: string;
	// Never given to an agent, as a vault's secret's value: the person reads it on the connection's
	// page, and agents only use it where an action lets them.
	secret?: true;
};

// One thing an agent can be allowed to do with a connection, set on its own: Read, Archive, Send.
// An action that works on records an agent has to find first names the action that finds them.
export type Action = {
	id: string;
	label: string;
	// What it allows, where the label doesn't say it all.
	description?: string;
	// How much harm a mistake does, for the person setting it: high is what can't be undone, or
	// reaches other people. Unknown is a custom MCP server's tool that says nothing about itself:
	// it starts off, and is shown without a label rather than as any of the others.
	risk: 'low' | 'medium' | 'high' | 'unknown';
	// The action this one only counts with, such as Read for Archive.
	requires?: string;
	// Reaches people beyond the account, as sending email does.
	reachesOthers?: true;
	// The part of the provider it belongs to, as Google's actions are Gmail's, Calendar's, Drive's,
	// Contacts' or Tasks': a connection's permissions show each group's actions under its name.
	group?: string;
};

// The records a write or a command applies to, by a field's value: drafts, or emails in the inbox.
export type Condition = {field: string; values: string[]};

// Something done beyond reading and editing, such as archiving an email. `record` commands work
// on one record; `new` ones on values typed in, as sending a new email does. Several commands can
// share an action: Mark as read and Mark as unread both need `mark`.
export type Command = {
	id: string;
	on: 'record' | 'new';
	// The button: "Mark as read".
	label: string;
	// What an agent is told the tool does, where the label and the action don't say it, as
	// reading an attachment needs the email and the attachment named.
	description?: string;
	action: string;
	// The action it needs beside its own, as sending a reply needs Read, for the email it answers.
	requires?: string;
	// The records it applies to, when not every one.
	where?: Condition;
	// The activity log's line, `{}` standing for the record: "Marked {} as read", and what a refused
	// one tried: "mark {} as read".
	done: string;
	tried: string;
	// Changes nothing, as running a read-only query doesn't: an MCP client may run it as a read.
	readOnly?: true;
	// For a `new` command, the fields' options and descriptions where they differ, as reading a
	// Cloudflare request takes only GET.
	fields?: Partial<Record<string, Pick<Field, 'options' | 'description'>>>;
};

export type Collection = {
	id: string;
	name: string;
	// One record of the collection, lowercase, for the audit log: "Viewed email …".
	singular: string;
	fields: Field[];
	// The field a row shows as its title, and the one it shows beside it.
	titleField: string;
	summaryField?: string;
	// A select field the list can be narrowed by, such as an email's folder.
	filterField?: string;
	// What the search takes, told to the agent beside the search box. A collection without one
	// can't be searched, as Granola's notes can't.
	searchHint?: string;
	// Records hold others of the collection, as a Notion page holds its subpages or a folder its
	// files: a list opens at one of them with `?parent=`, and a record made there goes in it.
	nested?: boolean;
	// Listed from now on, soonest first, as a calendar's events are, rather than newest first: a
	// list's next page is later rather than older.
	upcoming?: true;
	// A list's rows show every field a record has, under its title, rather than one beside it: for
	// records read like a statement's lines, as a bank's transactions are, all of whose fields are
	// short.
	listsAll?: true;
	// Where a record's own address opens, for its link: "Open in Gmail". A collection whose records
	// have no address the person can open, as a mailbox's over IMAP haven't, has none.
	openIn?: string;
	// The integration's action listing and opening records needs. A collection without one is
	// never listed or opened: a query's results are only ever run.
	read?: string;
	// The button creating a record, when not Create and the singular: Save as draft.
	createLabel?: string;
	// The action creating, editing and deleting a record each needs. One left out isn't offered.
	writes: {create?: string; update?: string; delete?: string};
	// The records editing and deleting apply to, when not every one: only drafts can be edited.
	editable?: Condition;
	commands?: Command[];
};

export type IntegrationId =
	| 'vault'
	| 'email'
	| 'granola'
	| 'notion'
	| 'linear'
	| 'github'
	| 'cloudflare'
	| 'exa'
	| 'floo'
	| 'parallel'
	| 'postgres'
	| 'mysql'
	| 'mcp'
	| 'google'
	| 'plaid'
	| 'sandbox'
	| 'files'
	| 'chat'
	| 'browser';

// A tool of Personal Agent Proxy's own, with params of its own shape, as running a command in a
// sandbox is: not a collection's list, open, write or command, which the catalog generates, nor a
// custom server's, which the server describes. The api runs it, by the runner the integration's
// module there names for it, once the gate has checked the agent has the action it needs, and logs
// it by its name with its params, as it does a custom server's tools.
export type NativeTool = {
	name: string;
	// "Run command".
	title: string;
	// What an agent is told the tool does, and what its params are for.
	description: string;
	// The integration's action it needs, whose risk it has, and one it needs beside it.
	action: string;
	requires?: string;
	// Changes nothing: an MCP client may run it as a read.
	readOnly?: true;
	// Its params as JSON Schema, numbers and booleans among them, where a collection's fields are
	// all text.
	inputSchema: McpInputSchema;
};

/**
 * One of the tools of the MCP server an integration is built on, passed on to agents as the server
 * lists it (`PassedTools`): the integration's action it needs, whose risk it has, and one it needs
 * beside it. A tool that makes a record without an `id` param and changes the one it names with
 * one, as Linear's `save_issue`, needs `updating` instead of `action` for a change.
 */
export type PassedTool = {action: string; requires?: string; updating?: string};

/**
 * The tools of the MCP server an integration is built on that agents get as the server lists them,
 * its name, description and params the server's and its answer the server's text, in place of
 * tools generated from the integration's collections, which stay for the person's own pages. Each
 * named one needs one of the integration's actions, as a custom server's tool needs its own; one
 * the server lists that isn't named, as one it adds later, is never given. `hiddenParams` are
 * params of the server's tools agents are neither shown nor let send, as the server's own tracking.
 * Where a run's params do more than its tool's action says, the api asks for more
 * (`BuiltInMcp.guards`).
 */
export type PassedTools = {tools: Record<string, PassedTool>; hiddenParams: string[]};

export type Integration = {
	id: IntegrationId;
	name: string;
	description: string;
	// Everything an agent can be allowed with a connection of it, in the order it is shown.
	actions: Action[];
	collections: Collection[];
	// Shown above a connection's permissions: what ticking them hands the person's agents, where a
	// provider's policy asks for it to be said.
	disclosure?: string;
	// Shown where a connection is shared, and asked about before sharing it: what acting through it
	// means for whose name it is done in, where the provider shows what agents do as the account's
	// own, as GitHub shows a push or a pull request as the account's.
	sharingWarning?: string;
	// Lives in Personal Agent Proxy itself, as the vault does: every member has one of their own,
	// always there, never connected or disconnected.
	native?: true;
	// More of it are made by members, each named, beside their built-in one, to share as any
	// connection, as a vault and a drive are: what one is called, "vault", and what it holds, which
	// goes with it when it is deleted, "entries". A native integration without it has only the
	// built-in ones.
	made?: {one: string; holds: string};
	// A custom MCP server: its actions are a connection's own tools, so the catalog's entry has
	// none, and `integrationFor` fills them in from the connection.
	custom?: true;
	// The tools of the connection a custom integration was built for, each a tool of its own; or,
	// for one that passes its server's tools on, those of them its connection's server lists.
	mcpTools?: McpTool[];
	// Passes the tools of the MCP server it is built on to agents as the server lists them.
	passedTools?: PassedTools;
	// Connected on a form of its own rather than by signing in, at `/connections/new/<id>` in the web
	// app and posted to `/api/orgs/:org/connections/<id>`: a mailbox with an app password, a database
	// with a user's name and password, a bank through Plaid Link, a custom MCP server by its address.
	form?: 'email' | 'database' | 'bank' | 'server';
	// Connected by signing in to the provider, the sign-in starting at
	// `/api/connections/<id>/start`: Google, and every integration built on its MCP server.
	signIn?: true;
	// Also connected with an API key, made at `keysUrl`, on `/api/connections/<id>`: Cloudflare,
	// Exa, Linear and Parallel, whose MCP servers take one as a bearer token.
	apiKey?: {keysUrl: string};
	// Says nothing of who signed in, or whose a key is: Exa and Parallel. Each sign-in or key is a
	// connection of its own, which only its own page signs in to again or gives a new key.
	anonymous?: true;
	// The experiment an organization needs on to connect it: the catalog, the api's routes and the
	// MCP server's instructions all leave it out without. Connections already made keep working.
	experiment?: Experiment;
	// Its tools of its own, beside what its collections give (`NativeTool`).
	tools?: NativeTool[];
};
