import type {IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';

import {Err, Result} from 'ts-results-es';
import {WebSocketServer, type WebSocket} from 'ws';

import {ApiErr, type ApiError, Do} from '@proxy/utils';
import {touchBrowser} from '@proxy/db/browser-session';
import type {LiveViewEvent} from '@proxy/contracts/live-view';

import {log, serializeError} from '../../observability/log';
import {getAllowedOrigin} from '../../server/middleware/allowed-origin';
import {authenticateApiRequest} from '../../utils/auth';
import {requireViewerOf} from '../../utils/user-org';
import {runLiveView} from './live-view';
import type {StoredConnectionRow} from '../../connections/managed';
import {browserOffered} from './profiles';
import {NOT_OFFERED, requireProfile} from './routes';
import {reachShownTab, shownTab} from './sessions';

/**
 * The live view's socket (`@proxy/contracts/live-view`): an upgrade of
 * `GET /api/orgs/:org/connections/:connectionId/browser/tabs/:tabId/live`, taken on the server
 * itself, since express sees no upgrades, behind the browser routes' guards: the web app's own
 * origin (a page elsewhere can open a socket with the person's cookie), signed in, and their own
 * profile, whose every tab they may see, an agent's included. A refused upgrade is answered with the
 * error's status; once open, what keeps the view from starting is said in an `ended` event. The
 * person may watch a tab in several windows at once.
 */

const PATH = /^\/api\/orgs\/([^/]+)\/connections\/([^/]+)\/browser\/tabs\/([^/]+)\/live$/;

// What one message from the web app may be: a long paste is the most.
const sockets = new WebSocketServer({noServer: true, maxPayload: 64 * 1024});

const allowedOrigin = getAllowedOrigin();

type Asked = {org: string; connectionId: string; tabId: string};

// The organization, connection and tab the upgrade is for, where it is the live view's address:
// none where a part of it won't decode, as `%ZZ`, which would otherwise throw where nothing catches
// it, before anyone is asked who they are.
function readPath(url: string | undefined): Asked | null {
	const match = PATH.exec(URL.canParse(url ?? '', 'http://api') ? new URL(url ?? '', 'http://api').pathname : '');
	if (match === null) {
		return null;
	}
	const parts = Result.all([decoded(match[1]), decoded(match[2]), decoded(match[3])]);
	if (parts.isErr()) {
		return null;
	}
	const [org, connectionId, tabId] = parts.value;
	return {org, connectionId, tabId};
}

function decoded(part: string | undefined): Result<string, Error> {
	return Result.wrap<string, Error>(() => decodeURIComponent(part ?? ''));
}

// The profile the member watches, their own, by the request's origin, session cookie and address.
function authorize(request: IncomingMessage, asked: Asked): Promise<Result<StoredConnectionRow, ApiError>> {
	return Do(async ($) => {
		if (allowedOrigin !== null && request.headers.origin !== allowedOrigin) {
			return $(Err(ApiErr.forbidden()));
		}
		const {userId} = $(await authenticateApiRequest(request.headers));
		const viewer = $(await requireViewerOf(userId, asked.org));
		if (!(await browserOffered(viewer))) {
			return $(Err(ApiErr.unavailable(NOT_OFFERED)));
		}
		return $(await requireProfile(viewer, asked.connectionId));
	});
}

function refuse(socket: Duplex, status: number): void {
	socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Refused'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// The view of the tab on the socket, or why there is none. One the person drives is opened again at
// its page where it is asleep, and what they do in it is a use of it, noting where it is, so the
// sweeper puts it to sleep once they leave it; one an agent drives is only watched, never opened
// again nor kept awake by it, and is not shown asleep. It ends once the tab is closed, as it is with
// the profile once its member leaves, or put to sleep; who drives it may change meanwhile.
async function open(socket: WebSocket, connection: StoredConnectionRow, browserId: string): Promise<void> {
	const reached = await reachShownTab(connection, browserId);
	if (reached.isErr()) {
		const ended: LiveViewEvent = {type: 'ended', message: 'message' in reached.error && reached.error.message ? reached.error.message : 'The tab could not be shown.'};
		socket.send(JSON.stringify(ended));
		socket.close(1000);
		return;
	}
	const {browser, cdpUrl} = reached.value;
	await runLiveView(socket, {
		cdpUrl,
		targetId: browser.targetId,
		by: browser.controller,
		shown: () => shownTab(connection.id, browser.id),
		used: (at) => touchBrowser(browser.id, at ?? undefined),
		describe: {connectionId: connection.id, browserId: browser.id},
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
