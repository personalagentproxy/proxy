import type {Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {readyForInference} from '@proxy/utils/harness';
import type {EntryAttachment} from '@proxy/utils/harness-context';
import * as alerts from '@proxy/db/alerts';
import type {AlertRow, MemberAlertRow, NewAlert, PollRow, WatchMatch} from '@proxy/db/alerts';
import {type ConnectionRow, getConnectionWithCredentialById, listConnectionsByIds} from '@proxy/db/connection';
import * as harness from '@proxy/db/harness';
import type {
	AfterAnswer,
	AssistantTurn,
	AttachmentRow,
	CappedHarness,
	ChatRow,
	ClaimedJob,
	ChatAnswerRow,
	DraftAttachment,
	EntryRow,
	FailureNote,
	InlineJob,
	JobRow,
	LastMessage,
	NewTurnEntry,
	Persona,
	PersonaModel,
	PersonaRow,
	SaidToParent,
	SubAgentRow,
	SubAgentStart,
	NewEntry,
	TaskWork,
	ThreadRow,
	ThreadSession,
} from '@proxy/db/harness';
import * as transcripts from '@proxy/db/harness-transcript';
import type {TranscriptKey, TranscriptLine} from '@proxy/db/harness-transcript';
import {type AgentTaskRow, createAgentTask, getAgentTask, type NewAgentTask} from '@proxy/db/task';
import type {SignedInAgent} from '@proxy/db/agent';
import {getUserTimeZone} from '@proxy/db/user';

/**
 * What the harness reads and writes: the job queue, each chat's log and its jobs, and its
 * sub-agents', the Chat page's personas and the member's chats with them, and the alerts set in
 * the chats with the polls their watches read, in the database (@proxy/db/harness,
 * @proxy/db/alerts). Every write is one transaction, fenced by the worker's lease where it is a
 * job's, and takes what it writes as the harness composed it: the rules of a chat are the
 * harness's own (thread-rules.ts). The agent is woken where
 * what lands leaves its log ready for it (@proxy/utils/harness readyForInference). Each part of
 * the harness takes the store, or the part of it it uses, so its tests give it a fake one. A turn
 * whose harness runs its tools itself writes its output as it goes (`appendTurnEntries`), does
 * what its calls do beside the log in transactions of their own, each fenced by the job (the
 * `Inline` methods), has the agent woken after a sleep it answered (`scheduleWake`), and leaves
 * its session on the chat as the job ends; the Claude Agent SDK's transcripts are kept through
 * the transcript methods (session-store.ts), the model's memory beside the log.
 */
export type HarnessStore = {
	claimJob: (workerId: string, leaseMs: number, capped?: CappedHarness | null) => Promise<Result<ClaimedJob | null, ApiError>>;
	renewLease: (jobId: string, workerId: string, leaseMs: number) => Promise<Result<boolean, ApiError>>;
	finishJob: (jobId: string, workerId: string) => Promise<Result<boolean, ApiError>>;
	failJob: (jobId: string, workerId: string, error: string, noteFor: (job: JobRow) => FailureNote | null) => Promise<Result<boolean, ApiError>>;
	requeueJob: (jobId: string, workerId: string, threadId: string, runAt: Date, why: string) => Promise<Result<boolean, ApiError>>;

	getJobThread: (threadId: string) => Promise<Result<ThreadRow | null, ApiError>>;
	getThreadAgent: (thread: ThreadRow) => Promise<Result<SignedInAgent | null, ApiError>>;
	/** What runs the turns of a chat, its persona's, or of a sub-agent, with the model it was started on. */
	getThreadModel: (thread: ThreadRow) => Promise<Result<PersonaModel | null, ApiError>>;
	getPersonaName: (thread: ThreadRow) => Promise<Result<string | null, ApiError>>;
	listEntries: (threadId: string) => Promise<Result<EntryRow[], ApiError>>;
	/** What came into the chat while its turn runs that the model can be given beside a call's answer: the person's messages and events without files, pending, in order. */
	listPendingMessages: (threadId: string) => Promise<Result<EntryRow[], ApiError>>;
	getEntry: (entryId: string) => Promise<Result<EntryRow, ApiError>>;
	appendSummary: (jobId: string, workerId: string, threadId: string, summary: {text: string; inputTokens: number; outputTokens: number}, coversSeq: number) => Promise<Result<boolean, ApiError>>;
	appendTurnEntries: (jobId: string, workerId: string, threadId: string, entries: NewTurnEntry[]) => Promise<Result<boolean, ApiError>>;
	scheduleWake: (jobId: string, workerId: string, threadId: string, runAt: Date) => Promise<Result<boolean, ApiError>>;
	completeInference: (jobId: string, workerId: string, threadId: string, turn: AssistantTurn | null, after: AfterAnswer, session?: ThreadSession) => Promise<Result<boolean, ApiError>>;
	completeToolJob: (jobId: string, workerId: string, threadId: string, result: {callId: string; text: string; isError: boolean}) => Promise<Result<boolean, ApiError>>;
	setThreadTask: (threadId: string, taskId: string) => Promise<Result<void, ApiError>>;
	getAgentTask: (orgId: string, agentId: string, taskId: string) => Promise<Result<AgentTaskRow | null, ApiError>>;
	createAgentTask: (task: NewAgentTask) => Promise<Result<AgentTaskRow | null, ApiError>>;

	listPersonas: (orgId: string, userId: string) => Promise<Result<Array<PersonaRow & {lastMessage: LastMessage | null; draft: string | null; draftAttachments: DraftAttachment[]}>, ApiError>>;
	listAnswers: (orgId: string, userId: string) => Promise<Result<ChatAnswerRow[], ApiError>>;
	ensureFirstPersona: (orgId: string) => Promise<Result<PersonaRow, ApiError>>;
	getPersona: (orgId: string, userId: string, personaId: string) => Promise<Result<PersonaRow | null, ApiError>>;
	createPersona: (orgId: string, userId: string, persona: Persona) => Promise<Result<PersonaRow, ApiError>>;
	updatePersona: (orgId: string, personaId: string, persona: Persona) => Promise<Result<boolean, ApiError>>;
	/** Switches what runs the persona in every chat with it, from its next turn on. */
	setPersonaModel: (orgId: string, personaId: string, model: PersonaModel) => Promise<Result<boolean, ApiError>>;
	deletePersona: (orgId: string, personaId: string) => Promise<Result<boolean, ApiError>>;
	getMemberChat: (personaId: string, userId: string) => Promise<Result<ThreadRow | null, ApiError>>;
	ensureMemberChat: (data: {orgId: string; agentId: string; personaId: string; userId: string}) => Promise<Result<ThreadRow, ApiError>>;
	/** What the person attached in a chat, or a sub-agent, each with the entry it was said with. */
	listAttachments: (threadId: string) => Promise<Result<AttachmentRow[], ApiError>>;
	/** What the member says in their chat, with the files they attached to it; a task of the chat's that ended long before is made anew as `work`. Sent `fromInput`, from the chat's own input, what they typed there and its files go with it. */
	postMessage: (chatId: string, text: string, work: TaskWork, attachments: EntryAttachment[], fromInput: boolean) => Promise<Result<EntryRow | null, ApiError>>;
	getChat: (chatId: string, calls: string[], now: Date) => Promise<Result<ChatRow | null, ApiError>>;
	markChatRead: (chatId: string, entryId: string) => Promise<Result<boolean, ApiError>>;
	getChatDraft: (chatId: string) => Promise<Result<string | null, ApiError>>;
	saveChatDraft: (chatId: string, draft: string | null, order?: Array<Pick<DraftAttachment, 'connectionId' | 'fileId' | 'version'>>) => Promise<Result<boolean, ApiError>>;
	/** The files in a chat's input, not sent yet; put there after those there, at most `max`, and taken out. False for no such chat. */
	listDraftAttachments: (chatId: string) => Promise<Result<DraftAttachment[], ApiError>>;
	addDraftAttachment: (chatId: string, attachment: DraftAttachment, max: number) => Promise<Result<boolean, ApiError>>;
	removeDraftAttachment: (chatId: string, file: Pick<DraftAttachment, 'connectionId' | 'fileId' | 'version'>) => Promise<Result<boolean, ApiError>>;

	completeSetAlert: (job: {jobId: string; workerId: string; threadId: string; callId: string}, alert: NewAlert, answer: (alert: AlertRow) => string) => Promise<Result<boolean, ApiError>>;
	setAlertInline: (job: InlineJob, alert: NewAlert) => Promise<Result<AlertRow | null, ApiError>>;
	/** The alerts set in the chat, which come to it. */
	listChatAlerts: (chatId: string) => Promise<Result<AlertRow[], ApiError>>;
	/** The sub-agents the chat's agent started, each with what it is up to. */
	listSubAgents: (threadId: string, now: Date) => Promise<Result<SubAgentRow[], ApiError>>;
	/** A sub-agent started mid-turn, its id; null where the job is no longer the worker's. */
	startSubAgentInline: (job: InlineJob, start: SubAgentStart) => Promise<Result<string | null, ApiError>>;
	/** A message to one of the chat's sub-agents mid-turn, with the sub-agent as it was, null for no such sub-agent; null where the job is no longer the worker's. */
	messageSubAgentInline: (job: InlineJob, subAgentId: string, entry: NewEntry) => Promise<Result<{subAgent: SubAgentRow | null} | null, ApiError>>;
	/** What a sub-agent says mid-turn to the chat it works for; false where the job is no longer the worker's. */
	tellParentInline: (job: InlineJob, said: SaidToParent) => Promise<Result<boolean, ApiError>>;
	/** The member's time zone, an IANA name; null where they have none set. */
	getUserTimeZone: (userId: string) => Promise<Result<string | null, ApiError>>;
	deleteAlert: (alertId: string, owner: {orgId: string; userId: string}) => Promise<Result<boolean, ApiError>>;
	listMemberAlerts: (orgId: string, userId: string) => Promise<Result<MemberAlertRow[], ApiError>>;
	listConnectionsByIds: (orgId: string, ids: string[]) => Promise<Result<ConnectionRow[], ApiError>>;
	claimDueAlerts: (everyMs: number, limit: number) => Promise<Result<AlertRow[], ApiError>>;
	fireAlert: (alert: AlertRow, text: string, work: TaskWork, next: Date | null) => Promise<Result<boolean, ApiError>>;
	claimDuePolls: (everyMs: number, limit: number) => Promise<Result<PollRow[], ApiError>>;
	listWatches: (connectionId: string, collectionId: string) => Promise<Result<AlertRow[], ApiError>>;
	recordLook: (poll: PollRow, cursor: string, matched: WatchMatch[], at: Date) => Promise<Result<boolean, ApiError>>;
	getPollConnection: (connectionId: string) => Promise<Result<(ConnectionRow & {credential: string | null}) | null, ApiError>>;

	appendTranscript: (key: TranscriptKey, lines: TranscriptLine[]) => Promise<Result<void, ApiError>>;
	loadTranscript: (key: TranscriptKey) => Promise<Result<string[] | null, ApiError>>;
	listTranscriptSubkeys: (key: {projectKey: string; sessionId: string}) => Promise<Result<string[], ApiError>>;
	deleteTranscript: (key: TranscriptKey) => Promise<Result<void, ApiError>>;
};

/** What the SDK's session store adapter needs of the store: the transcripts. */
export type TranscriptStore = Pick<HarnessStore, 'appendTranscript' | 'loadTranscript' | 'listTranscriptSubkeys' | 'deleteTranscript'>;

/** The store in the database. */
export const harnessStore: HarnessStore = {
	claimJob: harness.claimJob,
	renewLease: harness.renewLease,
	finishJob: harness.finishJob,
	failJob: (jobId, workerId, error, noteFor) => harness.failJob(jobId, workerId, error, noteFor, readyForInference),
	requeueJob: (jobId, workerId, threadId, runAt, why) => harness.requeueJob(jobId, workerId, threadId, runAt, why, readyForInference),

	getJobThread: harness.getJobThread,
	getThreadAgent: harness.getThreadAgent,
	getThreadModel: harness.getThreadModel,
	getPersonaName: harness.getThreadPersonaName,
	listEntries: harness.listEntries,
	listPendingMessages: harness.listPendingMessages,
	getEntry: harness.getEntry,
	appendSummary: harness.appendSummary,
	appendTurnEntries: harness.appendTurnEntries,
	scheduleWake: harness.scheduleWake,
	completeInference: (jobId, workerId, threadId, turn, after, session) => harness.completeInference(jobId, workerId, threadId, turn, after, readyForInference, session),
	completeToolJob: (jobId, workerId, threadId, result) => harness.completeToolJob(jobId, workerId, threadId, result, readyForInference),
	setThreadTask: harness.setThreadTask,
	getAgentTask,
	createAgentTask,

	listPersonas: harness.listPersonas,
	listAnswers: harness.listAnswers,
	ensureFirstPersona: harness.ensureFirstPersona,
	getPersona: harness.getPersona,
	createPersona: harness.createPersona,
	updatePersona: harness.updatePersona,
	setPersonaModel: harness.setPersonaModel,
	deletePersona: harness.deletePersona,
	getMemberChat: harness.getMemberChat,
	ensureMemberChat: harness.ensureMemberChat,
	listAttachments: harness.listAttachments,
	postMessage: (chatId, text, work, attachments, fromInput) => harness.postMessage(chatId, text, work, readyForInference, attachments, fromInput),
	getChat: harness.getChat,
	markChatRead: harness.markChatRead,
	getChatDraft: harness.getChatDraft,
	saveChatDraft: harness.saveChatDraft,
	listDraftAttachments: harness.listDraftAttachments,
	addDraftAttachment: harness.addDraftAttachment,
	removeDraftAttachment: harness.removeDraftAttachment,

	completeSetAlert: (job, alert, answer) => alerts.completeSetAlert(job, alert, answer, readyForInference),
	setAlertInline: alerts.setAlertInline,
	listChatAlerts: alerts.listChatAlerts,
	listSubAgents: harness.listSubAgents,
	startSubAgentInline: (job, start) => harness.startSubAgentInline(job, start, readyForInference),
	messageSubAgentInline: (job, subAgentId, entry) => harness.messageSubAgentInline(job, subAgentId, entry, readyForInference),
	tellParentInline: (job, said) => harness.tellParentInline(job, said, readyForInference),
	getUserTimeZone,
	deleteAlert: alerts.deleteAlert,
	listMemberAlerts: alerts.listMemberAlerts,
	listConnectionsByIds,
	claimDueAlerts: alerts.claimDueAlerts,
	fireAlert: (alert, text, work, next) => alerts.fireAlert(alert, text, work, next, readyForInference),
	claimDuePolls: alerts.claimDuePolls,
	listWatches: alerts.listWatches,
	recordLook: (poll, cursor, matched, at) => alerts.recordLook(poll, cursor, matched, at, readyForInference),
	getPollConnection: getConnectionWithCredentialById,

	appendTranscript: transcripts.appendTranscript,
	loadTranscript: transcripts.loadTranscript,
	listTranscriptSubkeys: transcripts.listTranscriptSubkeys,
	deleteTranscript: transcripts.deleteTranscript,
};
