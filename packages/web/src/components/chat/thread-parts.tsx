import type {ChatAttachment} from '@proxy/contracts/harness';
import {attachedParts} from '@proxy/utils/harness';
import {BellIcon, ChevronRightIcon, CornerDownRightIcon, LoaderCircleIcon} from 'lucide-react';
import {Fragment, useMemo, useState} from 'react';
import {Link} from 'react-router';
import {SentChip} from '@/components/chat/attachments';
import {Bubble, BubbleContent} from '@/components/chat/bubble';
import {FileViewer, type ViewedFile} from '@/components/chat/file-viewer';
import {Trace, TraceLine, TraceTitle} from '@/components/chat/trace';
import {markedTime} from '@/lib/thread-time';
import {cn} from '@proxy/ui/lib/utils';

// The parts a thread is drawn with, in the chat's list of its threads and open beside it.

/** A thread at work, or asleep until it wakes, as a word beside its name in the title bar: in progress, grey and shimmering. */
export function InProgress() {
	return (
		<span className="shrink-0 text-xs font-medium text-muted-foreground">
			<span className="shimmer motion-reduce:shimmer-none">In progress</span>
		</span>
	);
}

/**
 * What a thread is up to, as an icon at the start of its row in the chat's list: a ring, with an
 * arc turning in it while the thread is at work or asleep until it wakes, which is said in words
 * too for whoever can't see it.
 */
export function ThreadStateIcon({working, className}: {working: boolean; className?: string}) {
	return (
		<>
			{working && <span className="sr-only">In progress</span>}
			<svg viewBox="0 0 16 16" aria-hidden className={cn('size-4 shrink-0', className)}>
				<circle cx="8" cy="8" r="6.25" fill="none" strokeWidth="1.5" className="stroke-border" />
				{working && (
					<path
						d="M8 1.75A6.25 6.25 0 0 1 14.25 8"
						fill="none"
						strokeWidth="1.5"
						strokeLinecap="round"
						className="origin-center animate-spin stroke-muted-foreground [animation-duration:1.4s] motion-reduce:animate-none"
					/>
				)}
			</svg>
		</>
	);
}

/**
 * What the person said, on the left, in a grey bubble, as they typed it, with the files they
 * attached where they put them. A file opens in the viewer, which steps through the message's files
 * in the order they sit in it, those deleted since left out.
 */
export function PersonBubble({text, attachments}: {text: string; attachments: ChatAttachment[]}) {
	const [viewing, setViewing] = useState<number | null>(null);
	const parts = useMemo(() => attachedParts(text, attachments), [text, attachments]);
	const files = useMemo(
		() =>
			parts.flatMap((part): ViewedFile[] =>
				'file' in part && !part.file.gone ? [{attachment: part.file, alt: ''}] : [],
			),
		[parts],
	);
	return (
		<>
			<Bubble variant="muted" className="max-w-[40rem]">
				<BubbleContent className="whitespace-pre-wrap">
					{parts.map((part, index) => {
						if ('text' in part) {
							return <Fragment key={index}>{part.text}</Fragment>;
						}
						const at = files.findIndex((one) => one.attachment === part.file);
						return (
							<SentChip
								key={index}
								attachment={part.file}
								onOpen={at === -1 ? undefined : () => setViewing(at)}
							/>
						);
					})}
				</BubbleContent>
			</Bubble>
			{files.length > 0 && <FileViewer files={files} index={viewing} onIndex={setViewing} />}
		</>
	);
}

/**
 * Something that came into a thread rather than being said in it, as an alert that landed: a quiet
 * line by a bell, saying what came in a line, which opens to all of it, as its agent was told it.
 */
export function EventLine({line, text}: {line: string; text: string}) {
	const [open, setOpen] = useState(false);
	return (
		<Trace>
			<button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
				<TraceLine>
					<BellIcon className="size-3.5 shrink-0" aria-hidden />
					<TraceTitle>{line}</TraceTitle>
					<ChevronRightIcon
						className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')}
						aria-hidden
					/>
				</TraceLine>
			</button>
			{open && (
				<p className="pl-5.5 text-sm leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
					{text}
				</p>
			)}
		</Trace>
	);
}

/** When what follows was said, between a thread's messages, as a chat app marks it: a small line in the middle. */
export function TimeMarker({at}: {at: string}) {
	return (
		<p className="pt-2 pb-1 text-center text-xs font-medium text-muted-foreground">
			<time dateTime={at}>{markedTime(at)}</time>
		</p>
	);
}

/** A sub-agent the persona started: a quiet line by an arrow, its title opening its thread, shimmering as the Working line does while it is at work. */
export function SubAgentLine({
	title,
	to,
	working = false,
}: {
	title: string;
	to: string;
	working?: boolean;
}) {
	return (
		<p className="flex min-w-0 items-start gap-2 text-sm leading-relaxed text-muted-foreground">
			{/* Centred on the line's first row. */}
			<span className="flex h-[1.625em] shrink-0 items-center">
				<CornerDownRightIcon className="size-[15px]" aria-hidden />
			</span>
			<Link
				to={to}
				className={cn(
					'min-w-0 truncate hover:text-foreground hover:underline',
					working && 'shimmer motion-reduce:shimmer-none',
				)}
			>
				{title}
			</Link>
		</p>
	);
}

// How many alerts are on, in words: "Watching 1 thing in the background".
function alertsRunning(count: number): string {
	return `Watching ${count} ${count === 1 ? 'thing' : 'things'} in the background`;
}

/**
 * At the end of a thread, the alerts that come to it, set in it to wake it later, as a quiet line
 * with a spinner: a link to the Alerts page showing those alone, so the person sees what its agent
 * waits for.
 */
export function AlertsLine({count, to}: {count: number; to: string}) {
	return (
		<Trace>
			<Link to={to}>
				<TraceLine>
					<LoaderCircleIcon className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
					<TraceTitle>{alertsRunning(count)}</TraceTitle>
				</TraceLine>
			</Link>
		</Trace>
	);
}
