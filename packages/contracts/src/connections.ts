import {mcpToolSchema} from '@proxy/integrations';
import {EMAIL_PROVIDERS} from '@proxy/utils/email-providers';
import {z} from 'zod';

/**
 * An organization's connections (`/api/orgs/:org/connections/…`): the ones the person uses, their
 * own and those shared with them, and connecting, renaming, sharing and setting the defaults of
 * one.
 */

/** The parts of the provider an action reaches (`only`), or all but (`not`). */
export const partsReachedSchema = z.union([
	z.object({only: z.array(z.string())}),
	z.object({not: z.array(z.string())}),
]);

export type PartsReached = z.infer<typeof partsReachedSchema>;

// "A, B and C".
function andList(values: string[]): string {
	if (values.length < 2) {
		return values.join('');
	}
	return `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`;
}

/** "only for DNS, Zone and Cache Purge", "not for Workers Scripts and D1". */
export function partsReachedText(reached: PartsReached): string {
	if ('only' in reached) {
		return `only for ${andList(reached.only)}`;
	}
	return `not for ${andList(reached.not)}`;
}

export const connectionSchema = z.object({
	id: z.string(),
	/** The organization it is in. */
	orgId: z.string(),
	integrationId: z.string(),
	account: z.string(),
	/** The member whose connection it is: who connected it, and who changes, shares and disconnects it. */
	ownerUserId: z.string(),
	/** Their name, or else their address, while they are in its organization. */
	owner: z.string().nullable(),
	/** Shared with every member of its organization. */
	sharedWithEveryone: z.boolean(),
	/** The members it is shared with by name, each by their name or else their address, the first shared with first. */
	sharedWith: z.array(z.object({userId: z.string(), name: z.string()})),
	/** Anyone but its owner uses it: shared with every member, or with any by name. */
	shared: z.boolean(),
	/**
	 * The member's own vault or Sandboxes, made for them rather than connected: neither renamed,
	 * shared nor disconnected.
	 */
	builtIn: z.boolean(),
	/**
	 * The actions an agent without a setting of its own gets, in the catalog's order. An agent's own
	 * settings live on the agent.
	 */
	defaults: z.array(z.string()),
	/**
	 * A custom MCP server's tools, as the server last listed them: what its actions are. Null for
	 * every other integration.
	 */
	tools: z.array(mcpToolSchema).nullable(),
	/**
	 * What the person called the connection, where they named it; null for every other
	 * integration, which is called by its integration.
	 */
	name: z.string().nullable(),
	/**
	 * The actions the connection's sign-in didn't cover, in the catalog's order: no agent gets them
	 * until the person signs in again and allows them.
	 */
	unavailable: z.array(z.string()),
	/**
	 * For each action the sign-in covers only in part, by action id, the parts of the provider it
	 * reaches or those it doesn't, whichever are fewer: `{"write": {"only": ["DNS"]}}`. Null where
	 * what the sign-in granted wasn't kept.
	 */
	notGranted: z.record(z.string(), partsReachedSchema).nullable(),
	/**
	 * The connection has no sign-in at all, as one moved over from a custom MCP server may not:
	 * every action is unavailable until the person signs in.
	 */
	signInNeeded: z.boolean(),
});

export type Connection = z.infer<typeof connectionSchema>;

/** `GET connections`: the connections the person uses in the organization, their own and those shared with them. */
export const connectionListSchema = z.object({connections: z.array(connectionSchema)});

const MAX_NAME_LENGTH = 80;

/**
 * `PUT connections/:connectionId/name`: an empty name is none of its own, so the connection shows
 * as its integration again.
 */
export const renameConnectionBodySchema = z.object({
	name: z
		.string()
		.trim()
		.max(MAX_NAME_LENGTH, `The name can be at most ${MAX_NAME_LENGTH} characters`),
});

/**
 * `PUT connections/:connectionId/defaults`: actions turned on or off for every agent without a
 * setting of its own, such as `{actions: {read: true, send: false}}`; actions left out stay as they
 * are.
 */
export const setDefaultsBodySchema = z.object({actions: z.record(z.string(), z.boolean())});

/** `shared` beside what a connect form sends: true shares the new connection with every member. */
export const shareBodySchema = z.object({shared: z.boolean().optional()});

/**
 * `PUT connections/:connectionId/sharing`: who the connection is shared with, all of it at once:
 * every member of the organization, the members named, both or, with neither, nobody. Whoever is
 * left out loses it at once.
 */
export const setSharingBodySchema = z.object({
	everyone: z.boolean(),
	userIds: z.array(z.string().min(1)).max(500),
});

