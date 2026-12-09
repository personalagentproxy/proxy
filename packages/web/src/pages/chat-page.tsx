import type {ChatPersona, Persona} from '@proxy/contracts/harness';
import {PencilIcon, Trash2Icon} from 'lucide-react';
import {useCallback, useEffect, useRef, useState} from 'react';
import {Link, useLocation, useNavigate, useParams} from 'react-router';
import {createPersona, deletePersona, updatePersona} from '@/client/harness-client';
import {AddButton} from '@/components/add-button';
import {AppShell, PageTitle, PanelWaiting, TitleWaiting} from '@/components/app-shell';
import {ConfirmDialog} from '@/components/confirm-dialog';
import {LiveHead} from '@/components/head';
import {PersonaDialog} from '@/components/persona-dialog';
import {cn} from '@proxy/ui/lib/utils';
import {FROM_COMMAND_BAR} from '@/lib/command-bar';
import {useLastLoaded, useLoaded} from '@/hooks/use-loaded';
import {rememberedPersonaList} from '@/lib/persona-list';
import {useListMotion} from '@/hooks/use-list-motion';
import {useOrgSlug} from '@/hooks/use-org';
import {useReload} from '@/hooks/use-reload';
import {useUnread} from '@/hooks/use-unread';
import {rowDraftPreview} from '@/lib/chat-sidebar-preview';
import {formatAgo} from '@/lib/format';
import {describeFetchError} from '@/lib/loader-utils';
import {isDesktopApp} from '@/lib/desktop';
import {isShortcut} from '@/lib/platform';
import type {Shortcut} from '@/components/shortcut-hint';
import type {chatLoader} from '@/loaders';
import {Conversation, type ConversationContext} from '@/pages/chat-conversation';
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from '@proxy/ui/components/context-menu';

// A shortcut with N, as its button shows it: only in the desktop app, since a browser keeps
// Cmd+Shift+N for its own windows, and the page never hears it.
function windowShortcut(shortcut: Shortcut): Shortcut | undefined {
	return isDesktopApp() ? shortcut : undefined;
}

// The history state of a chat picked in the list of agents, which puts the caret in its input, as
// one picked in the command bar does (`FROM_COMMAND_BAR`).
const FROM_CHAT_LIST = 'chat-list';

type LastMessage = ChatPersona['lastMessage'];

// What a row shows under the name: the last thing said in the chat, the person's with "You:".
function subtitle(last: LastMessage): string {
	if (last === null) {
		return 'Nothing yet';
	}
	return last.kind === 'person' ? `You: ${last.text}` : last.text;
}

// The latest of what the page knows was said last, as the list has it and as the page shows it.
function latestOf(candidates: LastMessage[]): LastMessage {
	return candidates.reduce<LastMessage>((latest, candidate) => {
		if (candidate === null) {
			return latest;
		}
		if (latest === null || Date.parse(candidate.at) > Date.parse(latest.at)) {
			return candidate;
		}
		return latest;
	}, null);
}

// When the persona was last active: the last thing said, or its making before anything was.
function lastActive(persona: ChatPersona, last: LastMessage): number {
	return Date.parse(last?.at ?? persona.createdAt);
}

// The open chat as the page shows it, fresher than the list: what was said last in it, and what is
// typed in it.
type ShownSaid = {personaId: string; last: LastMessage};
type ShownDraft = {personaId: string; draft: string};
type Shown = {personaId: string; last: LastMessage; draft: string};

