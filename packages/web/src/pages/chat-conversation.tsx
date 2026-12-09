import type {
	ChatAttachment,
	ChatHarness,
	ChatMessage,
	ChatTab,
	ChatView,
} from '@proxy/contracts/harness';
import {preview} from '@proxy/utils/harness';
import {
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import {
	getChat,
	postMessage,
	removeAttachment,
	saveDraft,
	setPersonaModel,
	uploadAttachment,
} from '@/client/harness-client';
import {BrowserTabDialog} from '@/components/browser-tab-dialog';
import {ShownFile} from '@/components/chat/attachments';
import {BrowserTabCard} from '@/components/chat/browser-tab-card';
import {Bubble, BubbleContent} from '@/components/chat/bubble';
import {Composer, type ComposerModel} from '@/components/chat/composer';
import {CopyButton} from '@/components/copy-button';
import {Message, MessageContent} from '@/components/chat/message';
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerViewport,
} from '@/components/chat/message-scroller';
import {FileViewer, type ViewedFile} from '@/components/chat/file-viewer';
import {AlertsLine, EventLine, PersonBubble, TimeMarker} from '@/components/chat/chat-parts';
import {WorkingLine} from '@/components/chat/working-line';
import {LiveHead} from '@/components/head';
import {type ImageOf, Markdown} from '@/components/markdown';
import type {AttachmentInput} from '@/hooks/use-attachments';
import {useChatDraft} from '@/hooks/use-chat-draft';
import {useOrgSlug} from '@/hooks/use-org';
import {useSending} from '@/hooks/use-sending';
import {useTabSteps} from '@/hooks/use-tab-steps';
import {useUnread} from '@/hooks/use-unread';
import {keepEntries, sameJson} from '@/lib/chat-log';
import {placeTabs} from '@/lib/chat-tabs';
import {describeApiError} from '@/lib/loader-utils';
import {marksTime} from '@/lib/chat-time';
import {markdownPictures, readFileLink} from '@proxy/utils/file-links';
import {cn} from '@proxy/ui/lib/utils';

// How often the chat is read again while its agent is at work, and while it is not: an answer, or
// a wake-up, shows within a moment either way.
const BUSY_POLL_MS = 1000;
const IDLE_POLL_MS = 4000;

// The last thing said in the chat, as it is shown, cut to a line as the list of agents has it.
type LastSaid = {kind: 'person' | 'assistant'; text: string; at: string} | null;

/** What the Chat page gives the chat open in it, besides what its route loads. */
export type ConversationContext = {
	harnesses: ChatHarness[];
	// An agent is being made, changed or deleted in a dialog.
	managing: boolean;
	// What was typed in each chat while the page was open, fresher than the list, which is read as
	// another opens, perhaps before the save of what was typed in the last has landed.
	recallDraft: (personaId: string) => string | null;
	rememberDraft: (personaId: string, text: string) => void;
	// The list of agents shows the open chat as it is shown: what was said last in it, and what
	// waits in its input.
	onShownSaid: (shown: {personaId: string; last: LastSaid}) => void;
	onShownDraft: (shown: {personaId: string; draft: string}) => void;
	// Whether the input should take the keyboard's focus, as when the chat was picked in its list
	// or in the command bar; and that it has.
	focusRequested: boolean;
	onFocused: () => void;
};

// The file kept with an answer that a link of it names; undefined for any other link.
function keptFile(attachments: ChatAttachment[], src: string): ChatAttachment | undefined {
	const target = readFileLink(src, window.location.origin);
	return attachments.find(
		(candidate) =>
			candidate.connectionId === target?.connectionId && candidate.fileId === target.fileId,
	);
}

// The pictures an answer shows, in the order its words put them, for the viewer: each of its
// Markdown pictures that links to a picture kept with it.
function picturesOf(message: ChatMessage): ViewedFile[] {
	return markdownPictures(message.text).flatMap(({src, alt}) => {
		const attachment = keptFile(message.attachments, src);
		return attachment?.shown === true && !attachment.gone ? [{attachment, alt}] : [];
	});
}

// An answer's pictures as tiles, each opening the viewer at itself; any other link as it is.
function AnswerMarkdown({message}: {message: ChatMessage}) {
	const [viewing, setViewing] = useState<number | null>(null);
	const pictures = useMemo(() => picturesOf(message), [message]);
	const image: ImageOf | null =
		message.attachments.length === 0
			? null
			: (src, alt) => {
					const attachment = keptFile(message.attachments, src);
					if (attachment === undefined) {
						return null;
					}
					const at = pictures.findIndex((picture) => picture.attachment === attachment);
					return (
						<ShownFile
							attachment={attachment}
							alt={alt}
							onOpen={() => setViewing(Math.max(at, 0))}
						/>
					);
				};
	return (
		<>
			<Markdown text={message.text} image={image} />
			{pictures.length > 0 && <FileViewer files={pictures} index={viewing} onIndex={setViewing} />}
		</>
	);
}

