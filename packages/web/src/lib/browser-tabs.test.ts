import type {BrowserTabView} from '@proxy/contracts/connections';
import {describe, expect, test} from 'bun:test';
import {orderTabs, tabName, tabStatus} from '@/lib/browser-tabs';

const agents: BrowserTabView = {
	id: 'tab-1',
	controller: 'agent',
	agentsTab: true,
	task: 'Find the order',
	reason: null,
	url: 'https://shop.example.com/orders',
	title: 'Orders',
	asleep: false,
	computer: null,
};
const handed = {...agents, id: 'tab-2', controller: 'person' as const, reason: 'Enter the code.'};
const own: BrowserTabView = {
	...agents,
	id: 'tab-3',
	controller: 'person',
	agentsTab: false,
	task: null,
};

describe('a browser profile’s tabs', () => {
	test('are called by their title, else their site, else a new tab', () => {
		expect(tabName(agents)).toBe('Orders');
		expect(tabName({...agents, title: ''})).toBe('shop.example.com');
		expect(tabName({...agents, title: '', url: 'about:blank'})).toBe('New tab');
		expect(tabName({...agents, title: '', url: ''})).toBe('New tab');
	});

	test('say where they stand: one handed over waits for the person even asleep, any other asleep says so', () => {
		expect(tabStatus(agents)).toEqual({
			kind: 'working',
			label: 'Agent working',
			detail: 'Find the order',
		});
		expect(tabStatus({...agents, asleep: true})).toEqual({
			kind: 'asleep',
			label: 'Asleep',
			detail: 'Find the order',
		});
		expect(tabStatus({...handed, asleep: true})).toEqual({
			kind: 'waiting',
			label: 'Waiting for you',
			detail: 'Enter the code.',
		});
		expect(tabStatus({...handed, reason: null})).toEqual({
			kind: 'taken',
			label: 'Taken over',
			detail: 'Find the order',
		});
		expect(tabStatus({...own, asleep: true})).toEqual({
			kind: 'own',
			label: 'Your tab, asleep',
			detail: null,
		});
	});

	test('are ordered what needs the person first, then theirs, then agents’ at work, then asleep, the newest first among each', () => {
		const tabs = [
			{...agents, id: 'a'},
			{...own, id: 'b', asleep: true},
			{...handed, id: 'c'},
			{...own, id: 'd'},
			{...agents, id: 'e'},
			{...handed, id: 'f', asleep: true},
		];
		expect(orderTabs(tabs).map((tab) => tab.id)).toEqual(['f', 'c', 'd', 'e', 'a', 'b']);
	});
});
