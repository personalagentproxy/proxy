import {Ok} from 'ts-results-es';
import {type Mock, mock} from 'bun:test';

import type {HarnessStore} from './store';

/** The store as the harness's tests give it: every method a mock, typed as the store's, answering what the test says. */
export type FakeStore = {[K in keyof HarnessStore]: Mock<HarnessStore[K]>};

/** A store for a test, which answers nothing until the test says what each method it calls answers. */
export function fakeStore(): FakeStore {
	return {
		claimJob: mock<HarnessStore['claimJob']>(),
		renewLease: mock<HarnessStore['renewLease']>(),
		finishJob: mock<HarnessStore['finishJob']>(),
		failJob: mock<HarnessStore['failJob']>(),
		requeueJob: mock<HarnessStore['requeueJob']>(),
		getJobThread: mock<HarnessStore['getJobThread']>(),
		getThreadAgent: mock<HarnessStore['getThreadAgent']>(),
		getThreadModel: mock<HarnessStore['getThreadModel']>(),
		getPersonaName: mock<HarnessStore['getPersonaName']>(),
		listEntries: mock<HarnessStore['listEntries']>(),
		listPendingMessages: mock<HarnessStore['listPendingMessages']>(),
		getEntry: mock<HarnessStore['getEntry']>(),
		appendSummary: mock<HarnessStore['appendSummary']>(),
		appendTurnEntries: mock<HarnessStore['appendTurnEntries']>(),
		scheduleWake: mock<HarnessStore['scheduleWake']>(),
		completeInference: mock<HarnessStore['completeInference']>(),
		completeToolJob: mock<HarnessStore['completeToolJob']>(),
		setThreadTask: mock<HarnessStore['setThreadTask']>(),
		getAgentTask: mock<HarnessStore['getAgentTask']>(),
		createAgentTask: mock<HarnessStore['createAgentTask']>(),
		listPersonas: mock<HarnessStore['listPersonas']>(),
		listAnswers: mock<HarnessStore['listAnswers']>(),
		ensureFirstPersona: mock<HarnessStore['ensureFirstPersona']>(),
		getPersona: mock<HarnessStore['getPersona']>(),
		createPersona: mock<HarnessStore['createPersona']>(),
		updatePersona: mock<HarnessStore['updatePersona']>(),
		setPersonaModel: mock<HarnessStore['setPersonaModel']>(),
		deletePersona: mock<HarnessStore['deletePersona']>(),
		getMemberChat: mock<HarnessStore['getMemberChat']>(),
		ensureMemberChat: mock<HarnessStore['ensureMemberChat']>(),
		listAttachments: mock<HarnessStore['listAttachments']>(),
		postMessage: mock<HarnessStore['postMessage']>(),
		getChat: mock<HarnessStore['getChat']>(),
		markChatRead: mock<HarnessStore['markChatRead']>(),
		getChatDraft: mock<HarnessStore['getChatDraft']>(),
		saveChatDraft: mock<HarnessStore['saveChatDraft']>(),
		listDraftAttachments: mock<HarnessStore['listDraftAttachments']>(),
		addDraftAttachment: mock<HarnessStore['addDraftAttachment']>(),
		removeDraftAttachment: mock<HarnessStore['removeDraftAttachment']>(),
		completeSetAlert: mock<HarnessStore['completeSetAlert']>(),
		setAlertInline: mock<HarnessStore['setAlertInline']>(),
		// No alerts set in the chat, unless a test gives some.
		listChatAlerts: mock<HarnessStore['listChatAlerts']>(async () => Ok([])),
		listSubAgents: mock<HarnessStore['listSubAgents']>(async () => Ok([])),
		startSubAgentInline: mock<HarnessStore['startSubAgentInline']>(),
		messageSubAgentInline: mock<HarnessStore['messageSubAgentInline']>(),
		tellParentInline: mock<HarnessStore['tellParentInline']>(),
		// No time zone set, unless a test gives one.
		getUserTimeZone: mock<HarnessStore['getUserTimeZone']>(async () => Ok(null)),
		deleteAlert: mock<HarnessStore['deleteAlert']>(),
		listMemberAlerts: mock<HarnessStore['listMemberAlerts']>(),
		listConnectionsByIds: mock<HarnessStore['listConnectionsByIds']>(),
		claimDueAlerts: mock<HarnessStore['claimDueAlerts']>(),
		fireAlert: mock<HarnessStore['fireAlert']>(),
		claimDuePolls: mock<HarnessStore['claimDuePolls']>(),
		listWatches: mock<HarnessStore['listWatches']>(),
		recordLook: mock<HarnessStore['recordLook']>(),
		getPollConnection: mock<HarnessStore['getPollConnection']>(),
		appendTranscript: mock<HarnessStore['appendTranscript']>(),
		loadTranscript: mock<HarnessStore['loadTranscript']>(),
		listTranscriptSubkeys: mock<HarnessStore['listTranscriptSubkeys']>(),
		deleteTranscript: mock<HarnessStore['deleteTranscript']>(),
	};
}
