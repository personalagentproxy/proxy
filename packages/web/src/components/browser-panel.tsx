import type {BrowserTabView, BrowserView, Connection} from '@proxy/contracts/connections';
import type {FetchError} from '@proxy/utils';
import {useEffect, useState} from 'react';
import type {Result} from 'ts-results-es';
import {PillButton} from '@proxy/ui/components/pill-button';
import {PillTab} from '@proxy/ui/components/pill-tab';
import {
	closeBrowserTab,
	finishBrowserTab,
	openBrowserTab,
	takeBrowserTab,
} from '@/client/connections-client';
import {LiveView} from '@/components/live-view';
import {SuccessLine} from '@/components/success-line';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	// The person's own browser profile, the only one they use.
	connection: Connection;
	// The tabs open in its browser, or what kept them from being asked for.
	browser: BrowserView | {error: string};
};

type Step = 'opening' | 'taking' | 'saving' | 'closing' | 'refreshing';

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

// Which task an agent's tab is in use by, by its title.
function inUseBy(tab: BrowserTabView): string {
	return tab.task === null ? 'An agent' : `The task “${tab.task}”`;
}

// What a tab of the person's is called among theirs: its name, and why it is set apart.
function yourTabName(tab: BrowserTabView): string {
	if (tab.reason !== null) {
		return `${tabName(tab)} (handed to you)`;
	}
	if (tab.agentsTab) {
		return `${tabName(tab)} (taken over)`;
	}
	if (tab.asleep) {
		return `${tabName(tab)} (asleep)`;
	}
	return tabName(tab);
}

