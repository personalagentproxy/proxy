import {describe, expect, test} from 'bun:test';

import {browserViewSchema, type BrowserView} from './connections';

// A profile's browser as the web app is told of it: none open; and one with a tab of each kind,
// the person's own, a task's, and one a task handed the person, by its task and why.
describe('a profile’s browser', () => {
	test('reads each way it can be', () => {
		const views: BrowserView[] = [
			{tabs: []},
			{
				tabs: [
					{
						id: 'tab-1',
						controller: 'person',
						task: null,
						reason: null,
						url: 'about:blank',
						title: '',
					},
					{
						id: 'tab-2',
						controller: 'agent',
						task: 'Order the blue socks',
						reason: null,
						url: 'https://shop.example.com/cart',
						title: 'Cart',
					},
					{
						id: 'tab-3',
						controller: 'person',
						task: 'Check the account',
						reason: 'Place the order.',
						url: 'https://shop.example.com/checkout',
						title: 'Checkout',
					},
				],
			},
		];
		for (const view of views) {
			expect(browserViewSchema.parse(view)).toEqual(view);
		}
	});

	test('refuses a tab that doesn’t say its task and reason, or a driver it doesn’t know', () => {
		const tab = {id: 'tab-1', url: 'about:blank', title: ''};
		expect(browserViewSchema.safeParse({tabs: [{...tab, controller: 'person'}]}).success).toBe(
			false,
		);
		expect(
			browserViewSchema.safeParse({
				tabs: [{...tab, controller: 'robot', task: null, reason: null}],
			}).success,
		).toBe(false);
	});
});
