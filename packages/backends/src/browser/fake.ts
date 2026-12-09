import {Err, Ok} from 'ts-results-es';

import {EGRESS_OFFLINE_MESSAGE, type EgressDevice} from '@proxy/contracts/egress';
import {ApiErr} from '@proxy/utils';

import type {BrowserBackend, BrowserRef} from './backend';

/**
 * The backend the tests of what uses browsers run on: browsers kept in memory, each a ref and the
 * addresses it would be reached at, with no browser behind them, so what drives a page is stood in
 * for where it is tested. Never a server's: there is no browser to sign in to.
 */
export type FakeBrowserBackend = BrowserBackend & {
	/** The refs of the browsers running, the first made first. */
	running: () => BrowserRef[];
	/** Attaches a computer of a person's, claimed now: browsers asked to go out through theirs go out through it. */
	attach: (userId: string, device: {id: string; name: string}) => void;
	/** Lets a computer go, as its link dropping does. */
	detach: (userId: string, deviceId: string) => void;
};

export function fakeBrowserBackend(): FakeBrowserBackend {
	const browsers = new Set<BrowserRef>();
	let made = 0;
	// Each person's computers attached, the most recently claimed first.
	const attached = new Map<string, EgressDevice[]>();
	const devicesOf = (userId: string): EgressDevice[] => attached.get(userId) ?? [];

	return {
		id: 'fake',
		create: async (browser) => {
			const device = browser.egress === undefined ? undefined : devicesOf(browser.egress.userId)[0];
			if (browser.egress !== undefined && device === undefined) {
				return Err(ApiErr.unavailable(EGRESS_OFFLINE_MESSAGE));
			}
			made += 1;
			const ref = `browser-${made}`;
			browsers.add(ref);
			return Ok(device === undefined ? {ref} : {ref, egressDevice: {id: device.id, name: device.name}});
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
		egress: {
			link: async ({userId, deviceId}) => Ok({offered: true, url: 'wss://relay.test/link', token: `token-${userId}-${deviceId}`}),
			devices: async (userId) => Ok({offered: true, devices: devicesOf(userId)}),
		},
		running: () => [...browsers],
		attach: (userId, device) => {
			const others = devicesOf(userId).filter((one) => one.id !== device.id);
			attached.set(userId, [{...device, claimedAt: new Date().toISOString()}, ...others]);
		},
		detach: (userId, deviceId) => {
			attached.set(
				userId,
				devicesOf(userId).filter((one) => one.id !== deviceId),
			);
		},
	};
}