// Something said in the chat: what the person said, on the right, in a dark bubble; what the
// persona answered, or told them as it went, as Markdown on the left, in a gray bubble, a red one
// where its turn failed, its code and tables on the page's color so they stand out of the gray; or an event, a quiet line. It is drawn again only as it changes, since
// drawing an answer parses its Markdown; one that came while the chat was open rises into place.
const Said = memo(function Said({message, fresh}: {message: ChatMessage; fresh: boolean}) {
	return <div data-enter={fresh ? 'rise' : undefined}>{saidPart(message)}</div>;
});

function saidPart(message: ChatMessage) {
	if (message.kind === 'person') {
		return <PersonBubble text={message.text} attachments={message.attachments} />;
	}
	if (message.kind === 'event') {
		return <EventLine line={message.line ?? message.text} text={message.text} />;
	}
	return (
		<Message>
			<MessageContent>
				<Bubble variant={message.isError ? 'destructive' : 'muted'} className="max-w-[80%]">
					<BubbleContent className="[&_code]:bg-background [&_pre]:bg-background [&_th]:bg-background">
						<AnswerMarkdown message={message} />
					</BubbleContent>
				</Bubble>
			</MessageContent>
		</Message>
	);
}

// What the person may be asked to send in a chat, when its agent behaves oddly, for the chat's id:
// caught here, never sent, so neither the server nor the agent sees it. Not offered anywhere.
const TRACE_COMMAND = '/trace';

// Whether a message is the trace command and nothing else.
function isTrace(message: string, files: ChatAttachment[]): boolean {
	return files.length === 0 && message.trim() === TRACE_COMMAND;
}

// The chat's id, as a message of /trace shows it, to be copied and passed on.
function ChatIdLine({id}: {id: string}) {
	return (
		<div
			data-enter="rise"
			className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"
		>
			<span>Chat id</span>
			<code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
				{id}
			</code>
			<CopyButton value={id} label="Copy chat id" />
		</div>
	);
}

// In the place of what was said, before anything was: the agent, and what talking to it does.
function NothingSaid({persona}: {persona: ChatView['persona']}) {
	return (
		<div className="page-column flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto py-12 text-center">
			<LiveHead look={persona.look} color={persona.color} size={64} />
			<p className="text-lg font-medium">What should {persona.name} do?</p>
			<p className="max-w-md text-sm text-muted-foreground">
				This chat is yours alone. {persona.name} works on what you ask and answers you here. It can
				use what is shared with everyone and what you connected yourself, as far as its access
				allows. Everything it does is in the activity log.
			</p>
		</div>
	);
}

// What the person said in the chat; null for what isn't theirs.
function personText(message: ChatMessage): string | null {
	return message.kind === 'person' ? message.text : null;
}

// The last thing the person or the persona said among the messages shown, cut to a line.
function lastSaid(messages: ChatMessage[]): LastSaid {
	const last = messages.findLast(
		(message) => message.kind === 'person' || message.kind === 'assistant',
	);
	if (last === undefined || last.kind === 'event') {
		return null;
	}
	return {kind: last.kind, text: preview(last.text), at: last.at};
}

/**
 * The person's chat with one of the personas they see: everything said in it, read again as its
 * agent works, at its end the alerts that come to it, as a line to the Alerts page showing them,
 * and the input to write in. What the person says shows at once, the persona at work under it,
 * before the server has it. What is typed in the input and not sent, and the files put in it, are
 * kept on the server as the chat's draft, so it opens as it was left, on any device. The page
 * starts it over as another agent's chat opens.
 */
