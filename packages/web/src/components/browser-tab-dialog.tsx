import type {BrowserTabView} from '@proxy/contracts/connections';
import type {LiveViewController} from '@proxy/contracts/live-view';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from '@proxy/ui/components/dialog';
import {PillButton} from '@proxy/ui/components/pill-button';
import {cn} from '@proxy/ui/lib/utils';
import {EyeIcon, Minimize2Icon, MoonIcon, MousePointer2Icon} from 'lucide-react';
import {useEffect, useRef, useState, type ReactNode, type RefObject} from 'react';
import {IconButton} from '@/components/icon-button';
import {LiveView} from '@/components/live-view';
import {tabHost, tabName, tabStatus} from '@/lib/browser-tabs';
import {DEFAULT_VIEWPORT, stageWidth} from '@/lib/live-stage';

/** A step of the person's on the tab shown, under way. */
export type TabStep = 'taking' | 'saving' | 'skipping' | 'closing';

type Props = {
	org: string;
	connectionId: string;
	// Whether the popup is open, and the tab it is open on: null where the profile has no such tab
	// any more, as one closed or a link to one long gone.
	open: boolean;
	tab: BrowserTabView | null;
	// The step under way, and whether any of the page's is, which holds the others back.
	pending: TabStep | null;
	busy: boolean;
	// What kept the last step from being done.
	error: string | null;
	onTake: (tab: BrowserTabView) => void;
	onGiveBack: (tab: BrowserTabView) => void;
	// Gives a tab handed over back without doing what the agent asked.
	onSkip: (tab: BrowserTabView) => void;
	onDone: (tab: BrowserTabView) => void;
	onCloseTab: (tab: BrowserTabView) => void;
	// The tab may have changed: its view ended, or the api says another drives it than the list does.
	onChanged: () => void;
	// The popup closed, which changes nothing of the tab: one the person drives stays theirs.
	onClose: () => void;
};

// How the person stands to the tab shown: watching an agent browse, an agent's asleep, driving one
// they took, one handed to them, or their own.
type Mode = 'watching' | 'asleep' | 'taken' | 'waiting' | 'own';

function modeOf(tab: BrowserTabView): Mode {
	if (tab.controller === 'agent') {
		return tab.asleep ? 'asleep' : 'watching';
	}
	if (tab.reason !== null) {
		return 'waiting';
	}
	return tab.agentsTab ? 'taken' : 'own';
}

// How long the hint stays after the stage of a tab only watched is pressed.
const HINT_MS = 2500;

// A tab of a browser profile, large, over its page: its live view on a stage as large as the
// window allows at the browser's shape, and under it a bar saying how the person stands to the tab,
// with the one thing to do next. An agent's tab is watched, and taken at once with Take control,
// asleep or not; one taken is given back; one handed over says why first, and is given back with
// Done, or with Skip where the person won't do it, the agent told either way; the person's own is finished with Done, saving the sign-ins. Who drives the tab changing,
// the view is opened anew, as the page keys it. Closing the popup changes nothing: a tab the person
// drives stays theirs. A tab no longer there says so in its place.
export function BrowserTabDialog({open, tab, onClose, ...props}: Props) {
	// The one thing to do next, focused as the popup opens.
	const main = useRef<HTMLButtonElement>(null);
	const onOpenChange = (
		next: boolean,
		details: {reason: string; event: Event | undefined},
	): void => {
		if (next) {
			return;
		}
		// Escape typed into the browser is the page's, not the popup's.
		if (details.reason === 'escape-key' && isLiveKeys(details.event?.target)) {
			return;
		}
		onClose();
	};

	// The tab shown last, still shown as the popup closes.
	const [kept, setKept] = useState(tab);
	if (tab !== null && tab !== kept) {
		setKept(tab);
	}
	const shown = open ? tab : kept;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{shown === null ? (
				<DialogContent>
					<DialogHeader>
						<DialogTitle>This tab isn’t open any more</DialogTitle>
						<DialogDescription>
							It was closed, by you or by the agent that opened it, or left asleep for a week. An
							agent opens a new tab where it needs one, and hands it to you where it needs you.
						</DialogDescription>
					</DialogHeader>
				</DialogContent>
			) : (
				<DialogContent
					showCloseButton={false}
					initialFocus={main}
					className="flex h-[90vh] w-[95vw] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
				>
					<TabView
						key={`${shown.id}:${shown.controller}`}
						tab={shown}
						main={main}
						onMinimize={onClose}
						{...props}
					/>
				</DialogContent>
			)}
		</Dialog>
	);
}

