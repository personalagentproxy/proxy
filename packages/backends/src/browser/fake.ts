import {Err, Ok} from 'ts-results-es';

import {ApiErr} from '@proxy/utils';

import type {CreateBrowserBody} from '@proxy/contracts/browser';

import type {BrowserBackend, BrowserRef} from './backend';

/**
 * The backend the tests of what uses browsers run on: browsers kept in memory, each a ref and the
 * addresses it would be reached at, with no browser behind them, so what drives a page is stood in
 * for where it is tested. Never a server's: there is no browser to sign in to.
 */
export type FakeBrowserBackend = BrowserBackend & {
	/** The refs of the browsers running, the first made first. */
	running: () => BrowserRef[];
	/** What each browser was made with, the first made first. */
	created: CreateBrowserBody[];
};

export function fakeBrowserBackend(): FakeBrowserBackend {
	const browsers = new Set<BrowserRef>();
	const created: CreateBrowserBody[] = [];
	let made = 0;

	return {
		id: 'fake',
		create: async (browser) => {
			created.push(browser);
			made += 1;
			const ref = `browser-${made}`;
			browsers.add(ref);
			return Ok(ref);
		},
		reach: async (ref) => {
			if (!browsers.has(ref)) {
				return Err(ApiErr.notFound('browser', ref));
			}
			return Ok({cdpUrl: `wss://browsers.test/${ref}`});
		},
		destroy: async (ref) => {
			if (!browsers.delete(ref)) {
				return Err(ApiErr.notFound('browser', ref));
			}
			return Ok(undefined);
		},
		running: () => [...browsers],
		created,
	};
}
