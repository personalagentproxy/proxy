import type {BrowserTabView, BrowserView, Connection} from '@proxy/contracts/connections';
import {LIVE_TAB_PARAM} from '@proxy/contracts/live-view';
import type {FetchError} from '@proxy/utils';
import {useCallback, useState} from 'react';
import {useSearchParams} from 'react-router';
import type {Result} from 'ts-results-es';
import {PillButton} from '@proxy/ui/components/pill-button';
import {cn} from '@proxy/ui/lib/utils';
import {
	closeBrowserTab,
	finishBrowserTab,
	getBrowser,
	openBrowserTab,
	skipBrowserTab,
	takeBrowserTab,
} from '@/client/connections-client';
import {BrowserEgress} from '@/components/browser-egress';
import {BrowserTabDialog, type TabStep} from '@/components/browser-tab-dialog';
import {Row, RowList} from '@/components/row-list';
import {SuccessLine} from '@/components/success-line';
import {useOrgSlug} from '@/hooks/use-org';
import {usePoll} from '@/hooks/use-poll';
import {useReload} from '@/hooks/use-reload';
import {orderTabs, tabHost, tabName, tabStatus, type TabStatusKind} from '@/lib/browser-tabs';
import {describeApiError} from '@/lib/loader-utils';

type Props = {
	// The person's own browser profile, the only one they use.
	connection: Connection;
	// The tabs open in its browser, or what kept them from being asked for.
	browser: BrowserView | {error: string};
};

type Step = TabStep | 'opening' | 'refreshing';

// What the person's last step came to, said once it did.
type Outcome = keyof typeof OUTCOMES;

// How often the tabs are asked for again: often while an agent browses in one, as it may hand it
// over or open another any moment; seldom otherwise, to see one an agent opens meanwhile.
const BUSY_POLL_MS = 10_000;
const IDLE_POLL_MS = 60_000;

// The browser part of a browser profile's page, for the person whose own it is: every tab of the
// profile in one list, what needs them first, each opening large over the page (BrowserTabDialog),
// where they watch an agent browse, take its tab, do what it handed them, or use their own to sign
// in to sites. Which tab is open is in the page's address (`?tab=browser&live=<tab id>`), so an
// agent links the person straight to it. The list is asked for again every so often, and as the
// page comes back into view, alone, without the rest of the page; and the page loads again after
// each step and with Refresh.
export function BrowserPanel({connection, browser}: Props) {
	const org = useOrgSlug();
	const reload = useReload();
	const [searchParams, setSearchParams] = useSearchParams();
	const [pending, setPending] = useState<Step | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	// The tabs as last asked for alone, over those the page loaded with, until it loads again.
	const [polled, setPolled] = useState<{from: BrowserView; view: BrowserView} | null>(null);

	const loaded = 'error' in browser ? null : browser;
	const view = polled !== null && polled.from === loaded ? polled.view : loaded;
	const agentBrowsing =
		view?.tabs.some((tab) => tab.controller === 'agent' && !tab.asleep) ?? false;
	const ask = useCallback(
		async (signal: AbortSignal) => {
			if (loaded === null) {
				return;
			}
			const answer = await getBrowser(org, connection.id);
			if (signal.aborted || answer.isErr()) {
				return;
			}
			setPolled({from: loaded, view: answer.value});
		},
		[org, connection.id, loaded],
	);
	usePoll(ask, {
		enabled: loaded !== null,
		intervalMs: agentBrowsing ? BUSY_POLL_MS : IDLE_POLL_MS,
		visibleGapMs: 2_000,
		immediate: false,
	});

	// The tab open over the page, by the address.
	const shownId = searchParams.get(LIVE_TAB_PARAM);
	const show = (tabId: string | null) =>
		setSearchParams(
			(current) => {
				const next = new URLSearchParams(current);
				if (tabId === null) {
					next.delete(LIVE_TAB_PARAM);
					return next;
				}
				next.set('tab', 'browser');
				next.set(LIVE_TAB_PARAM, tabId);
				return next;
			},
			{replace: true, preventScrollReset: true},
		);

	// Asks the api for a step; closes the popup where the tab is gone with it, then loads the page's
	// data again, the browser's among it, and `then` with what the api answered.
	const act = async <T,>(
		which: Step,
		request: () => Promise<Result<T, FetchError>>,
		{done, closes = false, then}: {done?: Outcome; closes?: boolean; then?: (value: T) => void},
	): Promise<void> => {
		setPending(which);
		setError(null);
		setOutcome(null);
		const result = await request();
		if (result.isErr()) {
			setPending(null);
			setError(describeApiError(result.error));
			return;
		}
		setOutcome(done ?? null);
		if (closes) {
			show(null);
		}
		await reload();
		setPending(null);
		then?.(result.value);
	};

	// Loads the browser's tabs again, to see whether an agent handed one over or is done.
	const refresh = async () => {
		setPending('refreshing');
		setError(null);
		await reload();
		setPending(null);
	};

	if (view === null) {
		return <p className="text-sm text-destructive">{'error' in browser ? browser.error : ''}</p>;
	}

	const tabs = orderTabs(view.tabs);
	const shown = shownId === null ? null : (view.tabs.find((tab) => tab.id === shownId) ?? null);

	// A new tab of the person's own, open over the page once it is listed.
	const open = () =>
		act('opening', () => openBrowserTab(org, connection.id), {then: (opened) => show(opened.id)});
	// Takes the agent's tab at once, its view opened anew as the person's.
	const take = (tabId: string) =>
		act('taking', () => takeBrowserTab(org, connection.id, tabId), {done: 'taken'});
	// Gives an agent's tab back: one taken goes on being watched; one handed over, its step done,
	// closes the popup, the agent going on.
	const giveBack = (tab: BrowserTabView) =>
		act('saving', () => finishBrowserTab(org, connection.id, tab.id), {
			done: 'givenBack',
			closes: tab.reason !== null,
		});
	// Gives a tab handed over back without doing what the agent asked, which it is told, closing the
	// popup.
	const skip = (tabId: string) =>
		act('skipping', () => skipBrowserTab(org, connection.id, tabId), {
			done: 'skipped',
			closes: true,
		});
	// Saves the browser's sign-ins and closes the person's own tab.
	const finish = (tabId: string) =>
		act('saving', () => finishBrowserTab(org, connection.id, tabId), {
			done: 'closed',
			closes: true,
		});
	const close = (tabId: string) =>
		act('closing', () => closeBrowserTab(org, connection.id, tabId), {
			done: 'closed',
			closes: true,
		});

	const tabStep =
		pending === 'taking' || pending === 'saving' || pending === 'skipping' || pending === 'closing'
			? pending
			: null;
	return (
		<div className="flex flex-col gap-3">
			<BrowserEgress connectionId={connection.id} egress={view.egress} />
			{outcome && <SuccessLine>{OUTCOMES[outcome]}</SuccessLine>}
			<p className="text-sm text-muted-foreground">
				{tabs.length === 0
					? 'Agents browse in this profile signed in wherever you signed in in it, each tab in a browser of its own. Open a tab to sign in to a site, or again where one signed you out: what the browser keeps of each sign-in is saved, encrypted, as you finish. Your passwords are never saved.'
					: 'Every tab of this profile, each in a browser of its own, asleep once left for 5 minutes. Open one to watch it, take it over, or do what an agent asks of you in it.'}
			</p>
			{/* The buttons in a row of their own: Open a tab, the page's main action, first. */}
			<div className="flex flex-wrap gap-2">
				<PillButton disabled={pending !== null} onClick={() => void open()}>
					{pending === 'opening' ? 'Opening a tab…' : 'Open a tab'}
				</PillButton>
				{tabs.length > 0 && (
					<PillButton variant="ghost" disabled={pending !== null} onClick={() => void refresh()}>
						{pending === 'refreshing' ? 'Refreshing…' : 'Refresh'}
					</PillButton>
				)}
			</div>
			{error && shownId === null && <p className="text-sm text-destructive">{error}</p>}
			{tabs.length > 0 && (
				<RowList label="Tabs">
					{tabs.map((tab) => (
						<TabRow key={tab.id} tab={tab} onOpen={() => show(tab.id)} />
					))}
				</RowList>
			)}
			<BrowserTabDialog
				org={org}
				connectionId={connection.id}
				open={shownId !== null}
				tab={shown}
				pending={tabStep}
				busy={pending !== null}
				error={error}
				onTake={(tab) => void take(tab.id)}
				onGiveBack={(tab) => void giveBack(tab)}
				onSkip={(tab) => void skip(tab.id)}
				onDone={(tab) => void finish(tab.id)}
				onCloseTab={(tab) => void close(tab.id)}
				onChanged={() => void reload()}
				onClose={() => {
					setError(null);
					show(null);
				}}
			/>
		</div>
	);
}