// The live view's own text area, which keys typed into the browser go to.
function isLiveKeys(target: EventTarget | null | undefined): boolean {
	return target instanceof HTMLElement && target.dataset.liveKeys !== undefined;
}

// The popup's inside for one tab as one controller drives it: opened anew as either changes.
function TabView({
	org,
	connectionId,
	tab,
	pending,
	busy,
	error,
	onTake,
	onGiveBack,
	onSkip,
	onDone,
	onCloseTab,
	onChanged,
	main,
	onMinimize,
}: Omit<Props, 'open' | 'tab' | 'onClose'> & {
	tab: BrowserTabView;
	main: RefObject<HTMLButtonElement | null>;
	onMinimize: () => void;
}) {
	const mode = modeOf(tab);
	const status = tabStatus(tab);
	const host = tabHost(tab);
	// Presses on the stage while only watching, each flashing Take control anew, and whether the hint
	// shows, for a while after the last.
	const [presses, setPresses] = useState(0);
	const [hinting, setHinting] = useState(false);
	useEffect(() => {
		if (!hinting) {
			return;
		}
		const timer = setTimeout(() => setHinting(false), HINT_MS);
		return () => clearTimeout(timer);
	}, [hinting, presses]);

	const pressed = () => {
		setPresses((count) => count + 1);
		setHinting(true);
	};
	// The api saying another drives the tab than the list does: the list is behind.
	const controlled = (by: LiveViewController) => {
		if (by !== tab.controller) {
			onChanged();
		}
	};

	const whose = [host, status.label, ...(tab.task === null ? [] : [tab.task])];
	return (
		<>
			<div className="flex h-12 shrink-0 items-center gap-3 border-b border-border pr-2 pl-4">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<DialogTitle className="truncate text-sm">{tabName(tab)}</DialogTitle>
					<DialogDescription className="truncate text-xs">
						{whose.filter((part) => part !== null).join(' · ')}
					</DialogDescription>
				</div>
				<IconButton label="Minimize" onClick={onMinimize}>
					<Minimize2Icon />
				</IconButton>
			</div>
			{mode === 'waiting' && (
				<Note attention>
					<span className="font-medium text-attention">
						{tab.task === null ? 'An agent asks you' : `“${tab.task}” asks you`}:
					</span>{' '}
					<span className="font-medium">{tab.reason}</span>
					<span className="block text-muted-foreground">
						Do it in the tab, then press Done: the agent goes on from the page as you leave it. Or
						Skip it, and the agent goes on without it.
					</span>
				</Note>
			)}
			{mode === 'taken' && (
				<Note>
					The agent does nothing in this tab until you give it back, then goes on from the page as
					you leave it.
				</Note>
			)}
			{mode === 'own' && (
				<Note>
					Go to a site with the address bar and sign in, to as many as you like, then press Done:
					your sign-ins are saved as the tab closes.
				</Note>
			)}
			<div className="flex min-h-0 flex-1 items-center justify-center p-2 [container-type:size]">
				{mode === 'asleep' ? (
					<AsleepStage tab={tab} />
				) : (
					<LiveView
						org={org}
						connectionId={connectionId}
						tabId={tab.id}
						title={mode === 'watching' ? 'The agent’s tab' : 'The tab'}
						onEnded={onChanged}
						onControl={controlled}
						onWatchedPress={mode === 'watching' ? pressed : undefined}
					/>
				)}
			</div>
			{error && <p className="px-4 text-center text-sm text-destructive">{error}</p>}
			<div className="flex h-13 shrink-0 items-center justify-center px-2">
				<div className="flex h-10 items-center gap-2.5 rounded-full border border-border bg-popover pr-1 pl-3.5 whitespace-nowrap shadow-md">
					<p
						aria-live="polite"
						className={cn(
							'flex items-center gap-1.5 text-sm font-medium',
							mode === 'watching' || mode === 'asleep'
								? 'text-muted-foreground'
								: 'text-foreground',
						)}
					>
						<StatusIcon mode={mode} />
						{hinting ? 'Take control to click and type' : CONTROL_STATUS[mode]}
					</p>
					{(mode === 'taken' || mode === 'waiting') && (
						<PillButton variant="ghost" disabled={busy} onClick={() => onCloseTab(tab)}>
							{pending === 'closing' ? 'Closing…' : 'Close tab'}
						</PillButton>
					)}
					{(mode === 'watching' || mode === 'asleep') && (
						<span className="relative flex">
							{hinting && (
								<span
									key={presses}
									data-take-control-hint
									aria-hidden
									className="pointer-events-none absolute inset-0 rounded-full"
								/>
							)}
							<PillButton ref={main} disabled={busy} onClick={() => onTake(tab)}>
								{pending === 'taking' ? 'Taking control…' : 'Take control'}
							</PillButton>
						</span>
					)}
					{mode === 'taken' && (
						<PillButton ref={main} disabled={busy} onClick={() => onGiveBack(tab)}>
							{pending === 'saving' ? 'Giving it back…' : 'Give it back'}
						</PillButton>
					)}
					{mode === 'waiting' && (
						<PillButton variant="ghost" disabled={busy} onClick={() => onSkip(tab)}>
							{pending === 'skipping' ? 'Skipping…' : 'Skip'}
						</PillButton>
					)}
					{(mode === 'waiting' || mode === 'own') && (
						<PillButton
							ref={main}
							disabled={busy}
							onClick={() => (mode === 'own' ? onDone(tab) : onGiveBack(tab))}
						>
							{pending === 'saving' ? 'Saving…' : 'Done'}
						</PillButton>
					)}
				</div>
			</div>
		</>
	);
}

