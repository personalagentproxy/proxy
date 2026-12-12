import {describe, expect, test} from 'bun:test';

import {effectiveActions} from './access';
import {BROWSER_DEFAULT_ACTIONS, INTEGRATIONS} from './catalog';

describe('catalog', () => {
	test('lists high-risk actions last in every group of every integration, as every page shows them in this order', () => {
		for (const integration of INTEGRATIONS) {
			const groups = [...new Set(integration.actions.map((action) => action.group))];
			for (const group of groups) {
				const actions = integration.actions.filter((action) => action.group === group);
				const firstHigh = actions.findIndex((action) => action.risk === 'high');
				if (firstHigh === -1) {
					continue;
				}
				const after = actions.slice(firstHigh).map((action) => action.risk);
				expect(
					after,
					`${integration.id} has a lower-risk action after a high-risk one in ${group ?? 'its actions'}`,
				).toEqual(after.map(() => 'high'));
			}
		}
	});

	// The home page's widgets read these collections by their ids from every integration that has
	// them (all of a person's mailboxes, every calendar), so their fields are one contract. Other
	// ids may mean different things: Granola's notes aren't a note collection of any other.
	test('gives the collections the widgets read the same fields in every integration', () => {
		const read = ['emails', 'events', 'contacts', 'files'];
		const collections = INTEGRATIONS.flatMap((integration) =>
			integration.collections
				.filter((collection) => read.includes(collection.id))
				.map((collection) => ({integration: integration.id, collection})),
		);
		for (const {integration, collection} of collections) {
			const first = collections.find((candidate) => candidate.collection.id === collection.id);
			expect(
				collection.fields.map((field) => [field.key, field.type]),
				`${integration}'s ${collection.id} differs from ${first?.integration}'s`,
			).toEqual(first?.collection.fields.map((field) => [field.key, field.type]) ?? []);
		}
		expect(collections.filter(({collection}) => collection.id === 'emails')).toHaveLength(2);
	});
});

// A profile's pages are read with Read pages; clicking, typing and choosing on them is Click and
// type, which can change or submit anything the person's accounts can, so it is high risk, and
// counts only with Read pages, since an agent acts on the page it read. A profile is made, as a
// vault is: each member's own, and more beside it, behind the experiment.
describe('a browser profile', () => {
	const browser = INTEGRATIONS.find((integration) => integration.id === 'browser');

	test('is native, each member’s own and never made beside it, behind the browser experiment, connected on no form', () => {
		expect(browser).toMatchObject({name: 'Browser', native: true, experiment: 'browser'});
		expect(browser?.made).toBeUndefined();
		expect(browser?.form).toBeUndefined();
		expect(browser?.signIn).toBeUndefined();
		expect(BROWSER_DEFAULT_ACTIONS).toEqual(['read', 'act']);
	});

	test('has Click and type, high risk, after Read pages, and only with it, and Use developer tools, off unless given, only with Click and type', () => {
		expect(browser?.actions.map(({id, risk, requires}) => ({id, risk, requires}))).toEqual([
			{id: 'read', risk: 'medium', requires: undefined},
			{id: 'act', risk: 'high', requires: 'read'},
			{id: 'devtools', risk: 'high', requires: 'act'},
		]);
		expect(browser && effectiveActions(browser, ['act'])).toEqual([]);
		expect(browser && effectiveActions(browser, ['read', 'act'])).toEqual(['read', 'act']);
		expect(browser && effectiveActions(browser, ['read', 'devtools'])).toEqual(['read']);
		expect(browser && effectiveActions(browser, ['read', 'act', 'devtools'])).toEqual([
			'read',
			'act',
			'devtools',
		]);
		expect(BROWSER_DEFAULT_ACTIONS).not.toContain('devtools');
	});

	test('uses developer tools with the tools that need Use developer tools, each on a tab, neither only reading', () => {
		const devtools = (browser?.tools ?? []).filter((tool) => tool.action === 'devtools');
		expect(devtools.map((tool) => tool.name)).toEqual([
			'browser_devtools',
			'browser_download',
			'browser_evaluate',
		]);
		for (const tool of devtools) {
			expect(tool.inputSchema.required, tool.name).toContain('tab');
			expect(tool.readOnly, tool.name).toBeUndefined();
		}
	});

	test('acts on a page with the tools that need Click and type, each taking a ref', () => {
		const acting = (browser?.tools ?? []).filter((tool) => tool.action === 'act');
		expect(acting.map((tool) => tool.name)).toEqual([
			'browser_click',
			'browser_type',
			'browser_select',
		]);
		for (const tool of acting) {
			expect(tool.inputSchema.required, tool.name).toContain('ref');
			expect(tool.readOnly, tool.name).toBeUndefined();
			expect(tool.description, tool.name).toContain('An element is given by its ref');
		}
	});

	test('tells the agent the person may take over any of its tabs at any time, and to read one given back before acting in it', () => {
		const tool = (name: string) =>
			browser?.tools?.find((each) => each.name === name)?.description ?? '';
		expect(tool('browser_open')).toContain('The person may take over any tab of yours at any time');
		expect(tool('browser_open')).toContain('read it with browser_read before acting in it');
		expect(tool('browser_read')).toContain('a tab you handed them or they took over');
	});

	test('tells the agent a new tab and one handed over come with the link that opens it for the person, to send them', () => {
		const tool = (name: string) =>
			browser?.tools?.find((each) => each.name === name)?.description ?? '';
		expect(tool('browser_open')).toContain('the link where the person can watch it live');
		expect(tool('browser_hand_over')).toContain(
			'The answer has the link that opens the tab for them',
		);
	});

	test('tells the agent handing a tab over how it learns the person is done: told, in a chat of Personal Agent Proxy, or from them', () => {
		const handOver =
			browser?.tools?.find((each) => each.name === 'browser_hand_over')?.description ?? '';
		expect(handOver).toContain(
			'an agent of a chat in Personal Agent Proxy is told as they give it back, skip the step or close the tab, even after its turn ends; any other waits for them to say so.',
		);
	});

	test('says nothing of one site: its tools and actions are of any page, in the profile', () => {
		const said = [
			browser?.description ?? '',
			...(browser?.actions ?? []).map((action) => action.description ?? ''),
			...(browser?.tools ?? []).map((tool) => JSON.stringify(tool)),
		].map((text) => text.toLowerCase());
		for (const text of said) {
			expect(text).not.toMatch(/\bthe site\b/);
			expect(text).not.toContain('website');
		}
	});
});
