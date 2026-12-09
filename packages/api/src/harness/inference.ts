import {Err, type Result} from 'ts-results-es';

import type {HarnessBackend, HarnessEvent} from '@proxy/backends/harness/backend';
import {ApiErr, type ApiError, Do, requirePresent, semaphore, type Semaphore} from '@proxy/utils';
import {CALL_INTERRUPTED, type HarnessSession, OUTCOME_UNKNOWN, pendingToolCalls, type ToolCall} from '@proxy/utils/harness';
import type {EntryAttachment} from '@proxy/utils/harness-context';
import type {SignedInAgent} from '@proxy/db/agent';
import type {AssistantTurn, EntryRow, JobRow, NewTurnEntry, RanOn, SubAgentRow, ThreadRow, ThreadSession} from '@proxy/db/harness';

import {chosenFor, type ClaudeCredentials, type HarnessChoice, type Harnesses, harnessFor, needsCredential, offeredTo, RECONNECT_CLAUDE} from '../backends/harness';
import {agentInstructions, SCRIPT_TOOL} from '../mcp/tools';
import {chatFolder} from '../native/files/names';
import {log, serializeError} from '../observability/log';
import {alertsParagraph} from './alerts';
import {picturesOf, withAttached} from './attachments';
import {afterAnswer, isSubAgent, jobLost, planCalls, subAgentModels} from './chat-rules';
import type {HarnessStore} from './store';
import {type Delivered, type ToolSurfaceStore, toolSurfaceFor} from './tool-surface';

/**
 * An inference job: the model, run once on a chat's log, or a sub-agent's, which is ready for it,
 * every call answered, and changes under it only by what the job itself writes (db/harness). The
 * model's turn is the harness's (@proxy/backends/harness), chosen for the chat among those the
 * server has (backends/harness.ts): this builds the system prompt and the tools, gives the harness the
 * log, and takes back what the model did as events, writing the log as they come. A summary is
 * written as the harness compacts the log. A harness that runs its tools itself answers each call
 * with a `tool_result`: what the model said at the step, with its calls, goes in the log as an
 * assistant entry then, the result after it, so the log reads in order and a worker that dies
 * mid-turn leaves what was done; the first such entry carries the system prompt. What is left as
 * the turn is done, the model's last words and the calls it left open, goes in with the job's
 * end, each open call planned (chat-rules.ts planCall): a tool job, due now or, for a sleep,
 * when the sleep ends; or an answer at once, which is what starting a sub-agent and messaging one
 * get, and a call with arguments that are no good. An answer with no calls ends the chat's turn, its task
 * finished, and tells nobody else: the member reads it in the chat. A harness that keeps a
 * session between turns leaves it on the chat then, with its id, and is given it back only while
 * the chat's turns are its: a chat whose persona moved to another harness starts there without
 * one, on the log. A turn that failed and is worth trying again, the model
 * out of reach, is tried again a few times, then the person is told; a credential the model turned
 * down is noted on the member's account, for the Account page to say so, and the person is told to
 * connect again; a member's account at its plan's limit is told them, with when it resets, and
 * not tried again; any other failure fails the job, which tells them too (chat-rules.ts
 * failureNote). A turn runs for minutes on a harness that takes many steps, so what is timed
 * within it, a sleep, an alert, a retry, is timed by the clock as it is then, not as the job
 * began. What the model's provider says of the member's plan as a turn on their credential runs is
 * kept on their account too, for the card, as best it can be: a failure to keep it is logged, and
 * the turn goes on. An answer of nothing, no words and no calls, is written as that said: the
 * person would otherwise see nothing, and the model refuses a log with an empty turn in it; but
 * one to an alert or a sub-agent's message that came, rather than to the person, may pass in
 * silence. The harness and the
 * model are the persona's, as they are at each turn, a sub-agent's model the one it was started on
 * where it was given one, and each answer is written
 * with the two it ran on, and with the files it shows the person, pictures among its words that
 * link to files the agent may read, each at the version it holds then (native/files/chat.ts), as
 * best they can be read: one that can't is left a link, and the answer is written all the same.
 * The answer is written with the system prompt the model was sent, which is built from the login's
 * grants as they are then, the chat's sub-agents, and the alerts set in the chat, by id, so it can cancel one, so that
 * what the model read can be told later; the rest of the request is rebuilt from the log. A wake
 * job, the wake-up after a sleep the harness answered itself, is run the same way, the harness
 * told it was woken. Without a harness for the chat, as a server without an OpenRouter key has
 * none, the person is told so.
 *
 * A turn tried again, the worker that ran it before having died, may find the log's last answer
 * with calls still open: a harness that runs its tools itself wrote the step and died before the
 * result. Each is closed first, with a result saying so, a script's that its outcome is unknown,
 * and the harness runs on the log so closed. A chat on a harness that leaves its calls open
 * never has any here: its inference job is queued only once every call is answered, and it
 * writes its answer only as the job ends, so a job of its that is tried again finds the log as
 * the first attempt did.
 */

