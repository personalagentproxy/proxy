import type {ChatTab} from '@proxy/contracts/harness';
import {PillButton} from '@proxy/ui/components/pill-button';
import {useId} from 'react';
import type {TabStep} from '@/components/browser-tab-dialog';
import {ON_ATTENTION, tabHost, tabName, tabStatus, type TabStatusKind} from '@/lib/browser-tabs';

type Props = {
	tab: ChatTab;
	// The step under way on this tab, and whether any of the chat's is, which holds the others back.
	pending: TabStep | null;
	busy: boolean;
	// What kept the last step on this tab from being done.
	error: string | null;
	onOpen: () => void;
	onSkip: () => void;
};

// How the card says where the tab stands, short, before its site.
const SHORT_STATUS: Record<Exclude<TabStatusKind, 'waiting'>, string> = {
	working: 'Browsing',
	asleep: 'Asleep',
	taken: 'You took over',
	own: 'Your tab',
};

/**
 * A tab of the person's browser profile the agent browses in for the chat, where it was opened among
 * what was said: static, no picture of the page. Most are a compact line, the tab's name, where it
 * stands and its site, and Open, which opens it in the popup over the chat. One handed to the person
 * is what the agent asked, its tint and size saying it needs them: Take over opens it in the popup,
 * theirs to drive and give back with Done there; Skip gives it back without, the agent told it
 * wasn't done, and waits while a step is under way.
 */
export function BrowserTabCard(props: Props) {
	const {tab} = props;
	const status = tabStatus(tab);
	if (status.kind === 'waiting') {
		return <WaitingCard {...props} />;
	}
	const host = tabHost(tab);
	const label = SHORT_STATUS[status.kind];
	return (
		<div
			data-tab-card={status.kind}
			className="flex max-w-md min-w-0 items-center gap-3 rounded-3xl border bg-card py-2 pr-2 pl-3.5"
		>
			<div className="flex min-w-0 flex-1 flex-col">
				<p className="truncate text-sm font-medium">{tabName(tab)}</p>
				<p className="truncate text-xs text-muted-foreground">
					{host === null ? label : `${label} · ${host}`}
				</p>
				{props.error !== null && <p className="text-xs text-destructive">{props.error}</p>}
			</div>
			<PillButton variant="ghost" onClick={props.onOpen} aria-label={`Open ${tabName(tab)}`}>
				Open
			</PillButton>
		</div>
	);
}

// A tab handed to the person: what the agent asked, and the two ways to answer it here.
function WaitingCard({tab, pending, busy, error, onOpen, onSkip}: Props) {
	const asked = useId();
	return (
		<section
			data-tab-card="waiting"
			aria-label="Needs you"
			aria-describedby={asked}
			className="flex max-w-md min-w-0 flex-col gap-1 rounded-3xl border border-transparent bg-attention/10 px-2 pt-1.5 pb-2"
		>
			<p id={asked} className="px-1.5 text-sm leading-relaxed break-words">
				{tab.reason}
			</p>
			{error !== null && (
				<p role="alert" className="px-1.5 text-sm text-destructive">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-end gap-2">
				<PillButton
					variant="ghost"
					className={ON_ATTENTION}
					disabled={busy}
					title="Give the tab back without doing it: the agent goes on without it"
					onClick={onSkip}
				>
					{pending === 'skipping' ? 'Skipping…' : 'Skip'}
				</PillButton>
				<PillButton onClick={onOpen}>Take over</PillButton>
			</div>
		</section>
	);
}