// The personas the person sees, their own and General, in the sidebar, each with its head, its
// name and the last thing said between it and the person, marked where the person hasn't seen it,
// or what they typed and haven't sent, the open one's as it is typed, the open one lit, each head
// watching the pointer while it is over that agent's row. The one last active is on top, the open
// one by what the page shows of it, so what the person just said moves it up at once. It stays as
// it is from one chat to the next: the one in the address is lit at once, while it loads. A row
// that comes, goes or changes places moves there (`useListMotion`): an agent made, deleted or
// moved up by what was said. At the column's foot, below the agents however many, the button that
// makes a new agent.
function PersonaList({
	personas,
	current,
	shown,
	recallDraft,
	error,
	onNew,
	onEdit,
	onDelete,
}: {
	personas: ChatPersona[];
	current: string;
	shown: Shown | null;
	recallDraft: (personaId: string) => string | null;
	// What deleting an agent failed with, said over the list.
	error: string | null;
	onNew: () => void;
	onEdit: (persona: ChatPersona) => void;
	onDelete: (persona: ChatPersona) => void;
}) {
	const org = useOrgSlug();
	const unread = useUnread();
	const [hovered, setHovered] = useState<string | null>(null);
	const list = useListMotion<HTMLDivElement>();
	// Whether the persona's last answer in its chat is one the person hasn't seen, at work or not,
	// but in the chat open, where it shows.
	const isUnread = (persona: ChatPersona) =>
		persona.id !== current && unread.unreadIds.has(persona.id);
	const rows = personas
		.map((persona) => {
			const open = shown?.personaId === persona.id ? shown : null;
			return {
				persona,
				last: open ? latestOf([persona.lastMessage, open.last]) : persona.lastMessage,
				draft: rowDraftPreview(
					current,
					persona.id,
					open ? open.draft : (recallDraft(persona.id) ?? persona.draft),
				),
			};
		})
		.toSorted((a, b) => lastActive(b.persona, b.last) - lastActive(a.persona, a.last));
	return (
		<div className="flex h-full min-h-0 flex-col">
			{/* Right under the sidebar's way back up, as close as the rows are to each other. */}
			<div
				ref={list}
				className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-0.5 pb-2"
			>
				{error !== null && <p className="px-2 pb-2 text-sm text-destructive">{error}</p>}
				{personas.length === 0 && (
					<span className="px-2 py-1.5 text-sm text-muted-foreground">No agents yet.</span>
				)}
				<ul className="flex flex-col gap-0.5">
					{rows.map(({persona, last, draft}) => {
						const fresh = isUnread(persona);
						const lit = persona.id === current;
						const row = (
							<Link
								to={`/${org}/chat/${persona.id}`}
								// Picked here, the chat puts the caret in its input.
								state={FROM_CHAT_LIST}
								aria-current={lit ? 'page' : undefined}
								className={cn(
									'flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
									lit && 'bg-sidebar-accent text-sidebar-accent-foreground',
								)}
							>
								<LiveHead
									look={persona.look}
									color={persona.color}
									size={40}
									watching={hovered === persona.id}
									tracking="head"
								/>
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="flex items-baseline gap-2">
										<span className="min-w-0 flex-1 truncate text-sm font-medium">
											{persona.name}
										</span>
										{last && (
											<span className="shrink-0 text-xs text-muted-foreground">
												{formatAgo(last.at)}
											</span>
										)}
									</span>
									<span className="flex items-center gap-2">
										<span
											className={cn(
												'min-w-0 flex-1 truncate text-xs',
												fresh ? 'font-medium' : 'text-muted-foreground',
											)}
										>
											{draft === null ? (
												subtitle(last)
											) : (
												<>
													<span className="font-medium text-foreground">Draft:</span> {draft}
												</>
											)}
										</span>
										{fresh && (
											<span
												role="status"
												aria-label="Unread"
												className="size-2 shrink-0 rounded-full bg-primary"
											/>
										)}
									</span>
								</span>
							</Link>
						);
						return (
							<li
								key={persona.id}
								data-row={persona.id}
								onPointerEnter={() => setHovered(persona.id)}
								onPointerLeave={() => setHovered(null)}
							>
								{persona.mayChange ? (
									<ContextMenu>
										<ContextMenuTrigger render={<div />}>{row}</ContextMenuTrigger>
										<ContextMenuContent>
											<ContextMenuItem onClick={() => onEdit(persona)}>
												<PencilIcon />
												Edit
											</ContextMenuItem>
											<ContextMenuItem variant="destructive" onClick={() => onDelete(persona)}>
												<Trash2Icon />
												Delete
											</ContextMenuItem>
										</ContextMenuContent>
									</ContextMenu>
								) : (
									row
								)}
							</li>
						);
					})}
				</ul>
			</div>
			<div className="flex shrink-0 p-2">
				<AddButton
					label="New agent"
					shortcut={windowShortcut({letter: 'n', shift: true})}
					variant="ghost"
					onClick={onNew}
					className="w-full"
				/>
			</div>
		</div>
	);
}

