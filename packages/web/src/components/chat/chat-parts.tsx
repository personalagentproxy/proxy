import type {ChatAttachment} from '@proxy/contracts/harness';
import {attachedParts} from '@proxy/utils/harness';
import {BellIcon, ChevronRightIcon, CornerDownRightIcon, LoaderCircleIcon} from 'lucide-react';
import {Fragment, useMemo, useState} from 'react';
import {Link} from 'react-router';
import {SentChip} from '@/components/chat/attachments';
import {Bubble, BubbleContent} from '@/components/chat/bubble';
import {FileViewer, type ViewedFile} from '@/components/chat/file-viewer';
import {Message, MessageContent} from '@/components/chat/message';
import {Trace, TraceLine, TraceTitle} from '@/components/chat/trace';
import {markedTime} from '@/lib/chat-time';
import {cn} from '@proxy/ui/lib/utils';

// The parts a chat is drawn with.

/**
 * What the person said, on the right, in a dark bubble (a light one in dark mode), as they typed it, with the files they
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
		<Message align="end">
			<MessageContent>
				<Bubble align="end" variant="inverted" className="max-w-[80%]">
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
			</MessageContent>
			{files.length > 0 && <FileViewer files={files} index={viewing} onIndex={setViewing} />}
		</Message>
	);
}

/**
 * Something that came into a chat rather than being said in it, as an alert that landed: a quiet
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

/** When what follows was said, between a chat's messages, as a chat app marks it: a small line in the middle. */
export function TimeMarker({at}: {at: string}) {
	return (
		<p className="pt-2 pb-1 text-center text-xs font-medium text-muted-foreground">
			<time dateTime={at}>{markedTime(at)}</time>
		</p>
	);
}

/**
 * A sub-agent the persona started: a quiet line by an arrow, its title, shimmering as the Working
 * line does while it is at work. What it says is its persona's to read, not the person's.
 */
export function SubAgentLine({title, working = false}: {title: string; working?: boolean}) {
	return (
		<p className="flex min-w-0 items-start gap-2 text-sm leading-relaxed text-muted-foreground">
			{/* Centred on the line's first row. */}
			<span className="flex h-[1.625em] shrink-0 items-center">
				<CornerDownRightIcon className="size-[15px]" aria-hidden />
			</span>
			<span className={cn('min-w-0 truncate', working && 'shimmer motion-reduce:shimmer-none')}>
				{title}
			</span>
		</p>
	);
}

// How many alerts are on, in words: "Watching 1 thing in the background".
function alertsRunning(count: number): string {
	return `Watching ${count} ${count === 1 ? 'thing' : 'things'} in the background`;
}

/**
 * At the end of a chat, the alerts that come to it, set in it to wake it later, as a quiet line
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
