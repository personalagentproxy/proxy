import type {Result} from 'ts-results-es';

import {type ApiError, Do, type Experiment} from '@proxy/utils';
import type {Viewer} from '@proxy/db/viewer';
import {BROWSER_DEFAULT_ACTIONS, BROWSER_INTEGRATION_ID, findIntegration} from '@proxy/integrations';

import {offeredHere} from '../../connections/offered';

/**
 * Browser profiles: one of each member's own, as their vault is, but made the first time it could
 * be used rather than with their membership, as their Sandboxes are, since profiles are offered
 * only where the organization has the experiment and the server a browser backend, and a
 * connection made is kept. More are made beside it, each named, and shared as any connection
 * (routes.ts). A shared agent, which is no member's, has no profile of its own.
 */

/** Whether browser profiles are offered to the holder: the integration's experiment on, and a browser backend here. */
export async function browserOffered(holder: {experiments: Experiment[]}): Promise<boolean> {
	const browser = findIntegration(BROWSER_INTEGRATION_ID);
	if (browser === undefined) {
		return false;
	}
	return (await offeredHere(holder))(browser);
}

/**
 * Makes the member's own browser profile where they have none; nothing for a shared agent, or
 * where profiles aren't offered.
 */
export function ensureBrowserProfile(viewer: Viewer & {experiments: Experiment[]}): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {orgId, userId} = viewer;
		if (userId === null || !(await browserOffered(viewer))) {
			return;
		}
		// Read here rather than as the module loads, as the Sandboxes' is: tests mock each database
		// module they reach, and reach this one only where profiles are offered.
		const {createMissingOwnConnection} = await import('@proxy/db/own-connection');
		$(await createMissingOwnConnection({orgId, userId, integrationId: BROWSER_INTEGRATION_ID, defaults: BROWSER_DEFAULT_ACTIONS}));
	});
}

/**
 * What a profile is called where the person is told to find it: the name it was given, or the
 * member's own "My browser", as the web app calls it.
 */
export function profileTitle(connection: {name: string | null}): string {
	return connection.name ?? 'My browser';
}
