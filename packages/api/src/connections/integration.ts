import type {Result} from 'ts-results-es';
import type {z} from 'zod';

import type {ApiError} from '@proxy/utils';
import type {IntegrationId} from '@proxy/integrations';
import type {BrowserView, Connection, plaidLinkTokenSchema} from '@proxy/contracts/connections';

import type {Drive, DriveAt} from '../native/files/drive';
import type {NativeToolAction, NativeToolAllowance, NativeToolRunner} from '../native/tool';
import type {Connector} from '../records/connector';
import type {AuthenticatedHandler, AuthenticatedResultHandler} from '../server/middleware/require-auth';
import type {StoredConnectionRow} from './managed';
import type {BuiltInMcp} from './mcp/built-in';

/**
 * Everything the api knows about one integration of the catalog's, each in its provider's own
 * directory (`<provider>/integration.ts`, or `native/<id>/integration.ts` for one that lives in
 * Personal Agent Proxy itself) and all of them in `integrations.ts`: its collections' connectors
 * and its own tools' runners, how it is connected and so the routes it has, what is undone at the
 * provider when a connection of it is deleted, and the actions a connection's sign-in didn't cover.
 */

/** A connection about to be deleted, as what undoes it at its provider reads it. */
export type DisconnectedConnection = {id: string; integrationId: string; account: string; credential: string | null};

/** A connection with its stored credential, as what its sign-in covered is read from it. */
/** A connection as stored: its credential, encrypted, and when the provider turned it down, if it did. */
export type StoredConnection = {id: string; integrationId: string; credential: string | null; credentialRejectedAt: Date | null};

/**
 * How an integration is connected, and so its routes (`create-api-router.ts`), each made when the
 * router is, since what makes them reaches this list in turn:
 * - `signIn`: signing in to the provider, the start at `/api/orgs/:org/connections/<id>/start`, a
 *   top-level navigation, and the callback at `/api/connections/<id>/callback`; and an API key at
 *   `/api/orgs/:org/connections/<id>`, where the provider takes one.
 * - `form`: a form of its own, connected at `/api/orgs/:org/connections/<id>` and tested, saving
 *   nothing, at `…/<id>/test`, as a mailbox and a database are.
 * - `bank`: Plaid Link in the browser, whose public token is exchanged at
 *   `/api/orgs/:org/connections/<id>`, with Link's token from `…/<id>/link-token`.
 * - `server`: a custom MCP server by its address, at `/api/orgs/:org/connections/<id>`, which
 *   connects it or begins its sign-in, coming back to `/api/connections/<id>/callback`.
 * - `website`: a website by its address, at `/api/orgs/:org/connections/<id>`, signed in to
 *   afterwards in a browser on the connection's page, at `…/connections/:connectionId/browser`:
 *   `/sign-in` opens it, a GET says what is open, `/done` saves the sign-in, a DELETE closes it.
 * `name` is the provider's in the routes' names, as the logs show them: "Start Google sign-in route".
 */
export type ConnectRoutes =
	| {kind: 'signIn'; name: string; routes: () => {handleStart: AuthenticatedHandler; handleCallback: AuthenticatedHandler; handleKey?: AuthenticatedResultHandler<Connection>}}
	| {kind: 'form'; name: string; routes: () => {handleConnect: AuthenticatedResultHandler<Connection>; handleTest: AuthenticatedResultHandler<void>}}
	| {kind: 'bank'; name: string; routes: () => {handleConnect: AuthenticatedResultHandler<Connection>; handleLinkToken: AuthenticatedResultHandler<z.infer<typeof plaidLinkTokenSchema>>}}
	| {kind: 'server'; name: string; routes: () => {handleConnect: AuthenticatedHandler; handleCallback: AuthenticatedHandler}}
	| {
			kind: 'website';
			name: string;
			routes: () => {
				handleConnect: AuthenticatedResultHandler<Connection>;
				handleStartSignIn: AuthenticatedResultHandler<BrowserView>;
				handleGetBrowser: AuthenticatedResultHandler<BrowserView>;
				handleFinishSignIn: AuthenticatedResultHandler<Connection>;
				handleCloseBrowser: AuthenticatedResultHandler<void>;
			};
	  };

/**
 * What is undone at the provider before a connection is deleted (`disconnect.ts`): `going` are the
 * connections deleted along with it, it included. One undone for an `account`, as Google's grant is,
 * is undone once for the connections of the same account deleted together; one for each
 * `connection`, as a Plaid bank login is, for each.
 */
export type Revoke = {per: 'account' | 'connection'; run: (connection: DisconnectedConnection, going: string[]) => Promise<Result<void, ApiError>>};

export type ApiIntegration = {
	id: IntegrationId;
	// Each collection's connector by the catalog's collection id (`records/connectors.ts`); none for
	// a custom MCP server, whose tools are called as they are.
	connectors: Partial<Record<string, Connector>>;
	// Each of the integration's own tools' runner by the tool's name (`native/tool.ts`), for one
	// with tools of its own.
	tools?: Partial<Record<string, NativeToolRunner>>;
	// The runs of its own tools the person allowed by what they did, whatever the agent's access,
	// by the tool's name (`native/tool.ts` NativeToolAllowance).
	allowances?: Partial<Record<string, NativeToolAllowance>>;
	// The action a run of one of its own tools needs where it depends on the run's params, by the
	// tool's name (`native/tool.ts` NativeToolAction); the tool's own action for every other.
	actions?: Partial<Record<string, NativeToolAction>>;
	// How a drive of it holds files (`native/files/drive.ts`), for one that keeps files: by path from
	// a sandbox, with `pap files`, and as bytes, made a blob and taken from one, as the run's agent
	// reaches it.
	drive?: (at: DriveAt) => Drive;
	// None for the vault, which is never connected.
	connect?: ConnectRoutes;
	// Built on its provider's MCP server (`built-in-mcp.ts`).
	builtInMcp?: BuiltInMcp;
	revoke?: Revoke;
	// What is put away before a connection moves to another organization (`route.ts`), as a
	// website's open browser is closed; whatever comes of it, the connection then moves.
	beforeMove?: (connection: StoredConnectionRow) => Promise<void>;
	// The actions the connection's sign-in didn't cover, as Google's consent screen lets a person
	// untick some (`unavailable.ts`); every other integration's sign-in covers all its actions.
	unavailableActions?: (connection: StoredConnection) => string[];
};
