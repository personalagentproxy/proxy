import type {BrowserTabView, BrowserView, Connection} from '@proxy/contracts/connections';
import type {FetchError} from '@proxy/utils';
import {type ReactNode, useEffect, useState} from 'react';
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
	// The person, by their id, whose own tabs are theirs to see.
	userId: string;
};

type Step = 'opening' | 'saving' | 'closing' | 'refreshing';

// What the person's last step came to, said once it did.
type Outcome = 'closed' | 'givenBack';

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

// The tab shown first: one an agent handed over, which waits on the person, else their newest.
function firstShown(tabs: BrowserTabView[]): BrowserTabView | null {
	return tabs.find((tab) => tab.reason !== null) ?? tabs.at(-1) ?? null;
}

// Whether the person drives the tab: their own, or one an agent handed over, which is everyone's
// the profile is shared with.
function drives(tab: BrowserTabView, userId: string): boolean {
	return tab.controller === 'person' && (tab.openedBy === null || tab.openedBy.userId === userId);
}

// Who a tab the person doesn't drive is in use by: a task, by its title, or another member, by name.
function inUseBy(tab: BrowserTabView): string {
	if (tab.openedBy !== null) {
		return `In use by ${tab.openedBy.name ?? 'another member'}`;
	}
	return tab.task === null ? 'An agent' : `The task “${tab.task}”`;
}

// What the tabs in use are: tasks', where there are any, which hand theirs over here, to the person,
// or to everyone the profile is shared with; else other members' own.
function inUseNote(agents: boolean, shared: boolean): string {
	if (!agents) {
		return 'In use by others the profile is shared with, each in a tab of their own.';
	}
	if (shared) {
		return 'In use by agents, each task in its own tab. Should one need someone, for signing in or a code, it hands its tab here to everyone the profile is shared with.';
	}
	return 'In use by agents, each task in its own tab. Should one need you, for signing in or a code, it hands you its tab here.';
}

