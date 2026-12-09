import {beforeEach, describe, expect, mock, test} from 'bun:test';
import {Ok} from 'ts-results-es';

import type {Experiment} from '@proxy/utils';
import type {BrowserSessionRow} from '@proxy/db/browser-session';
import {fakeBrowserBackend, type FakeBrowserBackend} from '@proxy/backends/browser/fake';

import {fakeBrowserRows} from './fake-browser';

/**
 * The tabs a member's chat shows: those of their profile the chat's agent browses in for it, as the
 * database finds them by the chat (db/browser-session listChatsBrowsers), each as the profile's list
 * has it, with its profile and when it was opened; none where browser profiles aren't offered.
 */

const opened = new Date('2026-12-09T10:00:00Z');

// A tab of the profile, as its row has it.
function row(over: Partial<BrowserSessionRow> = {}): BrowserSessionRow {
	return {
		id: 'tab-1',
		orgId: 'org-1',
		connectionId: 'profile-1',
		agentId: 'agent-1',
		taskId: 'task-1',
		threadId: 'sub-agent-1',
		controller: 'agent',
		reason: null,
		state: 'running',
		url: 'https://tables.example.com/book',
		title: 'Book a table',
		backendId: 'fake',
		backendRef: 'browser-1',
		egressDeviceId: null,
		egressDeviceName: null,
		targetId: 'T1-0',
		synced: 'synced',
		lastUsedAt: opened,
		unread: false,
		wakeThreadId: null,
		createdAt: opened,
		...over,
	};
}

// The rows the database finds for a chat and its member.
let found: BrowserSessionRow[] = [];
const listChatsBrowsers = mock(async (_chatId: string, _userId: string) => Ok(found));
mock.module('@proxy/db/browser-session', () => ({...fakeBrowserRows().module, listChatsBrowsers}));

mock.module('@proxy/db/task', () => ({
	getHoldingTask: async (_orgId: string, taskId: string) => Ok(taskId === 'task-1' ? {id: 'task-1', parentId: null, title: 'Find a table for Friday', lastActiveAt: opened, finishedAt: null} : null),
}));

mock.module('@proxy/db/harness', () => ({getTaskThread: async () => Ok(null), wakeThread: async () => Ok(true)}));

mock.module('../../utils/env', () => ({env: {}}));

let backend: FakeBrowserBackend | null = fakeBrowserBackend();
mock.module('../../backends/backends', () => ({
	browserBackend: async () => backend,
	sandboxBackend: async () => null,
	blobBackend: () => Promise.reject(new Error('No blob store in these tests')),
}));

const {chatTabs} = await import('./chat-tabs');

const viewer = {orgId: 'org-1', userId: 'user-1', slug: 'org-1', name: 'Workspace', role: 'member' as const, onboarded: true, experiments: ['browser'] as Experiment[]};

beforeEach(() => {
	mock.clearAllMocks();
	backend = fakeBrowserBackend();
	found = [];
});

describe('a chat’s tabs', () => {
	test('are its member’s tabs the database finds for the chat, each as the profile lists it, with its profile and when it was opened', async () => {
		found = [row(), row({id: 'tab-2', taskId: 'task-9', controller: 'person', reason: 'Sign in to the booking site.', state: 'asleep', createdAt: new Date('2026-12-09T10:05:00Z')})];

		expect((await chatTabs(viewer, 'chat-1')).unwrap()).toEqual([
			{
				id: 'tab-1',
				connectionId: 'profile-1',
				controller: 'agent',
				agentsTab: true,
				task: 'Find a table for Friday',
				reason: null,
				url: 'https://tables.example.com/book',
				title: 'Book a table',
				asleep: false,
				computer: null,
				at: '2026-12-09T10:00:00.000Z',
			},
			{
				id: 'tab-2',
				connectionId: 'profile-1',
				controller: 'person',
				agentsTab: true,
				task: null,
				reason: 'Sign in to the booking site.',
				url: 'https://tables.example.com/book',
				title: 'Book a table',
				asleep: true,
				computer: null,
				at: '2026-12-09T10:05:00.000Z',
			},
		]);
		expect(listChatsBrowsers).toHaveBeenCalledWith('chat-1', 'user-1');
	});

	test('are none where browser profiles aren’t offered: without the experiment, or without a browser backend', async () => {
		found = [row()];

		expect((await chatTabs({...viewer, experiments: []}, 'chat-1')).unwrap()).toEqual([]);
		backend = null;
		expect((await chatTabs(viewer, 'chat-1')).unwrap()).toEqual([]);
		expect(listChatsBrowsers).not.toHaveBeenCalled();
	});
});
