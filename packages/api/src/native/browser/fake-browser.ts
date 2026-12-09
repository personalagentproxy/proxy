import {Ok} from 'ts-results-es';

import type {BrowserSessionRow, BrowserTabRow, RecordedTab} from '@proxy/db/browser-session';

/**
 * What the browser module's tests stand in for, kept in memory: the rows of @proxy/db/browser-session,
 * and the browsers Playwright reaches over CDP, each with its tabs, by the ids the browser gives
 * them and the tab that opened each, one cookie store, and each tab's origin's localStorage. Only
 * what the module asks of Playwright is there. Never a server's: there is no browser behind it.
 */

/** The rows, by id, and the database module's functions over them; `finished` says which tasks are. */
export function fakeBrowserRows(finished: (taskId: string) => boolean = () => false) {
	const sessions = new Map<string, BrowserSessionRow>();
	const tabs = new Map<string, BrowserTabRow>();
	let made = 0;
	// A call held where it begins, so a test does something else meanwhile, by the function's name:
	// what it says once one is held, and what it waits for.
	const paused = new Map<string, {reach: () => void; released: Promise<void>}>();
	const waitIfPaused = async (name: string) => {
		const pause = paused.get(name);
		if (pause === undefined) {
			return;
		}
		paused.delete(name);
		pause.reach();
		await pause.released;
	};

	const sessionOf = (connectionId: string) => [...sessions.values()].find((session) => session.connectionId === connectionId) ?? null;
	const tabsOf = (sessionId: string) => [...tabs.values()].filter((tab) => tab.sessionId === sessionId);
	const deleteSession = (sessionId: string) => {
		for (const tab of tabsOf(sessionId)) {
			tabs.delete(tab.id);
		}
		return sessions.delete(sessionId);
	};
	const update = (tabId: string, when: (tab: BrowserTabRow) => boolean, change: Partial<BrowserTabRow>) => {
		const tab = tabs.get(tabId);
		if (tab === undefined || !when(tab)) {
			return false;
		}
		tabs.set(tabId, {...tab, ...change});
		return true;
	};

	const module = {
		getBrowserSession: async (connectionId: string) => Ok(sessionOf(connectionId)),
		createBrowserSession: async (data: Omit<BrowserSessionRow, 'lastUsedAt' | 'createdAt'>) => {
			if (sessionOf(data.connectionId) !== null) {
				return Ok(null);
			}
			const row: BrowserSessionRow = {...data, lastUsedAt: new Date(), createdAt: new Date()};
			sessions.set(row.id, row);
			return Ok(row);
		},
		touchBrowserSession: async (sessionId: string) => {
			const session = sessions.get(sessionId);
			if (session !== undefined) {
				sessions.set(sessionId, {...session, lastUsedAt: new Date()});
			}
			return Ok(undefined);
		},
		deleteBrowserSession: async (sessionId: string) => Ok(deleteSession(sessionId)),
		deleteBrowserSessionWithoutTabs: async (sessionId: string) => {
			await waitIfPaused('deleteBrowserSessionWithoutTabs');
			return Ok(tabsOf(sessionId).length === 0 && deleteSession(sessionId));
		},
		listBrowserSessionsWithoutTabs: async (before: Date) => Ok([...sessions.values()].filter((session) => session.lastUsedAt < before && tabsOf(session.id).length === 0)),
		listBrowserSessionsByIds: async (ids: string[]) => Ok([...sessions.values()].filter((session) => ids.includes(session.id))),
		listBrowserTabs: async (sessionId: string) => {
			await waitIfPaused('listBrowserTabs');
			return Ok(tabsOf(sessionId));
		},
		getBrowserTab: async (sessionId: string, tabId: string) => Ok(tabsOf(sessionId).find((tab) => tab.id === tabId) ?? null),
		createBrowserTab: async (data: Pick<BrowserTabRow, 'sessionId' | 'targetId' | 'heldByTaskId' | 'openedByUserId' | 'controller'>) => {
			await waitIfPaused('createBrowserTab');
			if (!sessions.has(data.sessionId)) {
				return Ok<RecordedTab>('closed');
			}
			if (tabsOf(data.sessionId).some((tab) => tab.targetId === data.targetId)) {
				return Ok<RecordedTab>('taken');
			}
			made += 1;
			// Each a millisecond after the one before, so the newest is told apart however fast they come.
			const at = new Date(Date.now() + made);
			const row: BrowserTabRow = {...data, id: `tab-${made}`, reason: null, lastUsedAt: at, createdAt: at};
			tabs.set(row.id, row);
			return Ok<RecordedTab>(row);
		},
		handOverBrowserTab: async (tabId: string, taskId: string, reason: string) =>
			Ok(update(tabId, (tab) => tab.controller === 'agent' && tab.heldByTaskId === taskId, {controller: 'person', reason, lastUsedAt: new Date()})),
		handBackBrowserTab: async (tabId: string) => Ok(update(tabId, (tab) => tab.controller === 'person' && tab.heldByTaskId !== null, {controller: 'agent', reason: null, lastUsedAt: new Date()})),
		touchBrowserTab: async (tabId: string) => {
			const tab = tabs.get(tabId);
			if (tab !== undefined) {
				tabs.set(tabId, {...tab, lastUsedAt: new Date(Math.max(Date.now(), tab.lastUsedAt.getTime()))});
			}
			return Ok(undefined);
		},
		deleteBrowserTabs: async (tabIds: string[]) => {
			for (const id of tabIds) {
				tabs.delete(id);
			}
			return Ok(undefined);
		},
		deleteBrowserTabsAsListed: async (listed: Array<Pick<BrowserTabRow, 'id' | 'controller' | 'lastUsedAt'>>) => {
			await waitIfPaused('deleteBrowserTabsAsListed');
			return Ok(
				listed.flatMap(({id, controller, lastUsedAt}) => {
					const tab = tabs.get(id);
					if (tab === undefined || tab.controller !== controller || tab.lastUsedAt.getTime() !== lastUsedAt.getTime()) {
						return [];
					}
					tabs.delete(id);
					return [id];
				}),
			);
		},
		listIdleBrowserTabs: async (controller: BrowserTabRow['controller'], before: Date) => Ok([...tabs.values()].filter((tab) => tab.controller === controller && tab.lastUsedAt < before)),
		listBrowserTabsOfFinishedTasks: async () => Ok([...tabs.values()].filter((tab) => tab.controller === 'agent' && tab.heldByTaskId !== null && finished(tab.heldByTaskId))),
	};

	return {
		sessions,
		tabs,
		module,
		/** The only session, of the connection. */
		session: (connectionId: string) => sessionOf(connectionId),
		/** The session's tabs, the first opened first. */
		tabsOf,
		/** A tab recorded, as a test sets one up. */
		record: async (data: Pick<BrowserTabRow, 'sessionId' | 'targetId' | 'heldByTaskId' | 'openedByUserId' | 'controller'>): Promise<BrowserTabRow> => {
			const tab = (await module.createBrowserTab(data)).unwrap();
			if (typeof tab === 'string') {
				throw new Error(`The tab was not recorded: ${tab}`);
			}
			return tab;
		},
		/**
		 * Holds the next call of the function where it begins: `reached` once one is held there, and
		 * `release` lets it go on.
		 */
		pauseNext: (name: 'listBrowserTabs' | 'createBrowserTab' | 'deleteBrowserSessionWithoutTabs' | 'deleteBrowserTabsAsListed') => {
			let reach = () => {};
			let release = () => {};
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			paused.set(name, {reach, released});
			return {reached, release};
		},
		clear: () => {
			sessions.clear();
			tabs.clear();
			paused.clear();
			made = 0;
		},
	};
}