// What the bar under the stage says of how the person stands to the tab.
const CONTROL_STATUS: Record<Mode, string> = {
	watching: 'Watching',
	asleep: 'Asleep',
	taken: 'You’re in control',
	waiting: 'You’re in control',
	own: 'Your tab',
};

function StatusIcon({mode}: {mode: Mode}) {
	if (mode === 'watching') {
		return <EyeIcon className="size-4" />;
	}
	if (mode === 'asleep') {
		return <MoonIcon className="size-4" />;
	}
	return <MousePointer2Icon className="size-4" />;
}

// A line over the stage: what the agent asked, marked as needing the person, or how the tab is used.
function Note({attention = false, children}: {attention?: boolean; children: ReactNode}) {
	return (
		<div
			className={cn(
				'shrink-0 border-b border-border px-4 py-2 text-sm',
				attention ? 'bg-attention/10' : 'text-muted-foreground',
			)}
		>
			{children}
		</div>
	);
}

// An agent's tab asleep, its browser closed: where it was, at the browser's shape. Watching opens it
// not again; taking control does, as the person's view of it opens.
function AsleepStage({tab}: {tab: BrowserTabView}) {
	return (
		<div
			className="flex max-h-full flex-col items-center justify-center gap-2 rounded-xl border border-border bg-muted p-6 text-center text-sm text-muted-foreground"
			style={{
				width: stageWidth(DEFAULT_VIEWPORT),
				aspectRatio: `${DEFAULT_VIEWPORT.width} / ${DEFAULT_VIEWPORT.height}`,
			}}
		>
			<MoonIcon className="size-5" />
			<p className="font-medium text-foreground">Asleep at {tabName(tab)}</p>
			<p className="max-w-md">
				Left unused for 5 minutes, its browser was closed. It opens again at this page as the agent
				goes on in it, or as you take control.
			</p>
		</div>
	);
}