// The browser part of a browser profile's page, the first of its tabs, for everyone the profile is
// shared with, its owner among them. Its browser has a tab for each task browsing in it, and tabs
// people drive: their own, each member's alone, opened on a blank page to sign in to sites in it,
// going to each with its address bar, its live view taking clicks and typing as any page does; and
// one an agent handed over for a step only a person can do, signing in or a code, as its reason
// says, which any of them takes, several watching it at once where they like. One the person drives
// is shown at a time, chosen from the list above it; the tasks', and other members' own, are
// listed as in use. Every close saves what the browser holds as the profile's, since its tabs share
// the sign-ins of every site: Done with one of their own, or Close one handed over; Give it back
// saves too, and gives the tab to the agent, open on the page as the person left it. Nothing is
// asked of the browser while it is shown: the person's own clicks are all it gets. The page doesn't
// poll: it is loaded again after each step, when it comes back into view, and with Refresh, which
// is how a hand-over, or a task being done, shows.
export function BrowserPanel({connection, browser, userId}: Props) {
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

	if ('error' in browser) {
		return <p className="text-sm text-destructive">{browser.error}</p>;
	}

	const yours = browser.tabs.filter((tab) => drives(tab, userId));
	const inUse = browser.tabs.filter((tab) => !drives(tab, userId));
	const agents = inUse.filter((tab) => tab.controller === 'agent');
	const shown = yours.find((tab) => tab.id === chosen) ?? firstShown(yours);
	const said = outcome && <SuccessLine>{OUTCOMES[outcome]}</SuccessLine>;

	const open = async () => {
		const opened = await act('opening', () => openBrowserTab(org, connection.id));
		if (opened !== null) {
			setChosen(opened.id);
		}
	};
	const openButton = (
		<PillButton
			variant={shown === null ? 'default' : 'ghost'}
			disabled={pending !== null}
			onClick={() => void open()}
		>
			{pending === 'opening' ? 'Opening a tab…' : 'Open a tab'}
		</PillButton>
	);

	return (
		<div className="flex flex-col gap-3">
			{said}
			{shown === null && !connection.shared && (
				<p className="text-sm text-muted-foreground">
					Agents browse in this profile signed in as you wherever you signed in in it, each task in
					a tab of its own. Open a tab to sign in to a site, or again where one signed you out: you
					go to each with its address bar, and what the browser keeps of each sign-in is saved,
					encrypted, as you finish. Your passwords never are.
				</p>
			)}
			{shown === null && connection.shared && (
				<p className="text-sm text-muted-foreground">
					Agents browse in this profile signed in wherever anyone it is shared with signed in in it,
					each task in a tab of its own. Open a tab to sign in to a site, or again where one signed
					out: you go to each with its address bar, and what the browser keeps of each sign-in is
					saved, encrypted, as you finish, for everyone the profile is shared with. Your tabs are
					yours alone to see, and your passwords are never saved.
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
				{openButton}
			</div>
			{error && <p className="text-sm text-destructive">{error}</p>}
			{shown !== null && (
				<ShownTab
					key={shown.id}
					tab={shown}
					shared={connection.shared}
					pending={pending}
					onDone={() =>
						void act('saving', () => finishBrowserTab(org, connection.id, shown.id), 'closed')
					}
					onGiveBack={() =>
						void act('saving', () => finishBrowserTab(org, connection.id, shown.id), 'givenBack')
					}
					onClose={() =>
						void act('closing', () => closeBrowserTab(org, connection.id, shown.id), 'closed')
					}
				>
					<LiveView
						org={org}
						connectionId={connection.id}
						tabId={shown.id}
						title="The profile’s browser"
						onEnded={() => void reload()}
					/>
				</ShownTab>
			)}
			{inUse.length > 0 && (
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p className="text-sm text-muted-foreground">
							{inUseNote(agents.length > 0, connection.shared)}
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

type ShownProps = {
	tab: BrowserTabView;
	// Whether the profile is shared, so a tab handed over is others' to take too.
	shared: boolean;
	pending: Step | null;
	onDone: () => void;
	onGiveBack: () => void;
	onClose: () => void;
	// The tab's live view.
	children: ReactNode;
};

// The person's tab shown: what it is for, its steps, and its live view.
function ShownTab({tab, shared, pending, onDone, onGiveBack, onClose, children}: ShownProps) {
	const handedOver = tab.reason !== null;
	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				{handedOver ? (
					<div className="flex flex-col gap-1">
						<p className="text-sm">
							{tab.task === null
								? 'An agent handed you this tab:'
								: `The task “${tab.task}” handed you this tab:`}{' '}
							<span className="font-medium">{tab.reason}</span>
						</p>
						<p className="text-sm text-muted-foreground">
							Do it below, then give the tab back: the agent goes on from the page as you leave it.
							Your sign-ins are saved either way.
							{shared &&
								' It is handed to everyone the profile is shared with: another of them may have it open too, and give it back first.'}
						</p>
					</div>
				) : (
					<p className="text-sm text-muted-foreground">
						Go to a site with the address bar below and sign in, to as many as you like, then press
						Done: your sign-ins are saved as the tab closes.
					</p>
				)}
				{handedOver ? (
					<div className="flex gap-2">
						<PillButton variant="ghost" disabled={pending !== null} onClick={onClose}>
							{pending === 'closing' ? 'Closing…' : 'Close it'}
						</PillButton>
						<PillButton disabled={pending !== null} onClick={onGiveBack}>
							{pending === 'saving' ? 'Saving…' : 'Give it back'}
						</PillButton>
					</div>
				) : (
					<PillButton disabled={pending !== null} onClick={onDone}>
						{pending === 'saving' ? 'Saving…' : 'Done'}
					</PillButton>
				)}
			</div>
			{children}
		</div>
	);
}

const OUTCOMES: Record<Outcome, string> = {
	closed: 'Closed the tab, saving your sign-ins',
	givenBack: 'Gave the tab back to the agent, saving your sign-ins',
};