/**
 * `PUT /api/orgs/:org/connections/:connectionId/org`: another organization of the person's to move
 * their connection into, by its slug.
 */
export const moveConnectionBodySchema = z.object({
	org: z.string().min(1),
});

/** Where a sign-in ends when not on the connection's page: the welcome flow it began from. */
export const returnToSchema = z.enum(['welcome']);

export type ReturnTo = z.infer<typeof returnToSchema>;

/** What a connection the person names is called, as the custom MCP form's is. */
export const connectionNameSchema = z
	.string()
	.trim()
	.min(1, 'Give the connection a name')
	.max(MAX_NAME_LENGTH, `The name can be at most ${MAX_NAME_LENGTH} characters`);

/** `POST connections/vault`: a new vault under the name the person gives it, their own or, `shared`, every member's. */
export const createVaultBodySchema = z
	.object({name: connectionNameSchema})
	.extend(shareBodySchema.shape);

/** `POST connections/files`: a new drive under the name the person gives it, their own or, `shared`, every member's. */
export const createDriveBodySchema = z
	.object({name: connectionNameSchema})
	.extend(shareBodySchema.shape);

const hostnameSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'Not a hostname');

/**
 * `POST connections/email/test`: a mailbox signed in to with an app password, saving nothing. Only
 * the standard mail ports, so a typed-in server can't point the api at anything else on its
 * network.
 */
export const mailboxBodySchema = z.object({
	provider: z.enum(EMAIL_PROVIDERS.map((provider) => provider.id)),
	email: z.string().trim().toLowerCase().pipe(z.email()),
	password: z.string().min(1),
	servers: z
		.object({
			imapHost: hostnameSchema,
			smtpHost: hostnameSchema,
			smtpPort: z.union([z.literal(465), z.literal(587)]),
		})
		.optional(),
});

/** `POST connections/email`: the mailbox connected, the person's own or, `shared`, every member's. */
export const connectEmailBodySchema = mailboxBodySchema.extend(shareBodySchema.shape);

/**
 * How a database connection is encrypted: verifying the server's certificate against the host's
 * name, encrypted but taking any certificate, as a self-signed one, or in the clear.
 */
export const TLS_MODES = ['verify', 'require', 'off'] as const;

// A host is a name or an address, in brackets when IPv6: no spaces, no path.
const hostSchema = z
	.string()
	.trim()
	.min(1)
	.max(253)
	.regex(/^[a-zA-Z0-9.\-:[\]]+$/, 'Not a host')
	.transform((host) => host.replace(/^\[(.*)\]$/, '$1'));

/**
 * `POST connections/<postgres|mysql>/test`: a database connection as typed in: the server, the
 * database and the user. The password may be empty, as a local database's can be.
 */
export const databaseBodySchema = z.object({
	host: hostSchema,
	port: z.number().int().min(1).max(65535),
	database: z.string().trim().min(1).max(200),
	username: z.string().trim().min(1).max(200),
	password: z.string().max(1000),
	tls: z.enum(TLS_MODES),
});

/** `POST connections/<postgres|mysql>`: the database connected, the person's own or, `shared`, every member's. */
export const connectDatabaseBodySchema = databaseBodySchema.extend(shareBodySchema.shape);

/**
 * `POST connections/mcp`: a custom MCP server by its address, under the name the person gives it,
 * with a token where the server takes one. A token is sent as a header, where a line break has no
 * place.
 */
export const connectMcpBodySchema = z.object({
	name: connectionNameSchema,
	url: z.string(),
	token: z
		.string()
		.trim()
		.regex(/^[^\r\n]*$/, 'The token can’t have line breaks')
		.optional(),
	returnTo: returnToSchema.optional(),
	/** For every member of the organization rather than the person's own. */
	shared: z.boolean().optional(),
	/** Sent from the browser for the desktop app, whose window the server's sign-in page would turn away: the sign-in ends on the page that hands back to the app. */
	desktop: z.boolean().optional(),
});

/** Connected, with the new connection, or the server asks for a sign-in, begun, at the page the browser goes to. */
export const connectMcpSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('connected'), connection: connectionSchema}),
	z.object({kind: z.literal('signIn'), url: z.string()}),
]);

/**
 * `GET connections/:connectionId/server`: the custom MCP server a connection reaches, for whoever
 * may change it: its address without the query, which may hold a key, and how it is signed in to.
 */
export const customMcpServerSchema = z.object({
	url: z.string(),
	auth: z.enum(['none', 'token', 'oauth']),
});

export type CustomMcpServer = z.infer<typeof customMcpServerSchema>;

