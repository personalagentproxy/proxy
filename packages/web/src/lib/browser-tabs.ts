import type {BrowserTabView} from '@proxy/contracts/connections';

/**
 * Where a tab of a browser profile stands, for the person whose profile it is: handed to them and
 * waiting for them, which needs them; an agent's it browses in, or asleep; one they took from an
 * agent; or their own.
 */
export type TabStatusKind = 'waiting' | 'working' | 'asleep' | 'taken' | 'own';

/** A tab's status in words: a short label, and what follows it, the agent's reason or its task. */
export type TabStatus = {kind: TabStatusKind; label: string; detail: string | null};

/** What a tab is called: its page's title, else its site, else a new tab's name. */
export function tabName(tab: BrowserTabView): string {
	if (tab.title !== '') {
		return tab.title;
	}
	return tabHost(tab) ?? 'New tab';
}

/** The site a tab is at, none for a tab at no page yet. */
export function tabHost(tab: BrowserTabView): string | null {
	if (!URL.canParse(tab.url)) {
		return null;
	}
	const host = new URL(tab.url).hostname;
	return host === '' ? null : host;
}

/**
 * Where the tab stands. One handed over waits for the person even asleep, as it opens again as they
 * come to it; any other asleep says so, as showing an agent's asleep opens nothing.
 */
export function tabStatus(tab: BrowserTabView): TabStatus {
	if (tab.controller === 'agent') {
		return tab.asleep
			? {kind: 'asleep', label: 'Asleep', detail: tab.task}
			: {kind: 'working', label: 'Agent working', detail: tab.task};
	}
	if (tab.reason !== null) {
		return {kind: 'waiting', label: 'Waiting for you', detail: tab.reason};
	}
	if (tab.agentsTab) {
		return {
			kind: 'taken',
			label: tab.asleep ? 'Taken over, asleep' : 'Taken over',
			detail: tab.task,
		};
	}
	return {kind: 'own', label: tab.asleep ? 'Your tab, asleep' : 'Your tab', detail: null};
}

// The order statuses are listed in: what needs the person, what they drive, what agents browse in,
// and what is asleep.
function rank(tab: BrowserTabView): number {
	const {kind} = tabStatus(tab);
	if (kind === 'waiting') {
		return 0;
	}
	if (tab.asleep) {
		return 3;
	}
	return kind === 'working' ? 2 : 1;
}

/**
 * A profile's tabs as the person is shown them, most in need of them first (by `rank`), and the
 * newest first among those alike: the api lists them the first opened first.
 */
export function orderTabs(tabs: BrowserTabView[]): BrowserTabView[] {
	return tabs
		.map((tab, index) => ({tab, index}))
		.sort((a, b) => rank(a.tab) - rank(b.tab) || b.index - a.index)
		.map(({tab}) => tab);
}

/**
 * A ghost button's fill under the pointer on a surface tinted as needing the person: a deeper shade
 * of the tint, where the app's grey would look cut out of it.
 */
export const ON_ATTENTION = 'hover:bg-attention/15 dark:hover:bg-attention/20';