/** A tab of a fake browser: its id, where it is, the tab that opened it, and its origin's localStorage, null for one that can't be read just now. */
export type FakeTab = {targetId: string; url: string; title: string; openerId: string | null; storage: Array<{name: string; value: string}> | null};

/** A fake browser at a CDP address: its tabs, the first opened first, its cookies, and how many tabs it opened, for their ids. */
export type FakeRemote = {name: string; opened: number; tabs: FakeTab[]; cookies: Array<Record<string, unknown>>};

// A new tab of the browser, by the next id it gives.
function tabIn(remote: FakeRemote, url: string, openerId: string | null): FakeTab {
	remote.opened += 1;
	return {targetId: `${remote.name}-${remote.opened}`, url, title: '', openerId, storage: []};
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
		const remote: FakeRemote = {name: `T${made}`, opened: 0, tabs: [{targetId: `T${made}-0`, url: 'about:blank', title: '', openerId: null, storage: []}], cookies: []};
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
			// Reading the page's localStorage is a call without entries; restoring one sets them.
			evaluate: async (_run: unknown, entries?: Array<{name: string; value: string}>) => {
				if (entries === undefined) {
					if (tab.storage === null) {
						throw new Error('Execution context was destroyed');
					}
					return tab.storage;
				}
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
				const tab = tabIn(remote, 'about:blank', null);
				remote.tabs.push(tab);
				state.done.push(`open ${tab.targetId}`);
				return pageOf(tab);
			},
			newCDPSession: async (page: ReturnType<typeof pageFor>) => ({
				send: async (method: string) => {
					const tab = remote.tabs.find((each) => pages.get(each.targetId) === page);
					if (method !== 'Target.getTargetInfo' || tab === undefined) {
						throw new Error(`No ${method} here`);
					}
					return {targetInfo: {targetId: tab.targetId}};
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
			newBrowserCDPSession: async () => ({
				send: async (method: string, params?: {targetId: string}) => {
					if (method === 'Target.getTargets') {
						return {targetInfos: remote.tabs.map(({targetId, url, title, openerId}) => ({targetId, type: 'page', url, title, ...(openerId === null ? {} : {openerId})}))};
					}
					if (method === 'Target.closeTarget') {
						const closing = remote.tabs.find((tab) => tab.targetId === params?.targetId);
						remote.tabs = remote.tabs.filter((tab) => tab !== closing);
						state.done.push(`close ${params?.targetId}`);
						return {success: closing !== undefined};
					}
					throw new Error(`No ${method} here`);
				},
				detach: async () => undefined,
			}),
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
		/** A tab the page of `openerId` opened, as a link to a new tab or a sign-in's popup does. */
		popUp: (cdpUrl: string, openerId: string, url: string) => {
			const remote = remoteAt(cdpUrl);
			const tab = tabIn(remote, url, openerId);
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