// The page: the organization's agents in the sidebar, beside the person's chat with the one in its
// address (pages/chat-conversation.tsx). The list of agents is the frame's, so moving to another
// chat shows it at once, lit in the list and named in the header, while it loads; the chat is
// started over as the agent in the address changes, so what one showed never lingers on another.
export function ChatPage() {
	const org = useOrgSlug();
	const navigate = useNavigate();
	const reload = useReload();
	const {id: current = ''} = useParams();
	// The agents as last listed, with each chat as it loads; until the first has, as the list last
	// came anywhere (lib/persona-list.ts), so they are there as the page opens.
	const listed = useLastLoaded<typeof chatLoader>();
	const list = listed.answer ?? rememberedPersonaList(org);
	const personas = list?.personas ?? null;
	const name = personas?.find((candidate) => candidate.id === current)?.name;
	const [shownSaid, setShownSaid] = useState<ShownSaid | null>(null);
	const [shownDraft, setShownDraft] = useState<ShownDraft | null>(null);
	// The agent dialog: making a new one, or changing the selected one; closed as null.
	const [editing, setEditing] = useState<'new' | ChatPersona | null>(null);
	const [deleting, setDeleting] = useState<ChatPersona | null>(null);
	const [error, setError] = useState<string | null>(null);
	// A chat picked in its list or in the command bar puts the caret in its input. Nothing takes the
	// focus on an ordinary page load, so it does not open a phone's keyboard just because the Chat
	// page was visited.
	const location = useLocation();
	const [arrival, setArrival] = useState<string | null>(null);
	const [focusAt, setFocusAt] = useState<string | null>(null);
	if (arrival !== location.key) {
		setArrival(location.key);
		if (location.state === FROM_COMMAND_BAR || location.state === FROM_CHAT_LIST) {
			setFocusAt(location.key);
		}
	}
	const focused = useCallback(() => setFocusAt(null), []);
	// What was typed in each chat while the page was open, fresher than the list, which is read as
	// another opens, perhaps before the save of what was typed in the last has landed.
	const drafts = useRef(new Map<string, string>());
	const recallDraft = useCallback((personaId: string) => drafts.current.get(personaId) ?? null, []);
	const rememberDraft = useCallback((personaId: string, text: string) => {
		drafts.current.set(personaId, text);
	}, []);

	// Saves the dialog's persona: a new one, opened; or the selected one, renamed or refaced.
	const savePersona = async (persona: Persona): Promise<string | null> => {
		if (editing === null) {
			return 'This agent is no longer being edited.';
		}
		if (editing === 'new') {
			const made = await createPersona(org, persona);
			if (made.isErr()) {
				return describeFetchError(made.error);
			}
			void navigate(`/${org}/chat/${made.value.persona.id}`);
			return null;
		}
		const changed = await updatePersona(org, editing.id, persona);
		if (changed.isErr()) {
			return describeFetchError(changed.error);
		}
		await reload();
		return null;
	};

	// Deletes a persona with the chats with it: the person's, and for one every member sees,
	// everyone's. If it was open, opens whichever is first; otherwise refreshes the list around the
	// chat that stays open.
	const removePersona = async (persona: ChatPersona) => {
		const removed = await deletePersona(org, persona.id);
		if (removed.isErr()) {
			setError(describeFetchError(removed.error));
			return;
		}
		setError(null);
		if (persona.id === current) {
			void navigate(`/${org}/chat`);
			return;
		}
		await reload();
	};

	// The list is read with the page: when a chat's last answer changes, as the provider asks every
	// so often, the list is read again, so a row marked unread in it shows what came rather than
	// what was said before it.
	const {answers} = useUnread();
	const answered =
		answers === null
			? null
			: answers
					.map((one) => `${one.personaId}:${one.answer.id}`)
					.toSorted()
					.join(' ');
	const listedAnswers = useRef(answered);
	useEffect(() => {
		if (answered === null || listedAnswers.current === answered) {
			return;
		}
		const before = listedAnswers.current;
		listedAnswers.current = answered;
		if (before === null) {
			return;
		}
		void reload();
	}, [answered, reload]);

	// The open chat in the list as the page shows it, fresher than the list while the list is the
	// one loaded with it: what was said last in it, and what is typed.
	const shown: Shown | null =
		listed.answer !== null && shownDraft?.personaId === current
			? {
					personaId: current,
					last: shownSaid?.personaId === current ? shownSaid.last : null,
					draft: shownDraft.draft,
				}
			: null;

	const managing = editing !== null || deleting !== null;
	// Cmd+Shift+N on a Mac, Ctrl+Shift+N elsewhere, makes a new agent from anywhere on the page; but
	// not under a dialog.
	useEffect(() => {
		if (managing) {
			return;
		}
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.repeat || event.defaultPrevented) {
				return;
			}
			if (isShortcut(event, 'n', true)) {
				event.preventDefault();
				setEditing('new');
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [managing]);

	const title = () => {
		if (name !== undefined) {
			return <PageTitle>{name}</PageTitle>;
		}
		// A chat not in the list once it has loaded, as one that could not be.
		return listed.pending ? <TitleWaiting /> : <PageTitle>Chat</PageTitle>;
	};

	const panel = () => {
		if (personas === null) {
			return listed.pending ? <PanelWaiting /> : null;
		}
		return (
			<PersonaList
				personas={personas}
				current={current}
				shown={shown}
				recallDraft={recallDraft}
				error={error}
				onNew={() => setEditing('new')}
				onEdit={setEditing}
				onDelete={setDeleting}
			/>
		);
	};

	return (
		<>
			<AppShell
				title={title()}
				panel={panel()}
				panelLabel="Chat"
				scroll="inside"
				waiting={
					<div role="status" aria-label="Loading">
						<PanelWaiting />
					</div>
				}
				contentKey={current}
			>
				<OpenChat
					managing={managing}
					recallDraft={recallDraft}
					rememberDraft={rememberDraft}
					onShownSaid={setShownSaid}
					onShownDraft={setShownDraft}
					focusRequested={focusAt !== null && focusAt === location.key}
					onFocused={focused}
				/>
			</AppShell>
			{editing !== null && (
				<PersonaDialog
					key={editing === 'new' ? 'new' : editing.id}
					open
					initial={
						editing === 'new'
							? null
							: {
									name: editing.name,
									look: editing.look,
									color: editing.color,
								}
					}
					onClose={() => setEditing(null)}
					onSave={savePersona}
					onDelete={
						editing !== 'new'
							? async () => {
									setDeleting(editing);
									return null;
								}
							: undefined
					}
				/>
			)}
			<ConfirmDialog
				open={deleting !== null}
				title={deleting ? `Delete ${deleting.name}?` : ''}
				description={
					deleting
						? `This deletes ${deleting.name} and ${deleting.shared ? "every member's" : 'your'} chat with it. This cannot be undone.`
						: ''
				}
				confirmLabel="Delete"
				destructive
				onClose={() => setDeleting(null)}
				onConfirm={() => {
					if (!deleting) {
						return;
					}
					void removePersona(deleting);
				}}
			/>
		</>
	);
}

// The chat the address names, once loaded: started over when the address names another agent.
function OpenChat(context: Omit<ConversationContext, 'harnesses'>) {
	const {chat, harnesses} = useLoaded<typeof chatLoader>();
	return <Conversation key={chat.persona.id} loaded={chat} harnesses={harnesses} {...context} />;
}
