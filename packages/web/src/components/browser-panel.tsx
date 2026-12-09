import type {BrowserTabView, BrowserView, Connection} from '@proxy/contracts/connections';
import type {FetchError} from '@proxy/utils';
import {useEffect, useState} from 'react';
import type {Result} from 'ts-results-es';
import {PillButton} from '@proxy/ui/components/pill-button';
import {PillTab} from '@proxy/ui/components/pill-tab';
import {closeBrowserTab, finishBrowserTab, openBrowserTab} from '@/client/connections-client';
import {LiveView} from '@/components/live-view';
import {SuccessLine} from '@/components/success-line';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	// A browser profile the person uses, their own or one shared with them.
	connection: Connection;
	// The tabs open in its browser, or what kept them from being asked for.
	browser: BrowserView | {error: string};
};

type Step = 'opening' | 'saving' | 'closing' | 'refreshing';

// What the person's last step came to, said once it did.
type Outcome = keyof typeof OUTCOMES;

// What a tab is called in the list: its page's title, else its site, else a new tab's name.
function tabName(tab: BrowserTabView): string {
	if (tab.title !== '') {
		return tab.title;
	}
	if (URL.canParse(tab.url) && new URL(tab.url).hostname !== '') {
		return new URL(tab.url).hostname;
	}
	return 'New tab';
}

// Who a tab the person doesn't drive is in use by: a task, by its title, or another member, by name.
function inUseBy(tab: BrowserTabView): string {
	if (tab.openedBy !== null) {
		return `In use by ${tab.openedBy.name ?? 'another member'}`;
	}
	return tab.task === null ? 'An agent' : `The task “${tab.task}”`;
}

