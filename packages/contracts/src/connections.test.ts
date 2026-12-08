import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A website's browser as the web app is told of it: none open; the person signing in; an agent's,
// by its task; and one an agent handed the person, by its task and why.
describe('a website’s browser', () => {
	test('reads each way it can be', () => {
		const views: BrowserView[] = [
			{session: null},
			{session: {controller: 'person', task: null, reason: null}},
			{session: {controller: 'agent', task: 'Order the blue socks', reason: null}},
			{
				session: {
					controller: 'person',
					task: 'Order the blue socks',
					reason: 'Place the order.',
				},
			},
			{session: {controller: 'person', task: null, reason: 'Place the order.'}},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a session that doesn’t say its task and reason, or a driver it doesn’t know', () => {
		expect(browserViewSchema.safeParse({session: {controller: 'person'}}).success).toBe(false);
		expect(
			browserViewSchema.safeParse({
				session: {controller: 'robot', task: null, reason: null},
			}).success,
		).toBe(false);
	});
});
