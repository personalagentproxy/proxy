import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A profile's browser as the web app is told of it: none open; and one with a tab of each kind,
// a member's own, a task's, and one a task handed over, by its task and why; and another member's
// own, where it is not said.
describe('a profile’s browser', () => {
	test('reads each way it can be', () => {
		const tab = {task: null, reason: null, openedBy: null, url: 'about:blank', title: ''};
		const views: BrowserView[] = [
			{tabs: []},
			{
				tabs: [
					{...tab, id: 'tab-1', controller: 'person', openedBy: {name: 'Alex'}, drivable: true},
					{...tab, id: 'tab-2', controller: 'agent', task: 'Order the blue socks', drivable: false},
					{
						...tab,
						id: 'tab-3',
						controller: 'person',
						task: 'Check the account',
						reason: 'Place the order.',
						drivable: true,
					},
					{...tab, id: 'tab-4', controller: 'person', openedBy: {name: null}, drivable: false},
				],
			},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a tab that doesn’t say whose it is and whether the member drives it, or a driver it doesn’t know', () => {
		const tab = {id: 'tab-1', task: null, reason: null, openedBy: null, url: '', title: ''};
		expect(browserViewSchema.safeParse({tabs: [{...tab, controller: 'person'}]}).success).toBe(
			false,
		);
		expect(
			browserViewSchema.safeParse({tabs: [{...tab, controller: 'robot', drivable: false}]}).success,
		).toBe(false);
	});
});
