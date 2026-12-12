import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {isRunning, type BrowserSessionRow, type DeleteIf, type EgressDevice, type HandedBack, type NewBrowserSession, type RunningBrowser, type SleepIf, type TabAt} from '@proxy/db/browser-session';

/**
 * What the browser module's tests stand in for, kept in memory: the rows of @proxy/db/browser-session,
 * and the browsers Playwright reaches over CDP, each with its tabs, by the ids the browser gives
 * them, its cookies, and each tab's origin's localStorage. Only what the module asks of Playwright is
 * there. Never a server's: there is no browser behind it.
 */

/** The rows, each profile's credential, and the database module over them. */
export function fakeBrowserRows() {
	const browsers = new Map<string, BrowserSessionRow>();
	const credentials = new Map<string, string | null>();
	// The profiles that browse from their owner's computer.
	const fromComputer = new Set<string>();
	// Every credential saved, the first first.
	const saved: string[] = [];
	// What a test does as a tab's row is next deleted or put to sleep, or the credential next swapped, as another call would meanwhile.
	const meanwhile: {deleteBrowser?: () => Promise<unknown>; sleepBrowser?: () => Promise<unknown>; swap?: () => Promise<unknown>} = {};
	const happen = async (at: keyof typeof meanwhile) => {
		const run = meanwhile[at];
		delete meanwhile[at];
		await run?.();
	};
	let made = 0;

	const update = (browserId: string, when: (browser: BrowserSessionRow) => boolean, change: Partial<BrowserSessionRow>) => {
		const browser = browsers.get(browserId);
		if (browser === undefined || !when(browser)) {
			return Ok(false);
		}
		browsers.set(browserId, {...browser, ...change});
		return Ok(true);
	};
	const deletes = (browser: BrowserSessionRow, only: DeleteIf) =>
		(only.controller === undefined || browser.controller === only.controller) &&
		(only.state === undefined || browser.state === only.state) &&
		(only.backendRef === undefined || browser.backendRef === only.backendRef);
	const unusedSince = (browser: BrowserSessionRow, since: Date) => browser.state === 'running' && browser.lastUsedAt < since;
	const sleeps = (browser: BrowserSessionRow, only: SleepIf) => browser.state === 'running' && browser.backendRef === only.backendRef && (only.since === undefined || browser.lastUsedAt < only.since);
	const ofProfile = (connectionId: string) => [...browsers.values()].filter((browser) => browser.connectionId === connectionId);

	// Each lock's holders one after the other, the next once one ends however it does.
	const locks = new Map<string, Promise<unknown>>();
	const module = {
		isRunning,
		getBrowser: async (connectionId: string, browserId: string) => Ok(ofProfile(connectionId).find((browser) => browser.id === browserId) ?? null),
		listBrowsers: async (connectionId: string) => Ok(ofProfile(connectionId)),
		listAgentsBrowsers: async (agentId: string) => Ok([...browsers.values()].filter((browser) => browser.agentId === agentId)),
		createBrowser: async (data: NewBrowserSession): Promise<Result<BrowserSessionRow, ApiError>> => {
			made += 1;
			// Each a millisecond after the one before, so the order they were made in is kept however fast they come.
			const at = new Date(Date.now() + made);
			const row: BrowserSessionRow = {
				...data,
				egressDeviceId: data.egressDeviceId ?? null,
				egressDeviceName: data.egressDeviceName ?? null,
				reason: null,
				state: 'running',
				url: '',
				title: '',
				unread: false,
				wakeThreadId: null,
				lastUsedAt: at,
				createdAt: at,
			};
			browsers.set(row.id, row);
			return Ok(row);
		},
		deleteBrowser: async (browserId: string, only: DeleteIf) => {
			await happen('deleteBrowser');
			const browser = browsers.get(browserId);
			if (browser === undefined || !deletes(browser, only)) {
				return Ok(null);
			}
			browsers.delete(browserId);
			return Ok({reason: browser.reason, wakeThreadId: browser.wakeThreadId});
		},
		deleteBrowsersAsleepSince: async (since: Date) => {
			const gone = [...browsers.values()].filter((browser) => browser.state === 'asleep' && browser.lastUsedAt < since);
			for (const browser of gone) {
				browsers.delete(browser.id);
			}
			return Ok(gone.length);
		},
		sleepBrowser: async (browserId: string, only: SleepIf, at: TabAt) => {
			await happen('sleepBrowser');
			return update(browserId, (browser) => sleeps(browser, only), {state: 'asleep', backendId: null, backendRef: null, targetId: null, egressDeviceId: null, egressDeviceName: null, ...at});
		},
		wakeBrowser: async (browserId: string, running: RunningBrowser & {synced: string} & EgressDevice) =>
			update(browserId, (browser) => browser.state === 'asleep', {
				...running,
				egressDeviceId: running.egressDeviceId ?? null,
				egressDeviceName: running.egressDeviceName ?? null,
				state: 'running',
				unread: true,
				lastUsedAt: new Date(),
			}),
		handOverBrowser: async (browserId: string, agentId: string, reason: string, wakeThreadId: string | null) =>
			update(browserId, (browser) => browser.controller === 'agent' && browser.agentId === agentId, {controller: 'person', reason, wakeThreadId, lastUsedAt: new Date()}),
		takeBrowser: async (browserId: string) =>
			update(browserId, (browser) => browser.controller === 'agent' && browser.agentId !== null, {controller: 'person', reason: null, wakeThreadId: null, lastUsedAt: new Date()}),
		waitOnBrowser: async (browserId: string, threadId: string) =>
			update(browserId, (browser) => browser.controller === 'person' && browser.agentId !== null && (browser.wakeThreadId === null || browser.wakeThreadId === threadId), {wakeThreadId: threadId}),
		handBackBrowser: async (browserId: string): Promise<Result<HandedBack | null, ApiError>> => {
			const browser = browsers.get(browserId);
			if (browser === undefined || browser.controller !== 'person' || browser.agentId === null) {
				return Ok(null);
			}
			browsers.set(browserId, {...browser, controller: 'agent', reason: null, wakeThreadId: null, unread: true, lastUsedAt: new Date()});
			return Ok({reason: browser.reason, wakeThreadId: browser.wakeThreadId});
		},
		touchBrowser: async (browserId: string, at?: TabAt) => {
			const browser = browsers.get(browserId);
			if (browser !== undefined) {
				browsers.set(browserId, {...browser, ...at, lastUsedAt: new Date(Math.max(Date.now(), browser.lastUsedAt.getTime()))});
			}
			return Ok(undefined);
		},
		setBrowserTab: async (browserId: string, targetId: string) => {
			update(browserId, () => true, {targetId});
			return Ok(undefined);
		},
		setBrowserUnread: async (browserId: string, unread: boolean) => {
			update(browserId, () => true, {unread});
			return Ok(undefined);
		},
		setBrowserSynced: async (browserId: string, synced: string) => {
			update(browserId, () => true, {synced});
			return Ok(undefined);
		},
		getProfileCredential: async (connectionId: string) => Ok(credentials.get(connectionId) ?? null),
		getBrowseFromComputer: async (connectionId: string) => Ok(fromComputer.has(connectionId)),
		setBrowseFromComputer: async (connectionId: string, on: boolean) => {
			if (on) {
				fromComputer.add(connectionId);
				return Ok(undefined);
			}
			fromComputer.delete(connectionId);
			return Ok(undefined);
		},
		swapProfileCredential: async (connectionId: string, from: string | null, to: string) => {
			await happen('swap');
			if ((credentials.get(connectionId) ?? null) !== from) {
				return Ok(false);
			}
			credentials.set(connectionId, to);
			saved.push(to);
			return Ok(true);
		},
		withBrowserLock: <T>(key: string, use: () => Promise<Result<T, ApiError>>) => {
			const before = locks.get(key) ?? Promise.resolve();
			const run = before.then(use);
			locks.set(
				key,
				run.catch(() => undefined),
			);
			return run;
		},
		listBrowsersToSleep: async (since: Date) =>
			Ok([...browsers.values()].filter((browser) => unusedSince(browser, since)).toSorted((one, other) => one.lastUsedAt.getTime() - other.lastUsedAt.getTime())),
	};

	return {
		browsers,
		credentials,
		fromComputer,
		saved,
		meanwhile,
		module,
		/** The profile's browsers, the first made first. */
		ofProfile,
		clear: () => {
			browsers.clear();
			credentials.clear();
			fromComputer.clear();
			saved.length = 0;
			delete meanwhile.deleteBrowser;
			delete meanwhile.sleepBrowser;
			delete meanwhile.swap;
			locks.clear();
			made = 0;
		},
	};
}

