import type {ChatTab} from '@proxy/contracts/harness';
import type {FetchError} from '@proxy/utils';
import {useState} from 'react';
import type {Result} from 'ts-results-es';
import {
	closeBrowserTab,
	finishBrowserTab,
	skipBrowserTab,
	takeBrowserTab,
} from '@/client/connections-client';
import type {TabStep} from '@/components/browser-tab-dialog';
import {describeApiError} from '@/lib/loader-utils';

/** A step of the person's on one of a chat's tabs, under way. */
export type PendingTabStep = {tabId: string; step: TabStep};

/** The tab open in the popup over the chat, by its id and the profile it is of, still kept as it closes. */
export type ShownTab = {tabId: string; connectionId: string};

/**
 * The person's steps on the tabs a chat browses in, from its cards and the popup over it: which tab
 * the popup is open on, the one step under way, which holds the others back, and what kept the last
 * from being done, on its tab. Each step asks the api (`connections/:connectionId/browser/tabs/…`),
 * closes the popup where the tab is gone from the person with it, then reads the chat again,
 * `refresh`, so its card shows the tab as it is now.
 */
export function useTabSteps(org: string, refresh: () => Promise<void>) {
	const [shown, setShown] = useState<ShownTab | null>(null);
	const [open, setOpen] = useState(false);
	const [pending, setPending] = useState<PendingTabStep | null>(null);
	const [error, setError] = useState<{tabId: string; message: string} | null>(null);

	const show = (tab: ChatTab) => {
		setError(null);
		setShown({tabId: tab.id, connectionId: tab.connectionId});
		setOpen(true);
	};
	const hide = () => {
		setError(null);
		setOpen(false);
	};

	const act = async (
		tab: ChatTab,
		step: TabStep,
		request: (
			org: string,
			connectionId: string,
			tabId: string,
		) => Promise<Result<void, FetchError>>,
		closes: boolean,
	): Promise<void> => {
		setPending({tabId: tab.id, step});
		setError(null);
		const result = await request(org, tab.connectionId, tab.id);
		if (result.isErr()) {
			setPending(null);
			setError({tabId: tab.id, message: describeApiError(result.error)});
			return;
		}
		if (closes) {
			setOpen(false);
		}
		await refresh();
		setPending(null);
	};

	return {
		shown,
		open,
		pending,
		error,
		show,
		hide,
		// Takes an agent's tab at once, its view opened anew as the person's.
		take: (tab: ChatTab) => act(tab, 'taking', takeBrowserTab, false),
		// Gives an agent's tab back: one taken goes on being watched; one handed over, its step done,
		// closes the popup, the agent going on.
		giveBack: (tab: ChatTab) => act(tab, 'saving', finishBrowserTab, tab.reason !== null),
		// Gives a tab handed over back without doing what the agent asked, which it is told.
		skip: (tab: ChatTab) => act(tab, 'skipping', skipBrowserTab, true),
		// Saves the sign-ins and closes the person's own tab.
		finish: (tab: ChatTab) => act(tab, 'saving', finishBrowserTab, true),
		close: (tab: ChatTab) => act(tab, 'closing', closeBrowserTab, true),
	};
}