// A tab in the list, on one line: its name, where it stands with what follows, quieter and cut
// short first, and its site, opening it over the page. One waiting for the person is marked as
// needing them.
function TabRow({tab, onOpen}: {tab: BrowserTabView; onOpen: () => void}) {
	const status = tabStatus(tab);
	const host = tabHost(tab);
	return (
		<Row
			onClick={onOpen}
			icon={<StatusDot kind={status.kind} asleep={tab.asleep} />}
			title={
				<span className="flex min-w-0 items-baseline gap-2">
					<span className="max-w-3/5 shrink-0 truncate">{tabName(tab)}</span>
					<span data-status={status.kind} className="min-w-0 truncate text-muted-foreground">
						<span className={cn(status.kind === 'waiting' && 'font-medium text-attention')}>
							{status.label}
						</span>
						{status.detail !== null && ` · ${status.detail}`}
						{tab.computer !== null && ` · from ${tab.computer}`}
					</span>
				</span>
			}
			cells={
				host !== null && host !== tabName(tab) ? (
					<span className="hidden max-w-48 shrink-0 truncate text-muted-foreground sm:block">
						{host}
					</span>
				) : undefined
			}
		/>
	);
}

// A tab's status as a dot: needing the person in the attention color, even asleep; else solid in
// use, hollow asleep.
function StatusDot({kind, asleep}: {kind: TabStatusKind; asleep: boolean}) {
	return (
		<span
			aria-hidden
			className={cn(
				'size-2 shrink-0 rounded-full',
				kind === 'waiting' && 'bg-attention',
				kind !== 'waiting' && !asleep && 'bg-foreground/60',
				kind !== 'waiting' && asleep && 'border border-muted-foreground',
			)}
		/>
	);
}

const OUTCOMES = {
	taken: 'Took control of the tab: the agent does nothing in it until you give it back',
	closed: 'Closed the tab, saving your sign-ins',
	givenBack: 'Gave the tab back to the agent, saving your sign-ins',
	skipped: 'Gave the tab back without doing it: the agent is told it wasn’t done',
} as const;