/** A tab of a fake browser: its id, where it is, and its origin's localStorage, null for one that can't be read just now. */
export type FakeTab = {targetId: string; url: string; title: string; storage: Array<{name: string; value: string}> | null};

/** A fake browser at a CDP address: its tabs, the first opened first, its cookies, and how many tabs it opened, for their ids. */
export type FakeRemote = {name: string; opened: number; tabs: FakeTab[]; cookies: Array<Record<string, unknown>>};

// A new tab of the browser, by the next id it gives.
function tabIn(remote: FakeRemote, url: string): FakeTab {
	remote.opened += 1;
	return {targetId: `${remote.name}-${remote.opened}`, url, title: '', storage: []};
}

/**
 * The browsers Playwright reaches, by CDP address, each made as it is first connected to with one
 * blank tab, as a new browser has; `chromium` stands in for Playwright's. `done` notes what was
 * done in them that a test reads: cookies and localStorage restored, tabs opened and closed.
 */
export function fakeRemoteBrowsers() {
	const remotes = new Map<string, FakeRemote>();
	const state = {reachable: true, connectedTo: [] as string[], done: [] as string[], disconnected: 0};
	let made = 0;

	const remoteAt = (cdpUrl: string): FakeRemote => {
		const known = remotes.get(cdpUrl);
		if (known !== undefined) {
			return known;
		}
		made += 1;
		const remote: FakeRemote = {name: `T${made}`, opened: 0, tabs: [{targetId: `T${made}-0`, url: 'about:blank', title: '', storage: []}], cookies: []};
		remotes.set(cdpUrl, remote);
		return remote;
	};

	const connect = (cdpUrl: string) => {
		const remote = remoteAt(cdpUrl);
		const pages = new Map<string, ReturnType<typeof pageFor>>();

		const pageFor = (tab: FakeTab) => ({
			url: () => tab.url,
			title: async () => tab.title,
			context: () => context,
			route: async (pattern: string) => void state.done.push(`${tab.targetId} route ${pattern}`),
			goto: async (url: string) => {
				tab.url = url;
				state.done.push(`${tab.targetId} goto ${url}`);
			},
			// Restoring the origin's localStorage, in a page of it.
			evaluate: async (_run: unknown, entries: Array<{name: string; value: string}>) => {
				state.done.push(`${tab.targetId} set ${entries.map((entry) => `${entry.name}=${entry.value}`).join(',')}`);
			},
			close: async () => {
				remote.tabs = remote.tabs.filter((each) => each !== tab);
				state.done.push(`${tab.targetId} close`);
			},
		});

		const pageOf = (tab: FakeTab) => {
			const known = pages.get(tab.targetId);
			if (known !== undefined) {
				return known;
			}
			const page = pageFor(tab);
			pages.set(tab.targetId, page);
			return page;
		};

		const context = {
			pages: () => remote.tabs.map(pageOf),
			newPage: async () => {
				const tab = tabIn(remote, 'about:blank');
				remote.tabs.push(tab);
				state.done.push(`open ${tab.targetId}`);
				return pageOf(tab);
			},
			newCDPSession: async (page: ReturnType<typeof pageFor>) => ({
				send: async (method: string) => {
					const tab = remote.tabs.find((each) => pages.get(each.targetId) === page);
					if (tab === undefined) {
						throw new Error(`No ${method} here`);
					}
					if (method === 'Target.getTargetInfo') {
						return {targetInfo: {targetId: tab.targetId}};
					}
					// The tab's origin's localStorage, as the browser holds it.
					if (method === 'DOMStorage.getDOMStorageItems' && tab.storage !== null) {
						return {entries: tab.storage.map(({name, value}) => [name, value])};
					}
					throw new Error(`No ${method} here`);
				},
				detach: async () => undefined,
			}),
			addCookies: async (cookies: Array<{name: string}>) => {
				remote.cookies = cookies;
				state.done.push(`cookies ${cookies.map((cookie) => cookie.name).join(',')}`);
			},
			cookies: async () => remote.cookies,
		};

		const browser = {
			contexts: () => [context],
			close: async () => void (state.disconnected += 1),
		};
		return browser;
	};

	return {
		state,
		remotes,
		/** The browser at the address, made as a new one where it is first asked for. */
		remoteAt,
		/** Playwright's chromium, connecting to these. */
		chromium: {
			connectOverCDP: async (cdpUrl: string) => {
				if (!state.reachable) {
					throw new Error('connect ECONNREFUSED');
				}
				state.connectedTo.push(cdpUrl);
				return connect(cdpUrl);
			},
		},
		/** A tab a page of the browser opened, as a link to a new tab or a sign-in's popup does. */
		popUp: (cdpUrl: string, url: string) => {
			const remote = remoteAt(cdpUrl);
			const tab = tabIn(remote, url);
			remote.tabs.push(tab);
			return tab;
		},
		clear: () => {
			remotes.clear();
			state.reachable = true;
			state.connectedTo = [];
			state.done = [];
			state.disconnected = 0;
			made = 0;
		},
	};
}