export function Conversation({
	loaded,
	harnesses,
	managing,
	recallDraft,
	rememberDraft,
	onShownSaid,
	onShownDraft,
	focusRequested,
	onFocused,
}: ConversationContext & {loaded: ChatView}) {
	const org = useOrgSlug();
	const {refresh: refreshUnread, setViewing, answers} = useUnread();
	const [view, setView] = useState<ChatView>(loaded);
	const personaId = loaded.persona.id;
	const sending = useSending(view.messages, personText);
	const busy = view.busy || sending.waiting;
	// Read often while its agent runs; a chat asleep, at work though it is, is read as one stopped
	// is, which a sleep of hours would otherwise have read every second.
	const running = sending.waiting || (view.busy && view.state.kind !== 'asleep');
	// What the chat had as it opened: what comes after it rises into place.
	const [opened] = useState(() => new Set(loaded.messages.map((message) => message.id)));
	// The tabs it browsed in as it opened: those opened after rise into place too.
	const [openedTabs] = useState(() => new Set(loaded.tabs.map((tab) => tab.id)));
	// The times /trace was sent here since the chat opened, each shown as the chat's id.
	const [traces, setTraces] = useState<string[]>([]);

	// The chat as the page loads it again, as after a change of the persona, keeping what didn't
	// change as it was.
	const [seen, setSeen] = useState(loaded);
	if (seen !== loaded) {
		setSeen(loaded);
		setView((before) =>
			sameJson(before, loaded)
				? before
				: {...loaded, messages: keepEntries(before.messages, loaded.messages)},
		);
	}

	// The list of agents is told what was said last here, as it is shown, what was just sent
	// included.
	const said = useMemo(() => lastSaid(sending.entries), [sending.entries]);
	useLayoutEffect(() => {
		onShownSaid({personaId, last: said});
	}, [onShownSaid, personaId, said]);

	// The provider is told which chat the page shows, and its unread answer, as the provider last
	// asked, once the chat shows it: while the person looks at it, the chat is neither counted nor
	// notified of, and it is read up to that answer.
	const unread = answers?.find((one) => one.personaId === personaId && one.unread)?.answer ?? null;
	const answerId =
		unread !== null && view.messages.some((message) => message.id === unread.id) ? unread.id : null;
	useEffect(() => {
		setViewing({personaId, answerId});
		return () => {
			setViewing(null);
		};
	}, [setViewing, personaId, answerId]);

	// Which read of the chat was asked for last: one asked for before it that answers after it is
	// dropped, so a poll begun before a message can't put back the chat as it was without it. A read
	// that brings nothing new changes nothing, and what didn't change is kept as it was.
	const latestRead = useRef(0);
	const readChat = useCallback(async () => {
		latestRead.current += 1;
		const read = latestRead.current;
		const result = await getChat(org, personaId);
		if (read !== latestRead.current || result.isErr()) {
			return;
		}
		const after = result.value;
		setView((before) =>
			sameJson(before, after)
				? before
				: {...after, messages: keepEntries(before.messages, after.messages)},
		);
	}, [org, personaId]);

	// The tabs the agent browses in for the chat, each a card where it was opened among what was
	// said, read with the chat as often, and the popup over the chat a card opens one in, as the
	// profile's page has it (BrowserTabDialog): no tab is shown live until it is opened.
	const steps = useTabSteps(org, readChat);
	const placed = useMemo(() => placeTabs(sending.entries, view.tabs), [sending.entries, view.tabs]);
	const shownTab =
		steps.shown === null ? null : (view.tabs.find((tab) => tab.id === steps.shown?.tabId) ?? null);
	const onShownTab = (step: (tab: ChatTab) => Promise<void>) => () => {
		if (shownTab !== null) {
			void step(shownTab);
		}
	};
	const tabCard = (tab: ChatTab) => (
		<MessageScrollerItem key={`tab-${tab.id}`}>
			<div data-enter={openedTabs.has(tab.id) ? undefined : 'rise'}>
				<BrowserTabCard
					tab={tab}
					pending={steps.pending?.tabId === tab.id ? steps.pending.step : null}
					busy={steps.pending !== null}
					error={steps.error?.tabId === tab.id ? steps.error.message : null}
					onOpen={() => steps.show(tab)}
					onGiveBack={() => void steps.giveBack(tab)}
					onSkip={() => void steps.skip(tab)}
				/>
			</div>
		</MessageScrollerItem>
	);

	useEffect(() => {
		const timer = setInterval(() => void readChat(), running ? BUSY_POLL_MS : IDLE_POLL_MS);
		return () => {
			clearInterval(timer);
		};
	}, [readChat, running]);

	// What was typed and not sent, as the chat opened: as this page left it, or as the server keeps
	// it. Read once: the chat read again later says nothing of what is being typed.
	const [opening] = useState(() => {
		const kept = loaded.draft ?? '';
		return {kept, text: recallDraft(personaId) ?? kept};
	});
	const draft = useChatDraft(org, personaId, opening.kept);

	// What this page had typed here that the server doesn't have yet, as it was left for another
	// chat a moment before its save landed, is saved again.
	const {typed} = draft;
	useEffect(() => {
		if (opening.text !== opening.kept) {
			typed(opening.text);
		}
	}, [typed, opening]);

	const onTyped = useCallback(
		(text: string) => rememberDraft(personaId, text),
		[rememberDraft, personaId],
	);
	const onWaiting = useCallback(
		(waiting: string) => onShownDraft({personaId, draft: waiting}),
		[onShownDraft, personaId],
	);

	// Sends what the person says, with the files placed among it, shown at once and taken away
	// again where the send fails, once `settle` has: what it failed with, or null.
	const send = async (
		message: string,
		files: ChatAttachment[],
		settle: () => Promise<void>,
	): Promise<string | null> => {
		if (isTrace(message, files)) {
			// Kept from the server: only a draft of it saved as it was typed is forgotten there.
			await settle();
			if (draft.saved !== '') {
				await saveDraft(org, personaId, '');
			}
			setTraces((before) => [...before, `trace-${crypto.randomUUID()}`]);
			return null;
		}
		const key = `sending-${crypto.randomUUID()}`;
		sending.start({
			id: key,
			kind: 'person',
			text: message,
			isError: false,
			at: new Date().toISOString(),
			attachments: files,
		});
		await settle();
		const posted = await postMessage(org, personaId, message, {
			attachments: files,
			fromInput: true,
		});
		if (posted.isErr()) {
			sending.failed(key);
			return describeApiError(posted.error);
		}
		sending.posted(key, posted.value.message.id);
		// What was said read the chat: it is unread no more in the lists.
		refreshUnread();
		await readChat();
		return null;
	};

	// What runs the persona, switched here by anyone who talks to it, from its next turn on, in
	// every member's chat with it.
	const model: ComposerModel = {
		chosen: {harness: view.persona.harness, chatModel: view.persona.chatModel},
		onSwitch: async (choice) => {
			const switched = await setPersonaModel(org, personaId, choice);
			if (switched.isErr()) {
				return describeApiError(switched.error);
			}
			await readChat();
			return null;
		},
	};

	// Where a file put in the input goes: up to the person's own drive, and into the input the
	// server keeps.
	const input = useMemo(
		(): AttachmentInput => ({
			upload: (file) => uploadAttachment(org, personaId, file),
			remove: (attachment) => void removeAttachment(org, personaId, attachment),
		}),
		[org, personaId],
	);

	// Its column as wide at most, and as far in from the edges, as the input under it.
	const column = 'page-column mx-auto max-w-3xl';
	// Nothing said in it yet, nor on its way, nor the agent at work.
	const empty =
		sending.entries.length === 0 &&
		traces.length === 0 &&
		!busy &&
		view.alerts === 0 &&
		view.tabs.length === 0;

	return (
		<>
			{empty && <NothingSaid persona={view.persona} />}
			<MessageScroller className={cn('min-h-0 flex-1', empty && 'hidden')}>
				<MessageScrollerViewport aria-label="Chat">
					<MessageScrollerContent className={cn('w-full gap-3 pt-6 pb-4', column)}>
						{sending.entries.map((message, index, entries) => {
							const key = sending.keyOf(message);
							return (
								<Fragment key={key}>
									{placed.before[index]?.map(tabCard)}
									<MessageScrollerItem scrollAnchor={sending.sentHere(message)}>
										{marksTime(entries[index - 1]?.at, message.at) && (
											<TimeMarker at={message.at} />
										)}
										<Said message={message} fresh={!opened.has(key)} />
									</MessageScrollerItem>
								</Fragment>
							);
						})}
						{placed.after.map(tabCard)}
						{traces.map((key) => (
							<MessageScrollerItem key={key} scrollAnchor>
								<ChatIdLine id={view.id} />
							</MessageScrollerItem>
						))}
						{busy && (
							<MessageScrollerItem>
								<div data-enter="fade">
									<WorkingLine />
								</div>
							</MessageScrollerItem>
						)}
						{view.alerts > 0 && (
							<MessageScrollerItem>
								<AlertsLine
									count={view.alerts}
									to={`/${org}/alerts?agent=${encodeURIComponent(personaId)}`}
								/>
							</MessageScrollerItem>
						)}
					</MessageScrollerContent>
				</MessageScrollerViewport>
				<MessageScrollerButton />
			</MessageScroller>
			<Composer
				persona={view.persona}
				harnesses={harnesses}
				model={model}
				label="Message"
				placeholder={
					empty ? `What should ${view.persona.name} do?` : `Message ${view.persona.name}`
				}
				input={input}
				keptFiles={loaded.draftAttachments}
				openingText={opening.text}
				kept={draft}
				onTyped={onTyped}
				onWaiting={onWaiting}
				managing={managing}
				focusRequested={focusRequested}
				onFocused={onFocused}
				onSend={send}
				className={column}
			/>
			<BrowserTabDialog
				org={org}
				connectionId={steps.shown?.connectionId ?? ''}
				open={steps.open}
				tab={shownTab}
				pending={steps.pending?.tabId === shownTab?.id ? (steps.pending?.step ?? null) : null}
				busy={steps.pending !== null}
				error={steps.error?.tabId === shownTab?.id ? (steps.error?.message ?? null) : null}
				onTake={onShownTab(steps.take)}
				onGiveBack={onShownTab(steps.giveBack)}
				onSkip={onShownTab(steps.skip)}
				onDone={onShownTab(steps.finish)}
				onCloseTab={onShownTab(steps.close)}
				onChanged={() => void readChat()}
				onClose={steps.hide}
			/>
		</>
	);
}