// The browser part of a browser profile's page, for the person whose own it is. The profile has the
// tabs agents opened in it, each in a browser of its own, listed as in use, one of them watched once
// chosen, and tabs the person drives, one shown at a time: their own, to sign in to sites, ones an
// agent handed over for a step only a person can do, and ones they took from an agent while watching
// it, at once. An agent's they drive is given back with Give it back, after which they go on
// watching it, or closed with Close it. Who drives a tab changing, its live view is opened anew, as
// the one shown or the one watched, so it says so at once. A tab left unused for 5 minutes is asleep,
// its browser closed. One the person drives is opened again at its page as its live view is shown,
// so one of their own asleep is shown only once chosen; an agent's asleep can't be watched, as
// watching opens none again. Every close saves what the tab's browser changed of the sign-ins as the
// profile's. The page doesn't poll: it loads again after each step, back in view, and with Refresh.
export function BrowserPanel({connection, browser}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const [pending, setPending] = useState<Step | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	const [chosen, setChosen] = useState<string | null>(null);
	// The agent's tab the person chose to watch.
	const [watching, setWatching] = useState<string | null>(null);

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

	// Asks the api for a step, then, `then` done with what it answered, loads the page's data again,
	// the browser's among it.
	const act = async <T,>(
		which: Step,
		request: () => Promise<Result<T, FetchError>>,
		done?: Outcome,
		then?: (value: T) => void,
	): Promise<void> => {
		setPending(which);
		setError(null);
		setOutcome(null);
		const result = await request();
		setPending(null);
		if (result.isErr()) {
			setError(describeApiError(result.error));
			return;
		}
		setOutcome(done ?? null);
		then?.(result.value);
		await reload();
	};

	// Loads the browser's tabs again, to see whether an agent handed one over or is done.
	const refresh = async () => {
		setPending('refreshing');
		setError(null);
		await reload();
		setPending(null);
	};

	// Saves the browser's sign-ins and closes the tab or gives it back to the agent; or closes one
	// handed over or taken, saving them too.
	const finish = (tabId: string) =>
		act('saving', () => finishBrowserTab(org, connection.id, tabId), 'closed');
	const giveBack = (tabId: string) =>
		act(
			'saving',
			() => finishBrowserTab(org, connection.id, tabId),
			'givenBack',
			() => setWatching(tabId),
		);
	const close = (tabId: string) =>
		act('closing', () => closeBrowserTab(org, connection.id, tabId), 'closed');
	// Takes the agent's tab watched, at once, to show it as the person's.
	const take = (tabId: string) =>
		act(
			'taking',
			() => takeBrowserTab(org, connection.id, tabId),
			'taken',
			() => {
				setWatching(null);
				setChosen(tabId);
			},
		);

	if ('error' in browser) {
		return <p className="text-sm text-destructive">{browser.error}</p>;
	}

	const yours = browser.tabs.filter((tab) => tab.controller === 'person');
	const inUse = browser.tabs.filter((tab) => tab.controller === 'agent');
	// The tab shown: the one chosen, else one an agent handed over, which waits, else the newest
	// awake, so that loading the page opens no asleep one again.
	const shown =
		yours.find((tab) => tab.id === chosen) ??
		yours.find((tab) => tab.reason !== null) ??
		yours.findLast((tab) => !tab.asleep) ??
		null;
	// The agent's tab watched, while it is still an agent's.
	const watched = inUse.find((tab) => tab.id === watching) ?? null;

	const open = () =>
		act(
			'opening',
			() => openBrowserTab(org, connection.id),
			undefined,
			(opened) => setChosen(opened.id),
		);

	return (
		<div className="flex flex-col gap-3">
			{outcome && <SuccessLine>{OUTCOMES[outcome]}</SuccessLine>}
			{shown === null && (
				<p className="text-sm text-muted-foreground">
					Agents browse in this profile signed in wherever you signed in in it, each tab in a
					browser of its own. Open a tab to sign in to a site, or again where one signed you out:
					you go to each with its address bar, and what the browser keeps of each sign-in is saved,
					encrypted, as you finish. Your passwords are never saved.
				</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				{yours.length > 1 || (yours.length === 1 && shown === null) ? (
					<div role="group" aria-label="Your tabs" className="flex flex-wrap gap-2">
						{yours.map((tab) => (
							<PillTab
								key={tab.id}
								chosen={tab.id === shown?.id}
								aria-pressed={tab.id === shown?.id}
								onClick={() => setChosen(tab.id)}
							>
								{yourTabName(tab)}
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
						{!shown.agentsTab ? (
							<>
								<p className="text-sm text-muted-foreground">
									Go to a site with the address bar below and sign in, to as many as you like, then
									press Done: your sign-ins are saved as the tab closes.
								</p>
								<PillButton disabled={pending !== null} onClick={() => void finish(shown.id)}>
									{pending === 'saving' ? 'Saving…' : 'Done'}
								</PillButton>
							</>
						) : (
							<>
								{shown.reason === null ? (
									<p className="text-sm text-muted-foreground">
										{shown.task === null
											? 'You took this tab from an agent'
											: `You took this tab from the task “${shown.task}”`}
										: the agent does nothing in it until you give it back, then goes on from the
										page as you leave it. Your sign-ins are saved either way.
									</p>
								) : (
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
										</p>
									</div>
								)}
								<div className="flex gap-2">
									<PillButton
										variant="ghost"
										disabled={pending !== null}
										onClick={() => void close(shown.id)}
									>
										{pending === 'closing' ? 'Closing…' : 'Close it'}
									</PillButton>
									<PillButton disabled={pending !== null} onClick={() => void giveBack(shown.id)}>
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
							In use by agents, each tab in a browser of its own, asleep once left for 5 minutes.
							Should one need you, for signing in or a code, it hands you its tab here. Choose one
							to watch it.
						</p>
						<PillButton variant="ghost" disabled={pending !== null} onClick={() => void refresh()}>
							{pending === 'refreshing' ? 'Refreshing…' : 'Refresh'}
						</PillButton>
					</div>
					<ul className="flex flex-col gap-1 text-sm">
						{inUse.map((tab) => (
							<li key={tab.id}>
								{tab.asleep ? (
									inUseBy(tab)
								) : (
									<button
										type="button"
										className="text-left underline-offset-4 hover:underline"
										aria-pressed={tab.id === watched?.id}
										onClick={() => setWatching(tab.id)}
									>
										{inUseBy(tab)}
									</button>
								)}
								<span className="text-muted-foreground">
									{' '}
									· {tabName(tab)}
									{tab.asleep ? ' · asleep' : ''}
								</span>
							</li>
						))}
					</ul>
				</div>
			)}
			{watched !== null && (
				<div key={watched.id} className="flex flex-col gap-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p className="text-sm text-muted-foreground">
							{watched.asleep
								? `This tab is asleep at ${tabName(watched)}, left unused for 5 minutes: it opens again as the agent goes on in it, or as you take control.`
								: `${inUseBy(watched)} is browsing in this tab. You are watching. Take control to use it yourself: the agent does nothing in it until you give it back.`}
						</p>
						<div className="flex gap-2">
							<PillButton variant="ghost" onClick={() => setWatching(null)}>
								Stop watching
							</PillButton>
							<PillButton disabled={pending !== null} onClick={() => void take(watched.id)}>
								{pending === 'taking' ? 'Taking control…' : 'Take control'}
							</PillButton>
						</div>
					</div>
					{!watched.asleep && (
						<LiveView
							org={org}
							connectionId={connection.id}
							tabId={watched.id}
							title="The agent’s tab"
							onEnded={() => void reload()}
						/>
					)}
				</div>
			)}
		</div>
	);
}

const OUTCOMES = {
	taken: 'Took control of the tab: the agent does nothing in it until you give it back',
	closed: 'Closed the tab, saving your sign-ins',
	givenBack: 'Gave the tab back to the agent, saving your sign-ins',
} as const;
