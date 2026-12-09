import type {IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';

import {Err, type Result} from 'ts-results-es';
import {WebSocketServer, type WebSocket} from 'ws';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import {touchBrowserTab} from '@proxy/db/browser-session';
import type {LiveViewEvent} from '@proxy/contracts/live-view';

import {log, serializeError} from '../../observability/log';
import {getAllowedOrigin} from '../../server/middleware/allowed-origin';
import {authenticateApiRequest} from '../../utils/auth';
import {requireViewerOf} from '../../utils/user-org';
import {runLiveView} from './live-view';
import {browserOffered} from './profiles';
import {NOT_OFFERED, requireProfile} from './routes';
import {noLongerPersons, reachPersonsTab} from './sessions';

/**
 * The live view's socket (`@proxy/contracts/live-view`): an upgrade of
 * `GET /api/orgs/:org/connections/:connectionId/browser/tabs/:tabId/live`, taken on the server
 * itself, since express sees no upgrades, behind the browser routes' guards: the web app's own
 * origin (a page elsewhere can open a socket with the person's cookie), signed in, and a profile
 * they use. A refused upgrade is answered with the error's status; once open, what keeps the view
 * from starting is said in an `ended` event. Several members may watch and drive a tab at once.
 */

const PATH = /^\/api\/orgs\/([^/]+)\/connections\/([^/]+)\/browser\/tabs\/([^/]+)\/live$/;

// What one message from the web app may be: a long paste is the most.
const sockets = new WebSocketServer({noServer: true, maxPayload: 64 * 1024});

const allowedOrigin = getAllowedOrigin();

type Asked = {org: string; connectionId: string; tabId: string};

// Who asked to watch, in which organization, and the connection.
type Authorized = {userId: string; org: string; connectionId: string};

// The organization, connection and tab the upgrade is for, where it is the live view's address.
function readPath(url: string | undefined): Asked | null {
	const match = PATH.exec(URL.canParse(url ?? '', 'http://api') ? new URL(url ?? '', 'http://api').pathname : '');
	if (match === null) {
		return null;
	}
	return {org: decodeURIComponent(match[1] ?? ''), connectionId: decodeURIComponent(match[2] ?? ''), tabId: decodeURIComponent(match[3] ?? '')};
}

// The member and the connection they may watch, by the request's origin, session cookie and address.
function authorize(request: IncomingMessage, asked: Asked): Promise<Result<Authorized, ApiError>> {
	return Do(async ($) => {
		if (allowedOrigin !== null && request.headers.origin !== allowedOrigin) {
			return $(Err(ApiErr.forbidden()));
		}
		const {userId} = $(await authenticateApiRequest(request.headers));
		const viewer = $(await requireViewerOf(userId, asked.org));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		const connection = $(await requireProfile(viewer, asked.connectionId));
		return {userId, org: asked.org, connectionId: connection.id};
	});
}

function refuse(socket: Duplex, status: number): void {
	socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Refused'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Why the view of the tab ends, asked every few seconds: the profile no longer shared with the
// member, or the tab no longer theirs to drive; null while neither.
function endedFor({userId, org, connectionId}: Authorized, tabId: string): Promise<Result<string | null, ApiError>> {
	return Do(async ($) => {
		const viewer = await requireViewerOf(userId, org);
		const profile = viewer.isErr() ? viewer : await requireProfile(viewer.value, connectionId);
		if (profile.isErr() && profile.error.kind === 'not_found') {
			return 'This profile is no longer shared with you.';
		}
		$(profile);
		return $(await noLongerPersons(connectionId, tabId, userId));
	});
}

// The view of the tab on the socket, or why there is none; what the person does in it a use of the
// tab, so the sweeper closes it once they leave it.
async function open(socket: WebSocket, authorized: Authorized, tabId: string): Promise<void> {
	const {userId, connectionId} = authorized;
	const reached = await reachPersonsTab(connectionId, tabId, userId);
	if (reached.isErr()) {
		const ended: LiveViewEvent = {type: 'ended', message: 'message' in reached.error && reached.error.message ? reached.error.message : 'The tab could not be shown.'};
		socket.send(JSON.stringify(ended));
		socket.close(1000);
		return;
	}
	const {tab, cdpUrl} = reached.value;
	await runLiveView(socket, {
		cdpUrl,
		targetId: tab.targetId,
		ended: () => endedFor(authorized, tab.id),
		used: () => touchBrowserTab(tab.id),
		describe: {connectionId, sessionId: tab.sessionId, tabId: tab.id},
	});
}

/** Takes an upgrade to the live view's socket on the api's server; any other is refused. */
export function handleLiveViewUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
	const asked = readPath(request.url);
	if (asked === null) {
		refuse(socket, 404);
		return;
	}
	void (async () => {
		const authorized = await authorize(request, asked);
		if (authorized.isErr()) {
			refuse(socket, authorized.error.statusCode);
			return;
		}
		sockets.handleUpgrade(request, socket, head, (opened) => {
			void open(opened, authorized.value, asked.tabId);
		});
	})().catch((error: unknown) => {
		log.error('A live view could not be opened', serializeError(error));
		socket.destroy();
	});
}

/** Closes every live view on this instance, as it shuts down: the web app opens each again, on another. */
export function closeLiveViews(): void {
	for (const socket of sockets.clients) {
		socket.close(1012);
	}
}