/** What an inference job needs of the store: the chat and its log, the writes of a turn, and what running a call inline needs. */
export type InferenceStore = Pick<
	HarnessStore,
	| 'getJobThread'
	| 'getThreadAgent'
	| 'getThreadModel'
	| 'getPersonaName'
	| 'listEntries'
	| 'listAttachments'
	| 'listChatAlerts'
	| 'listSubAgents'
	| 'finishJob'
	| 'requeueJob'
	| 'appendSummary'
	| 'appendTurnEntries'
	| 'completeInference'
> &
	ToolSurfaceStore;

// How a chat's agent is to go about it: one ongoing conversation with the person, whose messages
// come into it, every piece of work handed to a sub-agent, as it can't reach their accounts
// itself, and answered there as though it did the work.
const CHAT_FLOW =
	'You are talking with the person in their chat with you on Personal Agent Proxy’s Chat page: one ongoing conversation, where their messages, the alerts you set and what your sub-agents say come in. You can’t reach their accounts yourself: sub-agents do all the work for you, each with your access, so the pap calls these instructions name go in a sub-agent’s brief, with everything it needs from the conversation, such as the ids of the files the person attached. Start a new sub-agent for each new request from the person, one for the whole request even across accounts, and several only for separate, sizeable parts that can run side by side. Message one already started only when what the person says is about its work: a follow-up on what it found, an answer to its question, an update, or a change to what it is doing. Where create_subagent offers a model, give each the weakest that does its part well. While sub-agents work, tell the person in a few words what you are looking into and end your turn: what each says comes to you as a message, which wakes you. Never mention sub-agents, briefs or messages: to the person, you do the work. Answer in short Markdown: sentences, a list or table where clearer, no headings. Pass on what was found with the names, ids, dates and numbers that matter, and what couldn’t be done. When a sub-agent’s message needs no word to the person yet, as while others are still at work, answer with nothing. To show the person a picture, such as a chart or a screenshot, have it put in a drive and write it as a Markdown image of its Link: ![what it shows](Link); a picture anywhere else is shown as a link only. For something at a time, or something new in their accounts, set an alert rather than a sub-agent: it comes back to this chat, where you hand what it calls for to a sub-agent. When an alert comes and there is nothing worth telling the person, you may answer with nothing. Don’t mention summaries of the conversation.';

// How a sub-agent is to go about it: a brief, its tools, and messages to and from the chat's agent
// it works for, which alone reads what it says.
const SUB_AGENT_FLOW =
	'You are a sub-agent of the agent of a chat on Personal Agent Proxy’s Chat page, working on one part of its work. Your brief and later messages come from that agent; the person doesn’t see what you say. Work in scripts; check pap.tools before using a tool you haven’t used. Your task is kept for you. To ask something you can’t go on without, answer with the question and no tool call. An answer without a tool call goes to the agent and stops you: say what you did and found, with the names, ids, dates and numbers that matter, and what you couldn’t do. A later message takes you up again with this log.';

// A sub-agent as the roster has it: its id, its title, and what it is up to.
function rosterLine(subAgent: SubAgentRow): string {
	const doing = subAgent.state.kind === 'working' ? 'at work' : subAgent.state.kind === 'asleep' ? `asleep until ${subAgent.state.until.toISOString()}` : 'stopped';
	return `- ${subAgent.id}: “${subAgent.title ?? ''}”, ${doing}`;
}

