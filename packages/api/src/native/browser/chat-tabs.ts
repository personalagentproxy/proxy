import type {Result} from 'ts-results-es';

import {type ApiError, Do} from '@proxy/utils';
import {listChatsBrowsers} from '@proxy/db/browser-session';
import type {ChatTab} from '@proxy/contracts/harness';

import type {OrgViewer} from '../../utils/user-org';
import {browserOffered} from './profiles';
import {tabView} from './sessions';

/**
 * The tabs of a member's browser profile the built-in agent browses in for their chat: each opened
 * by a call of the chat's own or, as all browsing is since the chat hands every request to one, of
 * one of its sub-agents, as the tab notes the thread whose call opened it (schema.prisma
 * BrowserSession.threadId). The chat shows each where it was opened, among what was said, until it
 * is closed, and only to the member whose chat and profile it is. Read with the chat, as often as
 * its page reads it, so none needs a view of its own.
 */

/** The tabs the viewer's chat `chatId` browses in, the first opened first; none where browser profiles aren't offered. */
export function chatTabs(viewer: OrgViewer, chatId: string): Promise<Result<ChatTab[], ApiError>> {
	return Do(async ($) => {
		if (!(await browserOffered(viewer))) {
			return [];
		}
		const tabs: ChatTab[] = [];
		for (const browser of $(await listChatsBrowsers(chatId, viewer.userId))) {
			tabs.push({...$(await tabView(browser)), connectionId: browser.connectionId, at: browser.createdAt.toISOString()});
		}
		return tabs;
	});
}
