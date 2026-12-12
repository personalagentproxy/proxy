import type {ChatTab} from '@proxy/contracts/harness';
import {describe, expect, test} from 'bun:test';
import {placeTabs} from '@/lib/chat-tabs';

// A tab the chat browses in, opened at `at`.
function tab(id: string, at: string): ChatTab {
	return {
		id,
		connectionId: 'profile-1',
		controller: 'agent',
		agentsTab: true,
		task: 'Book a table',
		reason: null,
		url: 'https://tables.example.com/',
		title: 'Tables',
		asleep: false,
		computer: null,
		at,
	};
}

const said = [
	{at: '2026-12-09T10:00:00Z'},
	{at: '2026-12-09T10:01:00Z'},
	{at: '2026-12-09T10:05:00Z'},
];

describe('a chat’s tabs among what was said', () => {
	test('sit before the first thing said after each was opened, in the order opened, those after everything at the end', () => {
		const first = tab('tab-1', '2026-12-09T10:02:00Z');
		const second = tab('tab-2', '2026-12-09T10:03:00Z');
		const last = tab('tab-3', '2026-12-09T10:06:00Z');

		expect(placeTabs(said, [first, second, last])).toEqual({
			before: [[], [], [first, second]],
			after: [last],
		});
	});

	test('one opened before anything was said comes first, and one opened as something was said comes after it', () => {
		const early = tab('tab-1', '2026-12-09T09:59:00Z');
		const atOnce = tab('tab-2', '2026-12-09T10:01:00Z');

		expect(placeTabs(said, [early, atOnce])).toEqual({before: [[early], [], [atOnce]], after: []});
		expect(placeTabs([], [early])).toEqual({before: [], after: [early]});
	});
});