// How many of the sub-agents that have stopped the roster lists, the latest: a long chat starts
// more than its prompt should carry, and those at work or asleep are listed whatever their number.
const MAX_STOPPED_LISTED = 10;

// The chat's sub-agents, for its system prompt: what it has started, by id, and what each is
// doing now, which a summary of the log might have lost; of those that have stopped, the latest,
// with how many older ones there are.
function roster(subAgents: SubAgentRow[]): string {
	if (subAgents.length === 0) {
		return 'You have no sub-agents yet.';
	}
	const stopped = subAgents.filter((subAgent) => subAgent.state.kind === 'stopped');
	const unlisted = new Set(stopped.slice(0, -MAX_STOPPED_LISTED).map((subAgent) => subAgent.id));
	const listed = subAgents.filter((subAgent) => !unlisted.has(subAgent.id)).map(rosterLine);
	const older = unlisted.size === 0 ? [] : [`- ${unlisted.size} older stopped ones, not listed`];
	return `Your sub-agents:\n${[...older, ...listed].join('\n')}`;
}

// The person's time zone as the agent is told it, or that it isn't known.
function timeZoneLine(timeZone: string | null): string {
	if (timeZone === null) {
		return 'The person’s time zone isn’t known; a repeating alert keeps to UTC.';
	}
	return `The person’s time zone is ${timeZone}.`;
}

// How often a model that can't be reached is tried, and how long to wait between tries.
const MAX_MODEL_ATTEMPTS = 3;
const RETRY_MS = 5_000;

const UNREACHABLE = 'The model could not be reached. Say something to try again.';

