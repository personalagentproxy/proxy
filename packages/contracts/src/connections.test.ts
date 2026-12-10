import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A profile's browser as the web app is told of it: none open; and one with a tab of each kind,
// the person's own, an agent's, one an agent handed over, by its task and why, asleep, and one the
// person took from an agent.
describe('a profile’s browser', () => {
	test('reads each way it can be', () => {
		const tab = {
			agentsTab: true,
			task: null,
			reason: null,
			url: 'about:blank',
			title: '',
			asleep: false,
		};
		const views: BrowserView[] = [
			{tabs: []},
			{
				tabs: [
					{...tab, id: 'tab-1', controller: 'person', agentsTab: false},
					{...tab, id: 'tab-2', controller: 'agent', task: 'Order the blue socks'},
					{
						...tab,
						id: 'tab-3',
						controller: 'person',
						task: 'Check the account',
						reason: 'Place the order.',
						asleep: true,
					},
					{...tab, id: 'tab-4', controller: 'person', task: 'Check the account'},
				],
			},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a tab that doesn’t say who drives it or whose it is, or a driver it doesn’t know', () => {
		const tab = {
			id: 'tab-1',
			agentsTab: false,
			task: null,
			reason: null,
			url: '',
			title: '',
			asleep: false,
		};
		expect(browserViewSchema.safeParse({tabs: [tab]}).success).toBe(false);
		expect(
			browserViewSchema.safeParse({tabs: [{...tab, controller: 'person', agentsTab: undefined}]})
				.success,
		).toBe(false);
		expect(browserViewSchema.safeParse({tabs: [{...tab, controller: 'person'}]}).success).toBe(
			true,
		);
		expect(browserViewSchema.safeParse({tabs: [{...tab, controller: 'robot'}]}).success).toBe(
			false,
		);
	});
});
