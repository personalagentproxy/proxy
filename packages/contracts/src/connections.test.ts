import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A profile's browser as the web app is told of it: none open; and one with a tab of each kind,
// the person's own, an agent's, and one an agent handed over, by its task and why, asleep.
describe('a profile’s browser', () => {
	test('reads each way it can be', () => {
		const tab = {task: null, reason: null, url: 'about:blank', title: '', asleep: false};
		const views: BrowserView[] = [
			{tabs: []},
			{
				tabs: [
					{...tab, id: 'tab-1', controller: 'person'},
					{...tab, id: 'tab-2', controller: 'agent', task: 'Order the blue socks'},
					{
						...tab,
						id: 'tab-3',
						controller: 'person',
						task: 'Check the account',
						reason: 'Place the order.',
						asleep: true,
					},
				],
			},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a tab that doesn’t say who drives it, or a driver it doesn’t know', () => {
		const tab = {id: 'tab-1', task: null, reason: null, url: '', title: ''};
		expect(browserViewSchema.safeParse({tabs: [tab]}).success).toBe(false);
		expect(browserViewSchema.safeParse({tabs: [{...tab, controller: 'robot'}]}).success).toBe(
			false,
		);
	});
});
