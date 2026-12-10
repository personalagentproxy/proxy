import type {Result} from 'ts-results-es';

import {type ApiError, Do} from '@proxy/utils';
import {readyForInference} from '@proxy/utils/harness';
import {waitOnBrowser, type BrowserSessionRow, type HandedBack} from '@proxy/db/browser-session';
import {getTaskThread, wakeThread} from '@proxy/db/harness';

import {log, serializeError} from '../../observability/log';

/**
 * The built-in agent's thread waiting on an agent's tab the person has (schema.prisma
 * BrowserSession.wakeThreadId): the sub-agent whose call handed it over, or the first whose call on
 * it was refused while they had it. It is found as the call is made, by the task the call is for,
 * which is its thread's then, and kept by the thread's id, which stays however its task is made anew
 * later. As the person gives the tab back, skips the step it was handed over for, or closes it, the
 * thread is told, as an event that wakes it (db/harness wakeThread), and goes on; what it then says
 * goes to its chat's agent, which tells the person. A tab put to sleep tells no one: the thread
 * still waits, and is told once the person comes back to it. An agent over MCP has no thread here,
 * so nothing is noted for it, and it learns the person is done from them.
 */

/** Who uses an agent's tab: the agent, and the task its call is for, by which its thread is found. */
export type TabUser = {agentId: string; taskId: string};

/** How the person is done with an agent's tab they have: given back, given back with its step skipped, or closed. */
export type TabEnd = 'done' | 'skipped' | 'closed';

/** The thread the user's call is made in, to wake once the person is done with a tab; null for an agent with none here. */
export function callersThread(user: TabUser): Promise<Result<string | null, ApiError>> {
	return getTaskThread(user.agentId, user.taskId);
}

/**
 * Notes the user's thread as waiting on the agent's tab the person has, where none waits on it yet,
 * as its call on it is refused; whether it is the one told when they are done with it.
 */
export function waitOnTab(browser: BrowserSessionRow, user: TabUser): Promise<Result<boolean, ApiError>> {
	return Do(async ($) => {
		const thread = $(await callersThread(user));
		return thread !== null && $(await waitOnBrowser(browser.id, thread));
	});
}

/** What the agent asked of the person, its own words, as a sentence of its own: ended where it isn't. */
export function asked(reason: string): string {
	return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}

const READ_FIRST = 'Its page may have changed: read it with browser_read before acting in it, then go on from it as they left it.';

/** What the thread waiting on the tab is told as the person is done with it, `end`, by what it had as they had it. */
export function waitingTold(tabId: string, end: TabEnd, had: HandedBack): string {
	if (end === 'closed') {
		if (had.reason === null) {
			return `The person closed tab ${tabId}, which they had taken over: it is gone, with whatever was in it. Where you still need a tab, open a new one with browser_open {url}, and go on.`;
		}
		return `The person closed tab ${tabId}, which you had handed to them asking: “${asked(had.reason)}” It is gone, without their saying whether they did it; what they signed in to in it is kept in the profile. Where you still need it, open a new tab with browser_open {url} and check, then go on; otherwise go on without it, or say in your answer what is still needed from them.`;
	}
	if (had.reason === null) {
		return `The person gave tab ${tabId} back, which they had taken over to use themselves. ${READ_FIRST}`;
	}
	if (end === 'skipped') {
		return `The person skipped what you handed tab ${tabId} to them for, giving it back without doing it: “${asked(had.reason)}” It wasn’t done. Go on without it where you can, or say in your answer what is still needed from them. Its page may have changed: read it with browser_read before acting in it.`;
	}
	return `The person gave tab ${tabId} back, done with what you handed it to them for: “${asked(had.reason)}” ${READ_FIRST}`;
}

/**
 * Tells the thread waiting on the tab that the person is done with it, `end`, waking it. Nothing is
 * done where no thread waits, and a thread gone since is left; the person's step is done all the
 * same, so a thread that can't be told is only logged.
 */
export async function tellWaiting(tabId: string, end: TabEnd, had: HandedBack): Promise<void> {
	if (had.wakeThreadId === null) {
		return;
	}
	const woke = await wakeThread(had.wakeThreadId, waitingTold(tabId, end, had), readyForInference);
	if (woke.isErr()) {
		log.warn('The thread waiting on a browser tab could not be told', {tabId, threadId: had.wakeThreadId, ...serializeError(woke.error)});
		return;
	}
	if (!woke.value) {
		log.info('The thread waiting on a browser tab is gone, so it was not told', {tabId, threadId: had.wakeThreadId});
	}
}
