import type {BrowserController} from '@prisma/client';
import type {Result} from 'ts-results-es';

import {type ApiError, Do, wrapDb} from '@proxy/utils';

import {db} from '.';

/**
 * Browser sessions (schema.prisma BrowserSession): the browser open on a website's connection, at
 * most one a connection, kept as its backend's ref and who drives it. The api's native/browser
 * module reads and writes them; opening one is fenced on the connection having none, so two
 * requests opening one at once never both keep a browser.
 */

export type BrowserSessionRow = {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
	heldByTaskId: string | null;
	heldAt: Date | null;
	controller: BrowserController;
	reason: string | null;
	lastUsedAt: Date;
	createdAt: Date;
};

const browserSessionSelect = {
	id: true,
	orgId: true,
	connectionId: true,
	backendId: true,
	backendRef: true,
	heldByTaskId: true,
	heldAt: true,
	controller: true,
	reason: true,
	lastUsedAt: true,
	createdAt: true,
} as const;

/** The connection's session, `Ok(null)` for none. */
export function getBrowserSession(
	connectionId: string,
): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return wrapDb(() =>
		db.browserSession.findUnique({where: {connectionId}, select: browserSessionSelect}),
	);
}

/**
 * The session's row, with the browser the backend made for it under the id it was given;
 * `Ok(null)` where the connection has one already, opened by another request meanwhile.
 */
export function createBrowserSession(data: {
	id: string;
	orgId: string;
	connectionId: string;
	backendId: string;
	backendRef: string;
	controller: BrowserController;
}): Promise<Result<BrowserSessionRow | null, ApiError>> {
	return Do(async ($) => {
		const {count} = $(
			await wrapDb(() => db.browserSession.createMany({data, skipDuplicates: true})),
		);
		if (count === 0) {
			return null;
		}
		return $(await getBrowserSession(data.connectionId));
	});
}

/** Removes the session's row; `Ok(false)` where it was gone already, closed by another request. */
export function deleteBrowserSession(sessionId: string): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const {count} = $(await wrapDb(() => db.browserSession.deleteMany({where: {id: sessionId}})));
		return count > 0;
	});
}

/** The sessions `controller` drives with nothing done in them since `before`, oldest first, for the sweeper. */
export function listIdleBrowserSessions(
	controller: BrowserController,
	before: Date,
	limit: number,
): Promise<Result<BrowserSessionRow[], ApiError>> {
	return wrapDb(() =>
		db.browserSession.findMany({
			where: {controller, lastUsedAt: {lt: before}},
			select: browserSessionSelect,
			orderBy: {lastUsedAt: 'asc'},
			take: limit,
		}),
	);
}