// The browser part of a browser profile's page, for everyone it is shared with. Its browser has a
// tab for each task browsing in it, listed as in use with other members' own, and tabs the person
// drives, one shown at a time: their own, to sign in to sites, and ones an agent handed over for a
// step only a person can do. Every close saves the browser's sign-ins as the profile's. The page
// doesn't poll: it loads again after each step, back in view, and with Refresh.
export function BrowserPanel({connection, browser}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const [pending, setPending] = useState<Step | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	const [chosen, setChosen] = useState<string | null>(null);

	// Loaded again when the page comes back into view, where a hand-over may have come meanwhile.
	useEffect(() => {
		const onVisible = () => {
			if (document.visibilityState === 'visible') {
				void reload();
			}
		};
		document.addEventListener('visibilitychange', onVisible);
		return () => document.removeEventListener('visibilitychange', onVisible);
	}, [reload]);

	// Asks the api for a step, then loads the page's data again, the browser's among it.
	const act = async <T,>(
		which: Step,
		request: () => Promise<Result<T, FetchError>>,
		done?: Outcome,
	): Promise<T | null> => {
		setPending(which);
		setError(null);
		setOutcome(null);
		const result = await request();
		setPending(null);
		if (result.isErr()) {
			setError(describeApiError(result.error));
			return null;
		}
		setOutcome(done ?? null);
		await reload();
		return result.value;
	};

	// Loads the browser's tabs again, to see whether an agent handed one over or is done.
	const refresh = async () => {
		setPending('refreshing');
		setError(null);
		await reload();
		setPending(null);
	};

	// Saves the browser's sign-ins and closes the tab or gives it back to the agent; or closes one
	// handed over, saving them too.
	const finish = (tabId: string, done: Outcome) =>
		act('saving', () => finishBrowserTab(org, connection.id, tabId), done);
	const close = (tabId: string) =>
		act('closing', () => closeBrowserTab(org, connection.id, tabId), 'closed');

	if ('error' in browser) {
		return <p className="text-sm text-destructive">{browser.error}</p>;
	}

	const shared = connection.shared;
	const yours = browser.tabs.filter((tab) => tab.drivable);
	const inUse = browser.tabs.filter((tab) => !tab.drivable);
	const agents = inUse.some((tab) => tab.controller === 'agent');
	// The tab shown: the one chosen, else one an agent handed over, which waits, else the newest.
	const shown =
		yours.find((tab) => tab.id === chosen) ??
		yours.find((tab) => tab.reason !== null) ??
		yours.at(-1) ??
		null;

	const open = async () => {
		const opened = await act('opening', () => openBrowserTab(org, connection.id));
		if (opened !== null) {
			setChosen(opened.id);
		}
	};

	return (
		<div className="flex flex-col gap-3">
			{outcome && <SuccessLine>{OUTCOMES[outcome]}</SuccessLine>}
			{shown === null && (
				<p className="text-sm text-muted-foreground">
					Agents browse in this profile signed in wherever{' '}
					{shared ? 'anyone it is shared with' : 'you'} signed in in it, each task in a tab of its
					own. Open a tab to sign in to a site, or again where one signed you out: you go to each
					with its address bar, and what the browser keeps of each sign-in is saved, encrypted, as
					you finish
					{shared && ', for everyone the profile is shared with. Your tabs are yours alone to see'}.
					Your passwords are never saved.
				</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				{yours.length > 1 ? (
					<div role="group" aria-label="Your tabs" className="flex flex-wrap gap-2">
						{yours.map((tab) => (
							<PillTab
								key={tab.id}
								chosen={tab.id === shown?.id}
								aria-pressed={tab.id === shown?.id}
								onClick={() => setChosen(tab.id)}
							>
								{tab.reason === null ? tabName(tab) : `${tabName(tab)} (handed to you)`}
							</PillTab>
						))}
					</div>
				) : (
					<span />
				)}
				<PillButton
					variant={shown === null ? 'default' : 'ghost'}
					disabled={pending !== null}
					onClick={() => void open()}
				>
					{pending === 'opening' ? 'Opening a tab…' : 'Open a tab'}
				</PillButton>
			</div>
			{error && <p className="text-sm text-destructive">{error}</p>}
			{shown !== null && (
				<div key={shown.id} className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						{shown.reason === null ? (
							<>
								<p className="text-sm text-muted-foreground">
									Go to a site with the address bar below and sign in, to as many as you like, then
									press Done: your sign-ins are saved as the tab closes.
								</p>
								<PillButton
									disabled={pending !== null}
									onClick={() => void finish(shown.id, 'closed')}
								>
									{pending === 'saving' ? 'Saving…' : 'Done'}
								</PillButton>
							</>
						) : (
							<>
								<div className="flex flex-col gap-1">
									<p className="text-sm">
										{shown.task === null
											? 'An agent handed you this tab:'
											: `The task “${shown.task}” handed you this tab:`}{' '}
										<span className="font-medium">{shown.reason}</span>
									</p>
									<p className="text-sm text-muted-foreground">
										Do it below, then give the tab back: the agent goes on from the page as you
										leave it. Your sign-ins are saved either way.
										{shared &&
											' It is handed to everyone the profile is shared with: another of them may have it open too, and give it back first.'}
									</p>
								</div>
								<div className="flex gap-2">
									<PillButton
										variant="ghost"
										disabled={pending !== null}
										onClick={() => void close(shown.id)}
									>
										{pending === 'closing' ? 'Closing…' : 'Close it'}
									</PillButton>
									<PillButton
										disabled={pending !== null}
										onClick={() => void finish(shown.id, 'givenBack')}
									>
										{pending === 'saving' ? 'Saving…' : 'Give it back'}
									</PillButton>
								</div>
							</>
						)}
					</div>
					<LiveView
						org={org}
						connectionId={connection.id}
						tabId={shown.id}
						title="The profile’s browser"
						onEnded={() => void reload()}
					/>
				</div>
			)}
			{inUse.length > 0 && (
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p className="text-sm text-muted-foreground">
							{agents
								? `In use by agents, each task in its own tab. Should one need ${shared ? 'someone' : 'you'}, for signing in or a code, it hands ${shared ? 'its tab here to everyone the profile is shared with' : 'you its tab here'}.`
								: 'In use by others the profile is shared with, each in a tab of their own.'}
						</p>
						<PillButton variant="ghost" disabled={pending !== null} onClick={() => void refresh()}>
							{pending === 'refreshing' ? 'Refreshing…' : 'Refresh'}
						</PillButton>
					</div>
					<ul className="flex flex-col gap-1 text-sm">
						{inUse.map((tab) => (
							<li key={tab.id}>
								{inUseBy(tab)}
								{tab.openedBy === null && (
									<span className="text-muted-foreground"> · {tabName(tab)}</span>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

const OUTCOMES = {
	closed: 'Closed the tab, saving your sign-ins',
	givenBack: 'Gave the tab back to the agent, saving your sign-ins',
} as const;