/**
 * `PUT connections/:connectionId/server`: a custom MCP connection moved to another address, given
 * another token, or both, its name, settings and activity kept. `url` left out keeps the address,
 * its query too; `token` left out keeps the token while the server stays on the same origin, `null`
 * drops it. Answered as connecting is: connected, or the sign-in the server asks for, begun.
 */
export const editMcpServerBodySchema = z.object({
	url: z.string().optional(),
	token: z
		.string()
		.trim()
		.min(1, 'Enter the token, or remove it')
		.regex(/^[^\r\n]*$/, 'The token can’t have line breaks')
		.nullable()
		.optional(),
	/** Sent from the browser for the desktop app, as connecting is. */
	desktop: z.boolean().optional(),
});

/**
 * `POST connections/<integration>` for one that takes an API key: a new connection, the person's
 * own or every member's, or the one given the key.
 */
export const connectWithKeyBodySchema = z
	.object({
		key: z.string().trim().min(1, 'Paste the API key').max(1000, 'That is too long for an API key'),
		/** The connection to give the key, as its page does; else a new one. */
		connection: z.string().optional(),
	})
	.extend(shareBodySchema.shape);

/**
 * `POST connections/plaid/link-token`: a Link token for a new bank, or, with `connectionId`, for
 * signing in again to the bank of that connection.
 */
export const plaidLinkTokenBodySchema = z.object({connectionId: z.string().min(1).optional()});

export const plaidLinkTokenSchema = z.object({linkToken: z.string()});

/** `POST connections/plaid`: the public token Plaid Link answered with, the person's own bank or every member's. */
export const connectPlaidBodySchema = z
	.object({publicToken: z.string().min(1)})
	.extend(shareBodySchema.shape);

/**
 * A tab of a browser profile, as the member whose profile it is is shown it, each in a browser of
 * its own. Each is an agent's (`agentsTab`), opened for a task, or the person's own, opened to sign
 * in to sites in it (`task` none). An agent's is driven by it (`controller` agent) until it hands it
 * over for a step only the person can do, which `reason` says, or the person takes it, with no
 * reason; either way it is the person's to drive (`controller` person) until they give it back. They
 * see any tab through its live view (`./live-view`), driving those that are theirs to.
 */
export const browserTabViewSchema = z.object({
	id: z.string(),
	controller: z.enum(['agent', 'person']),
	// An agent's, whoever drives it now; not one the person opened.
	agentsTab: z.boolean(),
	// The title of the task the tab was opened for; none for the person's own, or a task since deleted.
	task: z.string().nullable(),
	// Why the agent handed it over, in the agent's words; none but for one handed over, not for one the person took.
	reason: z.string().nullable(),
	// Where it was last seen, and its page's title.
	url: z.string(),
	title: z.string(),
	// Put to sleep, left unused: its browser closed, opened again at its page by its next use.
	asleep: z.boolean(),
	// The name of the owner's computer its browser reaches the web through, where the profile browsed
	// from their computer as the browser started; none where it goes out through the server's
	// browsers' network, or asleep.
	computer: z.string().nullable(),
});

export type BrowserTabView = z.infer<typeof browserTabViewSchema>;

/** `POST connections/:id/browser/tabs`: the person's own tab just opened. */
export const browserTabOpenedSchema = browserTabViewSchema.pick({id: true});

/**
 * Browsing from the profile owner's computer (`./egress`): whether this server's browsers can, and
 * whether the profile's do, a browser started only while one of the owner's computers is online.
 */
export const browserEgressViewSchema = z.object({
	offered: z.boolean(),
	on: z.boolean(),
	/**
	 * The owner's computers online, the one a browser started now goes out through first; none
	 * where it isn't offered, and null where they couldn't be asked for just now.
	 */
	computers: z.array(z.object({id: z.string(), name: z.string()})).nullable(),
});

export type BrowserEgressView = z.infer<typeof browserEgressViewSchema>;

/** `PUT connections/:id/browser/egress`: whether the profile's browsers started from now on browse from the owner's computer. */
export const setBrowserEgressBodySchema = z.object({on: z.boolean()});

/**
 * `connections/:id/browser`: the tabs of a browser profile, open or asleep, the first opened first,
 * and where its browsers reach the web from. Agents browse the profile at once, each tab in a
 * browser of its own, started with its sign-ins as last saved.
 */
export const browserViewSchema = z.object({
	tabs: z.array(browserTabViewSchema),
	egress: browserEgressViewSchema,
});

export type BrowserView = z.infer<typeof browserViewSchema>;