// What the person is told where the model's provider takes no more from their account for now:
// that the limit is reached, and when it resets, where the provider said.
function limitReached(resetsAt: Date | null): string {
	const resets = resetsAt === null ? '' : `, which resets at ${resetsAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
	return `Your Claude account has reached its limit for now${resets}. Say something to try again after that.`;
}
const NOTHING = 'I had nothing to say to that. Say something to go on.';

// What the turn came to: what the model said last, the files it showed there and the calls it made then, those it left open
// among all it made, whether the turn wrote to the log as it went, what it cost, the system prompt
// sent and the session the harness kept; or a failure, with whether the turn is worth trying again
// as it is, and, where it is the member's account at its limit, when that resets.
type TurnOutcome =
	| {
			kind: 'done';
			text: string;
			attachments: EntryAttachment[];
			toolCalls: ToolCall[];
			open: ToolCall[];
			wroteInline: boolean;
			inputTokens: number;
			outputTokens: number;
			system: string;
			session: HarnessSession;
	  }
	| {kind: 'failed'; error: ApiError; retry: boolean; limitReached?: {resetsAt: Date | null}};

// The answer as it goes in the log: an answer of nothing says so, but for one to an alert or a
// sub-agent's message that came rather than to the person, which the agent may let pass in silence; the page shows no answer
// without words, and the model doesn't read it again.
function said(entries: EntryRow[], turn: {text: string; toolCalls: ToolCall[]}): string {
	if (turn.text.trim() !== '' || turn.toolCalls.length > 0) {
		return turn.text;
	}
	if (entries.findLast((entry) => entry.kind === 'person' || entry.kind === 'event')?.kind === 'event') {
		return '';
	}
	return NOTHING;
}

// Answers the person with `text` alone, as the model would, when the model can't be run: no
// prompt was built, and the chat's turn ends with it. A job no longer the worker's is a
// conflict.
function answerWith(store: InferenceStore, job: JobRow, workerId: string, text: string): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const turn: AssistantTurn = {text, toolCalls: [], inputTokens: 0, outputTokens: 0, system: null};
		if (!$(await store.completeInference(job.id, workerId, job.threadId, turn, afterAnswer(turn, {})))) {
			return $(Err(jobLost()));
		}
	});
}

// Why the model couldn't be reached, for the job's record.
function unreachable(failure: ApiError): string {
	const cause = 'cause' in failure ? failure.cause : null;
	return `The model could not be reached${cause instanceof Error ? `: ${cause.message}` : ''}`;
}

// The system prompt: the instructions any agent with the login gets, for the agent as it acts in
// the chat, as the member whose chat it is, how to go about it there, its sub-agents, and the
// alerts set in the chat. What the agent makes goes beside what the person attached, in the
// persona's folder.
function systemPrompt(store: InferenceStore, thread: ThreadRow, signedIn: SignedInAgent, now: Date): Promise<Result<string, ApiError>> {
	return Do(async ($) => {
		const persona = $(await store.getPersonaName(thread));
		const folder = persona === null ? undefined : chatFolder(persona);
		if (isSubAgent(thread)) {
			const instructions = $(await agentInstructions(signedIn, SUB_AGENT_FLOW, folder));
			return [instructions, `The time now is ${now.toISOString()}.`].join('\n\n');
		}
		const instructions = $(await agentInstructions(signedIn, CHAT_FLOW, folder));
		const subAgents = roster($(await store.listSubAgents(thread.id, now)));
		const alerts = alertsParagraph($(await store.listChatAlerts(thread.id)));
		const timeZone = $(await store.getUserTimeZone(thread.userId));
		return [instructions, subAgents, alerts, `The time now is ${now.toISOString()}. ${timeZoneLine(timeZone)}`].join('\n\n');
	});
}

/** What a turn's `usage` event is given to: what the provider said of the member's plan. */
type UsageSink = (usage: Extract<HarnessEvent, {kind: 'usage'}>) => Promise<void>;

/** The files an answer shows the person, as best they can be read: none where they can't. */
type Pin = (text: string) => Promise<EntryAttachment[]>;

const PINS_NOTHING: Pin = async () => [];

// The files the chat's answers show the person, read as the agent acts for them. What can't be
// read is logged, and the answer goes without them: the model has answered, and a turn run again
// for a picture would answer anew.
function pinFor(harnesses: Harnesses, thread: ThreadRow, signedIn: SignedInAgent): Pin {
	const {pinned} = harnesses;
	if (pinned === undefined) {
		return PINS_NOTHING;
	}
	return async (text) => {
		const read = await pinned(signedIn, text);
		if (read.isErr()) {
			log.warn('The files an answer shows could not be kept with it, and are left links', {threadId: thread.id, ...serializeError('cause' in read.error ? read.error.cause : read.error)});
			return [];
		}
		return read.value;
	};
}

// What the harness did, from its events, written as it goes, every write fenced by the lease: a
// summary as it comes; the answer's words, each piece after the last, and its calls kept as the
// step under way, which a result the harness answered a call with ends, the step written as an
// assistant entry, with the harness and the model it ran on and the files its words show (`pin`),
// and the result after it, the first step with the system prompt; what is left when `done` comes
// is the turn's last step, given back with what the turn cost, the session kept and the calls
// still open. What the provider said of the plan goes to `onUsage`. What came into the chat that
// the model was given beside a call's answer, by id in `delivered`, goes in the log after that
// result. A result for a call the turn didn't make, or
// answered already, and a turn that ends without `done` or `failed`, are failures of the harness.
function consume(
	store: InferenceStore,
	job: JobRow,
	workerId: string,
	sent: {system: string; ranOn: RanOn},
	events: AsyncIterable<HarnessEvent>,
	onUsage: UsageSink,
	pin: Pin,
	delivered: Delivered,
): Promise<Result<TurnOutcome, ApiError>> {
	return Do(async ($) => {
		let pieces: string[] = [];
		let toolCalls: ToolCall[] = [];
		const open = new Map<string, ToolCall>();
		let wroteInline = false;
		for await (const event of events) {
			if (event.kind === 'usage') {
				await onUsage(event);
				continue;
			}
			if (event.kind === 'summary') {
				const written = $(await store.appendSummary(job.id, workerId, job.threadId, {text: event.text, inputTokens: event.inputTokens, outputTokens: event.outputTokens}, event.coversSeq));
				if (!written) {
					return $(Err(jobLost()));
				}
				continue;
			}
			if (event.kind === 'text') {
				pieces.push(event.text);
				continue;
			}
			if (event.kind === 'tool_call') {
				const call = {id: event.id, name: event.name, arguments: event.arguments};
				toolCalls.push(call);
				open.set(call.id, call);
				continue;
			}
			if (event.kind === 'tool_result') {
				if (!open.delete(event.callId)) {
					return $(Err(ApiErr.internalError(new Error(`The harness answered the call ${event.callId}, which the turn did not make, or answered already`))));
				}
				const text = pieces.join('\n\n');
				const attachments = await pin(text);
				const step: NewTurnEntry[] =
					pieces.length === 0 && toolCalls.length === 0
						? []
						: [{kind: 'assistant', text, toolCalls, ranOn: sent.ranOn, ...(wroteInline ? {} : {system: sent.system}), ...(attachments.length === 0 ? {} : {attachments})}];
				const given = delivered.get(event.callId);
				const result: NewTurnEntry = {kind: 'tool_result', callId: event.callId, text: event.text, isError: event.isError, ...(given === undefined ? {} : {delivered: given})};
				if (!$(await store.appendTurnEntries(job.id, workerId, job.threadId, [...step, result]))) {
					return $(Err(jobLost()));
				}
				wroteInline = true;
				pieces = [];
				toolCalls = [];
				continue;
			}
			if (event.kind === 'failed') {
				return {kind: 'failed', error: event.error, retry: event.retry, ...(event.limitReached ? {limitReached: event.limitReached} : {})};
			}
			const text = pieces.join('\n\n');
			return {
				kind: 'done',
				text,
				attachments: await pin(text),
				toolCalls,
				open: [...open.values()],
				wroteInline,
				inputTokens: event.inputTokens,
				outputTokens: event.outputTokens,
				system: event.system,
				session: event.session,
			};
		}
		return $(Err(ApiErr.internalError(new Error('The harness ended the turn without saying how'))));
	});
}

// The cap on the turns of each harness under way in this process, where the harness has one,
// made as the harness is first run.
const limits = new WeakMap<HarnessBackend, Semaphore>();

// Runs `work`, a turn of the harness, within the harness's cap on turns at once, where it has one.
// The worker claims no more turns for a capped harness than its cap (worker.ts), so a turn seldom
// waits here, holding a job the worker has room for nothing else in the meantime: only one whose
// member connected their account between the claim and the turn. The cap holds either way.
function limited<T>(harness: HarnessBackend, work: () => Promise<T>): Promise<T> {
	if (harness.maxConcurrentTurns === undefined) {
		return work();
	}
	const limit = limits.get(harness) ?? semaphore(harness.maxConcurrentTurns);
	limits.set(harness, limit);
	return limit.run(work);
}

// Where what the provider said of the member's plan goes: their account, where the turn runs on
// their credential, as best it can be kept; nowhere on the server's key, which has no plan of
// theirs to speak of.
function usageSink(credentials: ClaudeCredentials, choice: HarnessChoice, thread: ThreadRow, clock: () => Date): UsageSink {
	if (choice.auth === null) {
		return async () => {};
	}
	return async (usage) => {
		const kept = await credentials.recordUsage(thread.userId, {...(usage.fiveHour ? {fiveHour: usage.fiveHour} : {}), ...(usage.sevenDay ? {sevenDay: usage.sevenDay} : {}), readAt: clock()});
		if (kept.isErr()) {
			log.warn('What the model’s provider said of the member’s plan could not be kept', {userId: thread.userId, ...serializeError(kept.error)});
		}
	};
}

// The harness's turn on the log, with the system prompt built for it as the turn starts, within
// the harness's cap, and the credential the harness was chosen with, if any. The session is the
// chat's where the harness is the one that kept it, and none where the chat's last turn was
// another's. The signal is never aborted: stopping the worker lets the turns under way finish, as
// it always has.
function askOnLog(
	store: InferenceStore,
	harnesses: Harnesses,
	choice: HarnessChoice & {harness: HarnessBackend},
	job: JobRow,
	workerId: string,
	thread: ThreadRow,
	entries: EntryRow[],
	woken: boolean,
	clock: () => Date,
): Promise<Result<TurnOutcome, ApiError>> {
	return limited(choice.harness, () =>
		Do(async ($) => {
			const {credentials, picture} = harnesses;
			const now = clock();
			const signedIn = $(requirePresent($(await store.getThreadAgent(thread)), ApiErr.notFound('agent', thread.agentId)));
			const system = $(await systemPrompt(store, thread, signedIn, now));
			// What the person attached is read with what they said.
			const attached = $(await store.listAttachments(thread.id));
			// A model that sees pictures is given those of the person's last turns beside their words.
			const sees = choice.harness.models.some((model) => model.id === choice.model && model.images === true);
			const pictures = picture !== undefined && sees && attached.length > 0 ? $(await picturesOf(entries, attached, picture)) : [];
			// What came into the chat that a call's answer carried, for its result to place in the log.
			const delivered: Delivered = new Map();
			return $(
				await consume(
					store,
					job,
					workerId,
					{system, ranOn: {harness: choice.harness.id, model: choice.model}},
					choice.harness.turn({
						thread: {id: thread.id},
						job: job.id,
						...(choice.auth === null ? {} : {auth: choice.auth}),
						session: thread.harness === choice.harness.id ? thread.harnessSession : null,
						entries: withAttached(entries, attached, pictures),
						woken,
						system,
						tools: toolSurfaceFor(store, thread, job, workerId, clock, delivered, subAgentModels(choice.harness.models, choice.model)),
						model: choice.model,
						signal: new AbortController().signal,
					}),
					usageSink(credentials, choice, thread, clock),
					pinFor(harnesses, thread, signedIn),
					delivered,
				),
			);
		}),
	);
}

// Writes what the turn ended with: its last step, said, and what follows it, each open call as
// planned; a last step without calls ends the chat's turn. A turn that wrote to the log as it
// went and has nothing left, as one ends that answered a sleep, writes no entry more. The session
// goes on the chat where the harness kept one, or the chat records a harness already, whose
// session is then no longer the chat's, so a harness that keeps nothing writes nothing on a chat
// that has nothing there.
function writeBack(
	store: InferenceStore,
	job: JobRow,
	workerId: string,
	thread: ThreadRow,
	entries: EntryRow[],
	choice: HarnessChoice & {harness: HarnessBackend},
	outcome: Extract<TurnOutcome, {kind: 'done'}>,
	now: Date,
): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const {harness} = choice;
		const session: ThreadSession | undefined = outcome.session !== null || thread.harness !== null ? {harness: harness.id, session: outcome.session} : undefined;
		const plans = planCalls(thread, outcome.open, now, subAgentModels(harness.models, choice.model));
		const nothingLeft = outcome.wroteInline && outcome.text.trim() === '' && outcome.toolCalls.length === 0;
		const turn: AssistantTurn | null = nothingLeft
			? null
			: {
					text: said(entries, outcome),
					...(outcome.attachments.length === 0 ? {} : {attachments: outcome.attachments}),
					toolCalls: outcome.toolCalls,
					inputTokens: outcome.inputTokens,
					outputTokens: outcome.outputTokens,
					system: outcome.system,
					ranOn: {harness: harness.id, model: choice.model},
				};
		const after = turn === null ? {plans} : afterAnswer(turn, plans);
		if (!$(await store.completeInference(job.id, workerId, job.threadId, turn, after, ...(session === undefined ? [] : [session])))) {
			return $(Err(jobLost()));
		}
	});
}

// Closes the calls the log's last answer left open, from a previous attempt of the job that died
// before answering them: each with a result saying so, a script's that its outcome is unknown.
function closeOpenCalls(store: InferenceStore, job: JobRow, workerId: string, thread: ThreadRow, open: ToolCall[]): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const results: NewTurnEntry[] = open.map((call) => ({kind: 'tool_result', callId: call.id, text: call.name === SCRIPT_TOOL ? OUTCOME_UNKNOWN : CALL_INTERRUPTED, isError: true}));
		if (!$(await store.appendTurnEntries(job.id, workerId, thread.id, results))) {
			return $(Err(jobLost()));
		}
	});
}

// The log, ready for the model: as it is, or, where the last answer's calls are open, with each
// closed (module comment) and read again.
function readyLog(store: InferenceStore, job: JobRow, workerId: string, thread: ThreadRow): Promise<Result<EntryRow[], ApiError>> {
	return Do(async ($) => {
		const entries = $(await store.listEntries(thread.id));
		const open = pendingToolCalls(entries);
		if (open.length === 0) {
			return entries;
		}
		log.warn('A turn tried again found calls left open, and closed them', {jobId: job.id, attempt: job.attempts, calls: open.map((call) => call.name)});
		$(await closeOpenCalls(store, job, workerId, thread, open));
		return $(await store.listEntries(thread.id));
	});
}

// What a chat runs on where it or its persona is gone, the chat about to go with it: the
// database's defaults for a persona.
const NO_PERSONA = {harness: 'claude-agent-sdk', chatModel: 'sonnet'};

// The harness for a turn on the chat, and the model: its persona's as the server offers the
// organization, as its login says what that has on, with the member's credential
// where the harness runs on it (backends/harness.ts). A credential that ran out or was refused is
// what the person is told, with where to connect it again; one that couldn't be read for another
// reason fails the turn with it.
function chooseHarness(store: InferenceStore, harnesses: Harnesses, thread: ThreadRow): Promise<Result<HarnessChoice, ApiError>> {
	return Do(async ($) => {
		const signedIn = $(requirePresent($(await store.getThreadAgent(thread)), ApiErr.notFound('agent', thread.agentId)));
		const registry = offeredTo(harnesses.registry, signedIn);
		const model = $(await store.getThreadModel(thread)) ?? NO_PERSONA;
		const chosen = chosenFor(registry, model);
		if (chosen === null || !needsCredential(registry, chosen.harness)) {
			return harnessFor(registry, model, null);
		}
		const credential = await harnesses.credentials.claudeCredentialFor(thread.userId);
		if (credential.isErr() && credential.error.kind === 'unavailable') {
			return {harness: null, auth: null, why: RECONNECT_CLAUDE};
		}
		return harnessFor(registry, model, $(credential));
	});
}

// Whether the failure is the model turning down the credential the turn was given.
function credentialRefused(outcome: TurnOutcome, choice: HarnessChoice): boolean {
	return outcome.kind === 'failed' && outcome.error.kind === 'credentials_rejected' && choice.auth !== null;
}

/** Runs the job: one turn of the harness chosen for its chat, or sub-agent, on its log, written as it goes, the harness told where the job is a wake-up after a sleep (`woken`); nothing when the chat is gone. `clock` tells the time as the turn goes. */
export function runInference(store: InferenceStore, harnesses: Harnesses, job: JobRow, workerId: string, woken = false, clock: () => Date = () => new Date()): Promise<Result<void, ApiError>> {
	return Do(async ($) => {
		const thread = $(await store.getJobThread(job.threadId));
		if (!thread) {
			$(await store.finishJob(job.id, workerId));
			return;
		}
		const entries = $(await readyLog(store, job, workerId, thread));
		const choice = $(await chooseHarness(store, harnesses, thread));
		if (choice.harness === null) {
			$(await answerWith(store, job, workerId, choice.why));
			return;
		}
		const outcome = $(await askOnLog(store, harnesses, choice, job, workerId, thread, entries, woken, clock));
		if (credentialRefused(outcome, choice)) {
			// Noted on the account as best it can be: the person is told either way.
			const marked = await harnesses.credentials.markRefused(thread.userId);
			if (marked.isErr()) {
				log.warn('The model turned the member’s Claude credential down, which could not be noted on their account', {userId: thread.userId, ...serializeError(marked.error)});
			}
			$(await answerWith(store, job, workerId, RECONNECT_CLAUDE));
			return;
		}
		if (outcome.kind === 'failed' && outcome.limitReached) {
			log.warn('The model’s provider takes no more from the member’s account for now', {userId: thread.userId, resetsAt: outcome.limitReached.resetsAt?.toISOString() ?? null});
			$(await answerWith(store, job, workerId, limitReached(outcome.limitReached.resetsAt)));
			return;
		}
		if (outcome.kind === 'failed' && !outcome.retry) {
			return $(Err(outcome.error));
		}
		if (outcome.kind === 'failed') {
			log.warn('The built-in agent’s model could not be reached', {attempt: job.attempts, ...serializeError('cause' in outcome.error ? outcome.error.cause : outcome.error)});
			if (job.attempts < MAX_MODEL_ATTEMPTS) {
				$(await store.requeueJob(job.id, workerId, thread.id, new Date(clock().getTime() + RETRY_MS * job.attempts), unreachable(outcome.error)));
				return;
			}
			$(await answerWith(store, job, workerId, UNREACHABLE));
			return;
		}
		$(await writeBack(store, job, workerId, thread, entries, choice, outcome, clock()));
	});
}
