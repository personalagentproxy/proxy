import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A website's browser as the web app is told of it: none open; the person signing in; an agent's,
// by its task; and one an agent handed the person, by its task and why.
describe('a website’s browser', () => {
	const open = {liveViewUrl: 'https://view.example.com/b1'};

	test('reads each way it can be', () => {
		const views: BrowserView[] = [
			{session: null},
			{session: {...open, controller: 'person', task: null, reason: null}},
			{session: {...open, controller: 'agent', task: 'Order the blue socks', reason: null}},
			{
				session: {
					...open,
					controller: 'person',
					task: 'Order the blue socks',
					reason: 'Place the order.',
				},
			},
			{session: {...open, controller: 'person', task: null, reason: 'Place the order.'}},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a session that doesn’t say its task and reason, or a driver it doesn’t know', () => {
		expect(browserViewSchema.safeParse({session: {...open, controller: 'person'}}).success).toBe(
			false,
		);
		expect(
			browserViewSchema.safeParse({
				session: {...open, controller: 'robot', task: null, reason: null},
			}).success,
		).toBe(false);
	});
});
