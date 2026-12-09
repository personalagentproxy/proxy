import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import type {BrowserSessionRow, BrowserTabRow, LeftSince, NewBrowserTab, ProfileRows} from '@proxy/db/browser-session';

/**
 * What the browser module's tests stand in for, kept in memory: the rows of @proxy/db/browser-session,
 * and the browsers Playwright reaches over CDP, each with its tabs, by the ids the browser gives
 * them and the tab that opened each, one cookie store, and each tab's origin's localStorage. Only
 * what the module asks of Playwright is there. Never a server's: there is no browser behind it.
 */

/** The rows, each profile's credential, and the database module over them; `finished` says which tasks are. */
export function fakeBrowserRows(finished: (taskId: string) => boolean = () => false) {
	const sessions = new Map<string, BrowserSessionRow>();
	const tabs = new Map<string, BrowserTabRow>();
	const credentials = new Map<string, string | null>();
	// Every credential saved, the first first.
	const saved: string[] = [];
	// What a test does as the rows are next read or deleted, as another call would meanwhile.
	const meanwhile: {tabs?: () => Promise<unknown>; deleteTabs?: () => Promise<unknown>} = {};
	const happen = async (at: keyof typeof meanwhile) => {
		const run = meanwhile[at];
		delete meanwhile[at];
		await run?.();
	};
	let made = 0;

	const sessionOf = (connectionId: string) => [...sessions.values()].find((session) => session.connectionId === connectionId) ?? null;
	const tabsOf = (sessionId: string) => [...tabs.values()].filter((tab) => tab.sessionId === sessionId);
	const update = (tabId: string, when: (tab: BrowserTabRow) => boolean, change: Partial<BrowserTabRow>) => {
		const tab = tabs.get(tabId);
		if (tab === undefined || !when(tab)) {
			return Ok(false);
		}
		tabs.set(tabId, {...tab, ...change});
		return Ok(true);
	};
	const isLeft = (tab: BrowserTabRow, since: LeftSince) =>
		tab.controller === 'agent' ? tab.lastUsedAt < since.agentsTab || (tab.heldByTaskId !== null && finished(tab.heldByTaskId)) : tab.lastUsedAt < since.personsTab;

	const rowsOf = (connectionId: string): ProfileRows => ({
		session: async () => Ok(sessionOf(connectionId)),
		startSession: async (data) => {
			const row = {...data, connectionId, createdAt: new Date()};
			sessions.set(row.id, row);
			return Ok(row);
		},
		endSession: async (sessionId) => {
			tabsOf(sessionId).forEach((tab) => tabs.delete(tab.id));
			sessions.delete(sessionId);
			return Ok(undefined);
		},
		tabs: async (sessionId) => {
			await happen('tabs');
			return Ok(tabsOf(sessionId));
		},
		tab: async (tabId) => Ok([...tabs.values()].find((tab) => tab.id === tabId && sessions.get(tab.sessionId)?.connectionId === connectionId) ?? null),
		recordTabs: async (sessionId, recording) => {
			if (!sessions.has(sessionId)) {
				return Ok([]);
			}
			for (const each of recording.filter((tab) => !tabsOf(sessionId).some((known) => known.targetId === tab.targetId))) {
				made += 1;
				// Each a millisecond after the one before, so the newest is told apart however fast they come.
				const at = new Date(Date.now() + made);
				tabs.set(`tab-${made}`, {...each, id: `tab-${made}`, sessionId, reason: null, lastUsedAt: at, createdAt: at});
			}
			return Ok(tabsOf(sessionId).filter((tab) => recording.some((each) => each.targetId === tab.targetId)));
		},
		deleteTabs: async (tabIds, since) => {
			await happen('deleteTabs');
			const deleting = tabIds.filter((id) => {
				const tab = tabs.get(id);
				return tab !== undefined && (since === undefined || isLeft(tab, since));
			});
			deleting.forEach((id) => tabs.delete(id));
			return Ok(deleting);
		},
		handOver: async (tabId, taskId, reason) => update(tabId, (tab) => tab.controller === 'agent' && tab.heldByTaskId === taskId, {controller: 'person', reason, lastUsedAt: new Date()}),
		handBack: async (tabId) => update(tabId, (tab) => tab.controller === 'person' && tab.heldByTaskId !== null, {controller: 'agent', reason: null, lastUsedAt: new Date()}),
		credential: async () => Ok(credentials.get(connectionId) ?? null),
		saveCredential: async (credential) => {
			credentials.set(connectionId, credential);
			saved.push(credential);
			return Ok(undefined);
		},
	});

	// Each profile's changes one after the other, as its lease makes them, the next once one ends
	// however it does, or lets go of it sooner.
	const locks = new Map<string, Promise<void>>();
	const module = {
		profileRows: rowsOf,
		withProfileLock: <T>(connectionId: string, use: (rows: ProfileRows, release: () => Promise<void>) => Promise<Result<T, ApiError>>) => {
			let release = () => {};
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const before = locks.get(connectionId) ?? Promise.resolve();
			locks.set(
				connectionId,
				before.then(() => released),
			);
			return before.then(() => use(rowsOf(connectionId), async () => release())).finally(release);
		},
		touchBrowserTab: async (tabId: string) => {
			const tab = tabs.get(tabId);
			if (tab !== undefined) {
				tabs.set(tabId, {...tab, lastUsedAt: new Date(Math.max(Date.now(), tab.lastUsedAt.getTime()))});
			}
			return Ok(undefined);
		},
		listProfilesToSweep: async (since: LeftSince) =>
			Ok(
				[...sessions.values()]
					.filter((session) => (tabsOf(session.id).length === 0 && session.createdAt < since.emptyBrowser) || tabsOf(session.id).some((tab) => isLeft(tab, since)))
					.toSorted((one, other) => one.createdAt.getTime() - other.createdAt.getTime())
					.map((session) => session.connectionId),
			),
	};

	return {
		sessions,
		tabs,
		credentials,
		saved,
		meanwhile,
		module,
		/** The connection's session. */
		session: sessionOf,
		/** The session's tabs, the first opened first. */
		tabsOf,
		/** A tab recorded, as a test sets one up. */
		record: async (data: NewBrowserTab & {sessionId: string}): Promise<BrowserTabRow> => {
			const session = sessions.get(data.sessionId)!;
			const [tab] = (await rowsOf(session.connectionId).recordTabs(data.sessionId, [data])).unwrap();
			return tab!;
		},
		clear: () => {
			sessions.clear();
			tabs.clear();
			credentials.clear();
			saved.length = 0;
			delete meanwhile.tabs;
			delete meanwhile.deleteTabs;
			locks.clear();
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
