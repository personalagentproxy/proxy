/// <reference types="bun" />

import type {AgentLogin} from '@proxy/contracts/agents';
import type {
	BrowserTabView,
	BrowserView,
	Connection,
	CustomMcpServer,
} from '@proxy/contracts/connections';
import type {Member} from '@proxy/contracts/orgs';
import type {DataRecord} from '@proxy/contracts/records';
import type {DriveHistoryLoaded} from '@/components/drive-history';
import {DEFAULT_LOOK} from '@proxy/utils/harness';
import type {GitHubReach} from '@/lib/github';
import {afterEach, describe, expect, test, spyOn} from 'bun:test';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {createMemoryRouter, RouterProvider} from 'react-router';
import {ThemeProvider} from '@proxy/ui/components/theme-provider';
import {TooltipProvider} from '@proxy/ui/components/tooltip';
import {HumanSide} from '@/components/human-side';
import type {LoadedBy} from '@/hooks/use-loaded';
import {shouldRevalidateTabs} from '@/lib/page-tabs';
import {ConnectionPage} from '@/pages/connection-page';
import {later} from '@/lib/loader-utils';
import type {connectionLoader} from '@/loaders';
import {testHuman, testOrg} from '@/test-org';

afterEach(() => {
	cleanup();
});

// A mailbox of the person signed in, in an organization with Dana in it.
const mailbox: Connection = {
	id: 'conn-1',
	orgId: 'org-1',
	integrationId: 'email',
	account: 'alex@example.com',
	ownerUserId: 'user-1',
	owner: 'Alex',
	sharedWithEveryone: false,
	sharedWith: [],
	shared: false,
	builtIn: false,
	defaults: ['read'],
	tools: null,
	name: null,
	unavailable: [],
	notGranted: {},
	signInNeeded: false,
};

const dana: Member = {
	userId: 'user-2',
	name: 'Dana',
	email: 'dana@example.com',
	image: null,
	role: 'member',
	joinedAt: '2026-10-01T00:00:00.000Z',
};

const claude: AgentLogin = {
	id: 'agent-1',
	providerId: 'claude',
	name: 'Claude',
	username: 'claude-1',
	shared: false,
	createdById: 'user-1',
	createdBy: 'Alex',
	createdAt: '2026-10-01T00:00:00.000Z',
	lastActiveAt: null,
	revokedAt: null,
	grants: [],
};

// A drive as its page's loader gives it: where the person is in it, what is listed there, and the
// file shown over it.
type Drive = NonNullable<LoadedBy<typeof connectionLoader>['files']>;

// The connection's page at `entry`, loading `connection` once: a second load would show the
// loader ran again.
function renderConnectionPage(
	entry: string,
	connection: Connection = mailbox,
	agents: AgentLogin[] = [claude],
	vaultEntries: DataRecord[] | null = null,
	sandboxes: DataRecord[] | null = null,
	github: GitHubReach | null = null,
	files: Drive | null = null,
	history: DriveHistoryLoaded | null = null,
	vaultSecrets: DataRecord[] | null = vaultEntries === null ? null : [],
	mcpServer: CustomMcpServer | null = null,
	// A browser profile's tabs, or what gives them each time the page loads, as they change.
	browser: BrowserView | (() => BrowserView) | null = null,
) {
	const loads = {count: 0};
	const router = createMemoryRouter(
		[
			{
				id: 'human',
				loader: () => testHuman({...testOrg, memberCount: 2}),
				element: <HumanSide />,
				children: [
					{
						path: '/:org/connections/:id',
						loader: later(async () => {
							loads.count += 1;
							return {
								connection,
								connections: [connection],
								agents,
								entries: [],
								tasks: [],
								members: [dana],
								vaultEntries,
								vaultSecrets,
								sandboxes,
								github,
								files,
								history,
								mcpServer,
								browser: typeof browser === 'function' ? browser() : browser,
							};
						}),
						shouldRevalidate: shouldRevalidateTabs,
						element: <ConnectionPage />,
					},
				],
			},
		],
		{initialEntries: [entry]},
	);
	render(
		<ThemeProvider>
			<TooltipProvider>
				<RouterProvider router={router} />
			</TooltipProvider>
		</ThemeProvider>,
	);
	return loads;
}

// The page's tabs: links drawn as buttons, in their own navigation.
const nav = () => within(screen.getByRole('navigation', {name: 'Connection sections'}));
const tab = (name: string | RegExp) => nav().getByRole('button', {name});
const tabs = () =>
	nav()
		.getAllByRole('button')
		.map((one) => [one.textContent, one.getAttribute('aria-current')]);

describe('ConnectionPage', () => {
	test('its parts are tabs, one shown at a time, opening on Permissions', async () => {
		renderConnectionPage('/acme/connections/conn-1');

		expect(await screen.findByRole('checkbox', {name: 'Read by default'})).toBeDefined();
		expect(tabs()).toEqual([
			['Permissions', 'page'],
			['Sharing', null],
			['Recent activity', null],
		]);
		expect(screen.queryByText('People with access')).toBeNull();
		expect(screen.queryByRole('button', {name: 'Refresh activity'})).toBeNull();
	});

	test('every integration’s grid has an All row, not only a custom MCP server’s', async () => {
		renderConnectionPage('/acme/connections/conn-1');

		expect(
			(await screen.findByRole('checkbox', {name: 'All by default'})).getAttribute('aria-checked'),
		).toBe('mixed');
	});

	test('a tab shows its part alone, at an address of its own, without loading the page again', async () => {
		const loads = renderConnectionPage('/acme/connections/conn-1');
		await screen.findByRole('checkbox', {name: 'Read by default'});

		fireEvent.click(tab('Sharing'));
		expect(await screen.findByText('People with access')).toBeDefined();
		expect(screen.getByRole('button', {name: 'Add people'})).toBeDefined();
		expect(screen.queryByRole('checkbox', {name: 'Read by default'})).toBeNull();
		expect(tab('Sharing').getAttribute('href')).toBe('/acme/connections/conn-1?tab=sharing');

		fireEvent.click(tab('Recent activity'));
		expect(await screen.findByRole('button', {name: 'Refresh activity'})).toBeDefined();
		expect(screen.queryByText('People with access')).toBeNull();
		expect(loads.count).toBe(1);
	});

	test('Permissions is a grid of the actions by the default and the agents that reach it, each agent a link', async () => {
		const shared: AgentLogin = {...claude, id: 'agent-2', name: 'Team', shared: true};
		const revoked: AgentLogin = {
			...claude,
			id: 'agent-3',
			name: 'Gone',
			revokedAt: '2026-10-02T00:00:00.000Z',
		};
		renderConnectionPage('/acme/connections/conn-1', mailbox, [
			{...claude, grants: [{connectionId: 'conn-1', actionId: 'send', allowed: true}]},
			shared,
			revoked,
		]);

		expect(await screen.findByText(/Your agents get what Default says/)).toBeDefined();
		// A shared agent doesn't reach a connection that isn't everyone's, and a revoked one reaches nothing.
		expect(screen.getAllByRole('columnheader').map((heading) => heading.textContent)).toEqual([
			'Action',
			'Default',
			'Claude',
		]);
		expect(screen.getByRole('link', {name: 'Claude'}).getAttribute('href')).toBe(
			'/acme/agents/agent-1',
		);
		expect(
			screen.getByRole('checkbox', {name: 'Read by default'}).getAttribute('aria-checked'),
		).toBe('true');
		expect(
			screen.getByRole('checkbox', {name: 'Read for Claude'}).getAttribute('aria-checked'),
		).toBe('true');
		expect(
			screen.getByRole('checkbox', {name: 'Send by default'}).getAttribute('aria-checked'),
		).toBe('false');
		expect(
			screen
				.getByRole('checkbox', {name: 'Send for Claude, its own setting'})
				.getAttribute('aria-checked'),
		).toBe('true');
	});

	test('Chat, which the Chat page’s personas act through, has a column on every connection, changed by whoever changes its defaults', async () => {
		const chat: AgentLogin = {
			...claude,
			id: 'agent-chat',
			providerId: 'proxy',
			name: 'Chat',
			shared: true,
			createdById: null,
			createdBy: null,
		};
		renderConnectionPage('/acme/connections/conn-1', mailbox, [claude, chat]);

		expect(await screen.findByRole('checkbox', {name: 'Send for Chat'})).toBeDefined();
		expect(screen.getAllByRole('columnheader').map((heading) => heading.textContent)).toEqual([
			'Action',
			'Default',
			'Claude',
			'Chat',
		]);
		expect(
			screen.getByRole('checkbox', {name: 'Send for Chat'}).hasAttribute('data-disabled'),
		).toBe(false);
		cleanup();

		// Dana's mailbox, shared with the person by name: Dana's to change, Chat's settings there too.
		const danas: Connection = {
			...mailbox,
			ownerUserId: 'user-2',
			owner: 'Dana',
			sharedWith: [{userId: 'user-1', name: 'Alex'}],
			shared: true,
		};
		renderConnectionPage('/acme/connections/conn-1', danas, [chat]);

		expect(
			(await screen.findByRole('checkbox', {name: 'Send for Chat'})).hasAttribute('data-disabled'),
		).toBe(true);
	});

	test('the address opens the page on the tab it names', async () => {
		renderConnectionPage('/acme/connections/conn-1?tab=sharing');

		expect(await screen.findByText('People with access')).toBeDefined();
		expect(tabs().find(([, current]) => current === 'page')?.[0]).toBe('Sharing');
	});

	test('the person’s Sandboxes open on the sandboxes their agents made, and, never shared, have no Sharing tab', async () => {
		const sandbox: DataRecord = {
			id: 'sandbox-1',
			values: {
				name: 'site-build',
				state: 'Asleep',
				heldBy: '',
				lastUsedAt: '2026-10-21T00:00:00.000Z',
			},
			updatedAt: '2026-10-21T00:00:00.000Z',
		};
		renderConnectionPage(
			'/acme/connections/conn-1?tab=sharing',
			{...mailbox, integrationId: 'sandbox', defaults: ['read'], builtIn: true},
			[claude],
			null,
			[sandbox],
		);

		expect((await screen.findByRole('button', {name: /site-build/})).textContent).toContain(
			'Asleep',
		);
		expect(tabs()).toEqual([
			['Sandboxes1', 'page'],
			['Permissions', null],
			['Recent activity', null],
		]);

		fireEvent.click(tab('Permissions'));
		expect(await screen.findByRole('checkbox', {name: 'See sandboxes by default'})).toBeDefined();
		expect(screen.queryByRole('button', {name: /site-build/})).toBeNull();
	});

	test('the person’s drive opens on its files, a folder a link into it and a file a link that shows it, and, never shared, has no Sharing tab', async () => {
		const file = {
			parentId: null,
			path: null,
			shown: false,
			modifiedAt: '2026-10-21T00:00:00.000Z',
			trashedAt: null,
			makers: [],
		};
		renderConnectionPage(
			'/acme/connections/conn-1',
			{...mailbox, integrationId: 'files', defaults: ['readFiles'], builtIn: true},
			[claude],
			null,
			null,
			null,
			{
				place: {folder: null, file: null, trash: false, search: null},
				list: {
					files: [
						{
							...file,
							id: 'folder-1',
							name: 'Reports',
							folder: true,
							version: null,
							type: null,
							size: null,
						},
						{
							...file,
							id: 'file-1',
							name: 'pricing.md',
							folder: false,
							version: 'v2',
							type: 'text/markdown',
							size: 2048,
							makers: [
								{
									kind: 'persona' as const,
									id: 'persona-1',
									name: 'General',
									look: DEFAULT_LOOK,
									color: 'blue' as const,
								},
								{kind: 'agent' as const, id: 'agent-1', name: 'Claude Code', providerId: 'claude'},
							],
						},
					],
					trail: [],
				},
				shown: null,
			},
		);

		expect((await screen.findByRole('link', {name: /Reports/})).getAttribute('href')).toBe(
			'/acme/connections/conn-1?folder=folder-1',
		);
		const row = screen.getByRole('link', {name: /pricing\.md/});
		expect(row.getAttribute('href')).toBe('/acme/connections/conn-1?file=file-1');
		expect(row.textContent).toContain('2 KB');
		// The agents that made it, by their heads, named for whoever can't see them.
		expect(within(row).getByLabelText('Made by General and Claude Code')).toBeTruthy();
		expect(
			within(screen.getByRole('link', {name: /Reports/})).queryByLabelText(/Made by/),
		).toBeNull();
		expect(tabs()).toEqual([
			['Files', 'page'],
			['Permissions', null],
			['Recent activity', null],
		]);
		expect(screen.getByRole('button', {name: 'Upload'})).toBeTruthy();
	});

	test('a file of a drive opens over its folder with its versions, each saved or given back, and who made it', async () => {
		const file = {
			id: 'file-1',
			name: 'pricing.md',
			folder: false,
			parentId: null,
			path: null,
			version: 'v2',
			type: 'text/markdown',
			size: 2048,
			shown: false,
			modifiedAt: '2026-10-21T00:00:00.000Z',
			trashedAt: null,
			makers: [],
		};
		const version = {
			size: 2048,
			type: 'text/markdown',
			at: '2026-10-21T00:00:00.000Z',
			restored: false,
		};
		renderConnectionPage(
			'/acme/connections/conn-1?file=file-1',
			{...mailbox, integrationId: 'files', defaults: ['readFiles'], builtIn: true},
			[claude],
			null,
			null,
			null,
			{
				place: {folder: null, file: 'file-1', trash: false, search: null},
				list: {files: [file], trail: []},
				shown: {
					file,
					trail: [],
					versions: [
						{
							...version,
							id: 'v2',
							current: true,
							name: 'pricing.md',
							by: {
								kind: 'persona' as const,
								id: 'persona-1',
								name: 'General',
								look: DEFAULT_LOOK,
								color: 'blue' as const,
								task: {id: 'task-1', title: 'Tidy the pricing notes'},
							},
						},
						{
							...version,
							id: 'v1',
							current: false,
							name: 'pricing draft.md',
							by: {kind: 'person' as const, name: 'Alex', email: 'alex@example.com', image: null},
						},
					],
				},
			},
		);

		const dialog = await screen.findByRole('dialog');
		expect(dialog.textContent).toContain('text/markdown · 2 KB');
		// A row a version: what the file was called then, its size, when, who made it, and whether it is held now.
		const rows = within(dialog).getAllByRole('listitem');
		expect(rows[0]?.textContent).toContain('pricing.md');
		expect(rows[0]?.textContent).toContain('GeneralTidy the pricing notes');
		expect(rows[0]?.textContent).toContain('Current');
		expect(rows[1]?.textContent).toContain('pricing draft.md');
		expect(rows[1]?.textContent).toContain('Alex');
		expect(rows[1]?.textContent).not.toContain('Current');
		expect(
			within(dialog).getByRole('link', {name: 'Tidy the pricing notes'}).getAttribute('href'),
		).toBe('/acme/activity/tasks/task-1');
		expect(
			within(dialog)
				.getAllByRole('button', {name: 'Download'})
				.map((link) => link.getAttribute('href')),
		).toEqual(['/api/orgs/acme/connections/conn-1/files/file-1/content']);
		expect(
			within(dialog)
				.getAllByRole('button', {name: 'Download this version'})
				.map((link) => link.getAttribute('href')),
		).toEqual([
			'/api/orgs/acme/connections/conn-1/files/file-1/content?version=v2',
			'/api/orgs/acme/connections/conn-1/files/file-1/content?version=v1',
		]);
		// The version it holds is marked; one before it can be given back.
		expect(within(dialog).getAllByRole('button', {name: 'Restore this version'})).toHaveLength(1);
		expect(within(dialog).getByText('Current')).toBeTruthy();
	});

	test('a search of a drive lists what its name is in, each with where it is, and keeps the search while a file is shown', async () => {
		const found = {
			folder: false,
			version: 'v1',
			type: 'text/markdown',
			size: 2048,
			shown: false,
			modifiedAt: '2026-10-21T00:00:00.000Z',
			trashedAt: null,
			makers: [],
		};
		renderConnectionPage(
			'/acme/connections/conn-1?folder=folder-1&q=pricing',
			{...mailbox, integrationId: 'files', defaults: ['readFiles'], builtIn: true},
			[claude],
			null,
			null,
			null,
			{
				place: {folder: 'folder-1', file: null, trash: false, search: 'pricing'},
				list: {
					files: [
						{...found, id: 'file-1', name: 'pricing.md', parentId: 'folder-1', path: 'Reports'},
						{
							...found,
							id: 'file-2',
							name: 'pricing-2026.md',
							parentId: 'folder-2',
							path: 'Reports / 2026',
						},
					],
					trail: [{id: 'folder-1', name: 'Reports'}],
				},
				shown: null,
			},
		);

		const deep = await screen.findByRole('link', {name: /pricing-2026\.md/});
		expect(deep.textContent).toContain('Reports / 2026');
		expect(deep.getAttribute('href')).toBe(
			'/acme/connections/conn-1?folder=folder-1&q=pricing&file=file-2',
		);
		expect((screen.getByLabelText('Search this folder') as HTMLInputElement).value).toBe('pricing');
	});

	test('a file or a folder is moved by opening the folder it goes into, from where it is now', async () => {
		const realFetch = globalThis.fetch;
		const calls: Array<[string, string, string | undefined]> = [];
		const folder = (id: string, name: string, parentId: string | null) => ({
			id,
			name,
			folder: true,
			parentId,
			path: null,
			version: null,
			type: null,
			size: null,
			shown: false,
			modifiedAt: '2026-10-21T00:00:00.000Z',
			trashedAt: null,
			makers: [],
		});
		const file = {...folder('file-1', 'pricing.md', null), folder: false, version: 'v1'};
		globalThis.fetch = ((input: string, init?: RequestInit) => {
			calls.push([
				init?.method ?? 'GET',
				input,
				typeof init?.body === 'string' ? init.body : undefined,
			]);
			if (init?.method === 'PATCH') {
				return Promise.resolve(Response.json({file: {...file, parentId: 'folder-1'}}));
			}
			return Promise.resolve(
				Response.json(
					input.includes('parent=folder-1')
						? {
								files: [folder('folder-2', '2026', 'folder-1')],
								trail: [{id: 'folder-1', name: 'Reports'}],
							}
						: {files: [folder('folder-1', 'Reports', null), file], trail: []},
				),
			);
		}) as typeof fetch;
		renderConnectionPage(
			'/acme/connections/conn-1',
			{...mailbox, integrationId: 'files', defaults: ['readFiles'], builtIn: true},
			[claude],
			null,
			null,
			null,
			{
				place: {folder: null, file: null, trash: false, search: null},
				list: {files: [folder('folder-1', 'Reports', null), file], trail: []},
				shown: null,
			},
		);

		fireEvent.contextMenu(await screen.findByRole('link', {name: /pricing\.md/}));
		fireEvent.click(await screen.findByRole('menuitem', {name: 'Move to…'}));
		const dialog = await screen.findByRole('dialog');
		// It opens where the file is, which is no place to move it to; only folders are offered.
		const move = within(dialog).getByRole('button', {name: 'Move here'}) as HTMLButtonElement;
		expect(move.disabled).toBe(true);
		fireEvent.click(await within(dialog).findByRole('button', {name: /Reports/}));
		expect(await within(dialog).findByRole('button', {name: /2026/})).toBeTruthy();
		expect(within(dialog).queryByText('pricing.md', {selector: 'li *'})).toBeNull();
		await waitFor(() => expect(move.disabled).toBe(false));

		fireEvent.click(move);

		await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
		expect(calls.filter(([method]) => method === 'PATCH')).toEqual([
			[
				'PATCH',
				'/api/orgs/acme/connections/conn-1/files/file-1',
				JSON.stringify({parent: 'folder-1'}),
			],
		]);
		globalThis.fetch = realFetch;
	});

	test('a Google connection’s File history lists the files changed through it, and one opens with its versions and changes', async () => {
		const google = {...mailbox, integrationId: 'google', defaults: ['readFiles']};
		const agent = {
			kind: 'agent' as const,
			id: 'agent-1',
			name: 'Claude',
			providerId: 'claude',
			task: {id: 'task-1', title: 'Fill in the budget'},
		};
		const files = [
			{
				id: 'sheet-1',
				name: 'Budget 2026',
				at: '2026-10-21T00:00:00.000Z',
				kind: 'edit' as const,
				by: agent,
			},
		];
		renderConnectionPage(
			'/acme/connections/conn-1?tab=history',
			google,
			[claude],
			null,
			null,
			null,
			null,
			{files, file: null, shown: null, error: null},
		);

		const row = await screen.findByRole('link', {name: /Budget 2026/});
		expect(tabs()).toEqual([
			['Permissions', null],
			['File history', 'page'],
			['Sharing', null],
			['Recent activity', null],
		]);
		expect(row.textContent).toContain('Edited');
		expect(row.textContent).toContain('Claude');
		expect(row.getAttribute('href')).toBe('/acme/connections/conn-1?tab=history&file=sheet-1');
	});

	test('a Drive file’s history gives a version back and undoes a change with exact cells, each once the person confirms', async () => {
		const realFetch = globalThis.fetch;
		const calls: Array<[string, string, string | undefined]> = [];
		globalThis.fetch = ((input: string, init?: RequestInit) => {
			calls.push([
				init?.method ?? 'GET',
				input,
				typeof init?.body === 'string' ? init.body : undefined,
			]);
			return Promise.resolve(new Response(null, {status: 204}));
		}) as typeof fetch;
		const dana = {kind: 'person' as const, name: 'Dana', email: 'dana@example.com', image: null};
		const agent = {
			kind: 'agent' as const,
			id: 'agent-1',
			name: 'Claude',
			providerId: 'claude',
			task: {id: 'task-1', title: 'Fill in the budget'},
		};
		const version = {type: 'application/pdf', pinned: false, origin: 'before' as const, by: agent};
		const at = '2026-10-21T00:00:00.000Z';
		renderConnectionPage(
			'/acme/connections/conn-1?tab=history&file=sheet-1',
			{...mailbox, integrationId: 'google', defaults: ['readFiles']},
			[claude],
			null,
			null,
			null,
			null,
			{
				files: [{id: 'sheet-1', name: 'Budget 2026', at, kind: 'edit', by: agent}],
				file: 'sheet-1',
				error: null,
				shown: {
					file: {
						id: 'sheet-1',
						name: 'Budget 2026',
						link: 'https://docs.google.com/spreadsheets/d/sheet-1',
						google: true,
					},
					versions: [
						{...version, id: 'v2', at, kept: 'here', size: 2048, restorable: false},
						{...version, id: 'v1', at, kept: 'drive', size: null, restorable: false, by: dana},
					],
					changes: [
						{
							id: 'c2',
							at,
							kind: 'edit',
							name: 'Budget 2026',
							beforeName: null,
							moved: false,
							by: agent,
							cells: {tab: 'Q1', range: 'B2:B3'},
						},
						{
							id: 'c1',
							at,
							kind: 'move',
							name: 'Budget 2026',
							beforeName: 'Budget',
							moved: false,
							by: dana,
							cells: null,
						},
						{
							id: 'c0',
							at,
							kind: 'move',
							name: 'Budget',
							beforeName: null,
							moved: true,
							by: agent,
							cells: null,
						},
					],
				},
			},
		);

		const dialog = await screen.findByRole('dialog');
		const versions = within(within(dialog).getByRole('region', {name: 'Versions'})).getAllByRole(
			'listitem',
		);
		expect(versions[0]?.textContent).toContain('Kept here · 2 KB');
		expect(versions[0]?.textContent).toContain('ClaudeFill in the budget');
		// A Sheet's version, kept here or only in Drive, is given back from Drive's own version history.
		expect(versions[0]?.textContent).toContain('File > Version history');
		expect(versions[1]?.textContent).toContain('Only in Drive');
		expect(versions[1]?.textContent).toContain('File > Version history');
		expect(
			within(versions[1] as HTMLElement)
				.getByRole('link', {name: 'the file'})
				.getAttribute('href'),
		).toBe('https://docs.google.com/spreadsheets/d/sheet-1');
		expect(within(dialog).queryAllByRole('button', {name: 'Restore this version'})).toEqual([]);
		const changes = within(within(dialog).getByRole('region', {name: 'Changes'})).getAllByRole(
			'listitem',
		);
		expect(changes[0]?.textContent).toContain('Cells B2:B3 of “Q1” edited');
		expect(changes[1]?.textContent).toContain('Renamed from “Budget”');
		expect(changes[2]?.textContent).toContain('Moved to another folder');
		expect(within(dialog).getAllByRole('button', {name: 'Undo this change'})).toHaveLength(1);

		// Nothing is sent until the person confirms.
		fireEvent.click(within(dialog).getByRole('button', {name: 'Undo this change'}));
		const confirm = await screen.findByRole('button', {name: 'Undo'});
		expect(calls.filter(([method]) => method === 'POST')).toEqual([]);
		fireEvent.click(confirm);

		await waitFor(() => expect(calls.filter(([method]) => method === 'POST')).toHaveLength(1));
		expect(calls.filter(([method]) => method === 'POST')).toEqual([
			[
				'POST',
				'/api/orgs/acme/connections/conn-1/drive-history/sheet-1/changes/c2/undo',
				undefined,
			],
		]);
		globalThis.fetch = realFetch;
	});

	test('a GitHub connection opens on its permissions, the repositories it reaches, by the account the app is installed on, a tab after', async () => {
		renderConnectionPage(
			'/acme/connections/conn-1',
			{...mailbox, integrationId: 'github', account: 'alexkim', defaults: ['read']},
			[claude],
			null,
			null,
			{
				installations: [
					{
						account: 'acme',
						accountType: 'Organization',
						all: true,
						settingsUrl: 'https://github.com/organizations/acme/settings/installations/11',
						repositories: [
							{
								fullName: 'acme/api',
								visibility: 'Public',
								pushedAt: null,
								url: 'https://github.com/acme/api',
							},
						],
						more: false,
					},
				],
				installUrl: 'https://github.com/apps/personal-agent-proxy/installations/new',
			},
		);

		expect(await screen.findByRole('checkbox', {name: 'All by default'})).toBeDefined();
		expect(tabs()).toEqual([
			['Permissions', 'page'],
			['Repositories1', null],
			['Sharing', null],
			['Recent activity', null],
		]);
		expect(screen.queryByRole('button', {name: /acme\/api/})).toBeNull();

		fireEvent.click(tab(/Repositories/));
		expect(await screen.findByRole('button', {name: /acme\/api/})).toBeDefined();
		expect(screen.getByRole('link', {name: 'Add repositories'})).toBeDefined();
	});

	const profile: Connection = {
		...mailbox,
		integrationId: 'browser',
		account: 'Acme',
		name: null,
		builtIn: true,
		defaults: ['read', 'act'],
	};

	// The profile's page at `entry`, its Browser tab unless the address names another, with its
	// browser's tabs as given, or as `browser` gives them each time the page loads.
	// Where the profile's browsers reach the web from, as a profile that browses from the cloud is told.
	const FROM_CLOUD = {offered: true, on: false, computers: []};
	const renderProfile = (
		browser: BrowserView | (() => BrowserView),
		entry = '/acme/connections/conn-1',
	) =>
		renderConnectionPage(
			entry,
			profile,
			[claude],
			null,
			null,
			null,
			null,
			null,
			null,
			null,
			browser,
		);

	// The page with one tab's popup open, as an agent's link opens it.
	const linkTo = (tabId: string) => `/acme/connections/conn-1?tab=browser&live=${tabId}`;

	const ownTab: BrowserTabView = {
		id: 'tab-1',
		controller: 'person',
		agentsTab: false,
		task: null,
		reason: null,
		url: 'https://accounts.example.org/sign-in',
		title: 'Sign in',
		asleep: false,
		computer: null,
	};
	const handedTab: BrowserTabView = {
		id: 'tab-2',
		controller: 'person',
		agentsTab: true,
		task: 'Order the blue socks',
		reason: 'The cart holds 2 items, $34.10 in all: place the order.',
		url: 'https://shop.example.com/checkout',
		title: 'Checkout',
		asleep: false,
		computer: null,
	};
	const agentsTab: BrowserTabView = {
		id: 'tab-3',
		controller: 'agent',
		agentsTab: true,
		task: 'Check the account',
		reason: null,
		url: 'https://bank.example.org/',
		title: '',
		asleep: false,
		computer: null,
	};
	const asleepTab: BrowserTabView = {
		...agentsTab,
		id: 'tab-5',
		task: 'Find the order',
		url: 'https://shop.example.com/orders',
		title: 'Orders',
		asleep: true,
	};
	const takenTab: BrowserTabView = {
		...agentsTab,
		id: 'tab-6',
		controller: 'person',
		task: 'Download the statements',
		url: 'https://bank.example.org/statements',
		title: 'Statements',
	};

	// What the page asked the api for, by address and method, the api answering `answer`.
	async function requests(click: () => void, answer: unknown = {tabs: [], egress: FROM_CLOUD}) {
		const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify(answer), {headers: {'content-type': 'application/json'}}),
		);
		try {
			click();
			await waitFor(() => expect(fetch).toHaveBeenCalled());
			return fetch.mock.calls.map(([url, options]) => [String(url), options?.method]);
		} finally {
			fetch.mockRestore();
		}
	}

	// The list of the profile's tabs, and its rows, each as its name, its status and its site.
	const list = () => within(screen.getByRole('list', {name: 'Tabs'}));
	const rows = () =>
		list()
			.getAllByRole('listitem')
			.map((row) => row.textContent);
	const popup = () => within(screen.getByRole('dialog'));
	// Waits for the popup to close, looking again every 25ms for a second at most. Testing Library's
	// waitFor never returns while base-ui's dialog closes under happy-dom, its own looking again
	// starved, though the dialog closes as in a browser.
	async function popupClosed() {
		for (let tries = 0; tries < 40 && screen.queryByRole('dialog') !== null; tries += 1) {
			await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
		}
		expect(screen.queryByRole('dialog')).toBeNull();
	}

	test('a browser profile opens on its browser, for its owner, offering to open a tab, its permissions read and act on pages, and never shared', async () => {
		renderProfile({tabs: [], egress: FROM_CLOUD});

		expect(await screen.findByRole('button', {name: 'Open a tab'})).toBeDefined();
		expect(screen.getByText(/each tab in a browser of its own/)).toBeDefined();
		expect(screen.queryByRole('list', {name: 'Tabs'})).toBeNull();
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(screen.queryByRole('button', {name: /Sign in/})).toBeNull();
		expect(screen.queryByText(/Disconnect it and connect it again/)).toBeNull();
		expect(tabs()).toEqual([
			['Browser', 'page'],
			['Permissions', null],
			['Recent activity', null],
		]);
		fireEvent.click(tab('Permissions'));
		expect(await screen.findByText('Read pages')).toBeDefined();
	});

	test('Open a tab opens a new tab of the person’s, and its popup once it is listed', async () => {
		let current: BrowserTabView[] = [];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}));
		const open = await screen.findByRole('button', {name: 'Open a tab'});

		current = [ownTab];
		expect(await requests(() => fireEvent.click(open), {id: 'tab-1'})).toEqual([
			['/api/orgs/acme/connections/conn-1/browser/tabs', 'POST'],
		]);
		expect(await screen.findByRole('dialog')).toBeDefined();
		expect(popup().getByText('Sign in')).toBeDefined();
		expect(popup().getByText('Your tab')).toBeDefined();
		expect(popup().getByRole('img', {name: 'The tab'})).toBeDefined();
		expect(popup().getByRole('button', {name: 'Done'})).toBeDefined();
	});

	test('lists every tab, what needs the person first, then theirs, then agents’ at work, then asleep, newest first among each', async () => {
		renderProfile({tabs: [ownTab, handedTab, agentsTab, asleepTab, takenTab], egress: FROM_CLOUD});
		await screen.findByRole('list', {name: 'Tabs'});

		expect(rows()).toEqual([
			'CheckoutWaiting for you · The cart holds 2 items, $34.10 in all: place the order.shop.example.com',
			'StatementsTaken over · Download the statementsbank.example.org',
			'Sign inYour tabaccounts.example.org',
			'bank.example.orgAgent working · Check the account',
			'OrdersAsleep · Find the ordershop.example.com',
		]);
		expect(screen.getByRole('button', {name: 'Refresh'})).toBeDefined();
		expect(screen.getByRole('button', {name: 'Open a tab'})).toBeDefined();
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	test('a tab waiting for the person is marked with the attention color, and none other', async () => {
		renderProfile({
			tabs: [ownTab, handedTab, agentsTab, {...ownTab, id: 'tab-4', asleep: true}],
			egress: FROM_CLOUD,
		});
		await screen.findByRole('list', {name: 'Tabs'});
		const [waiting, ...others] = list().getAllByRole('listitem');

		expect(within(waiting!).getByText('Waiting for you').className).toContain('text-attention');
		expect(waiting!.querySelector('.bg-attention')).not.toBeNull();
		for (const other of others) {
			expect(other.querySelector('.bg-attention, .text-attention')).toBeNull();
		}
		expect(screen.getByText('Your tab, asleep')).toBeDefined();
	});

	test('a row opens its tab’s popup, at an address of its own, without loading the page again; Minimize closes it, changing nothing', async () => {
		const loads = renderProfile({tabs: [agentsTab], egress: FROM_CLOUD});
		fireEvent.click(await screen.findByRole('button', {name: /bank\.example\.org/}));

		expect(await screen.findByRole('dialog')).toBeDefined();
		expect(popup().getByText('bank.example.org · Agent working · Check the account')).toBeDefined();
		expect(popup().getByRole('img', {name: 'The agent’s tab'})).toBeDefined();
		expect(popup().getByText('Watching')).toBeDefined();
		expect(popup().getByRole('button', {name: 'Take control'})).toBeDefined();
		expect(popup().queryByRole('button', {name: 'Close tab'})).toBeNull();
		expect(loads.count).toBe(1);

		const fetch = spyOn(globalThis, 'fetch');
		try {
			fireEvent.click(popup().getByRole('button', {name: 'Minimize'}));
			await popupClosed();
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});

	test('an agent’s link opens the page with the tab’s popup open', async () => {
		renderProfile({tabs: [ownTab, agentsTab], egress: FROM_CLOUD}, linkTo('tab-3'));
		expect(await screen.findByRole('dialog')).toBeDefined();
		expect(popup().getByText('Watching')).toBeDefined();
		expect(popup().getByText('bank.example.org · Agent working · Check the account')).toBeDefined();

		fireEvent.click(popup().getByRole('button', {name: 'Minimize'}));
		await popupClosed();
		expect(tabs()[0]).toEqual(['Browser', 'page']);
		expect(rows()).toHaveLength(2);
	});

	test('a link to a tab no longer open says so in place of the popup', async () => {
		renderProfile({tabs: [ownTab], egress: FROM_CLOUD}, linkTo('tab-9'));
		expect(await screen.findByText('This tab isn’t open any more')).toBeDefined();
		expect(screen.queryByRole('img')).toBeNull();
		expect(screen.queryByRole('button', {name: 'Take control'})).toBeNull();
	});

	test('pressing an agent’s tab only watched points to Take control, flashing it anew for each press', async () => {
		renderProfile({tabs: [agentsTab], egress: FROM_CLOUD}, linkTo('tab-3'));
		const view = await screen.findByRole('img', {name: 'The agent’s tab'});
		expect(document.querySelector('[data-take-control-hint]')).toBeNull();

		fireEvent.pointerDown(view, {button: 0, buttons: 1, pointerId: 1});
		expect(await popup().findByText('Take control to click and type')).toBeDefined();
		expect(popup().queryByText('Watching')).toBeNull();
		const first = document.querySelector('[data-take-control-hint]');
		expect(first).not.toBeNull();

		fireEvent.pointerDown(view, {button: 0, buttons: 1, pointerId: 1});
		await waitFor(() => expect(document.querySelector('[data-take-control-hint]')).not.toBe(first));
		expect(document.querySelectorAll('[data-take-control-hint]')).toHaveLength(1);
	});

	test('Take control takes the agent’s tab at once, asking nothing first, and the view becomes the person’s', async () => {
		let current = [agentsTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-3'));
		const take = await screen.findByRole('button', {name: 'Take control'});

		current = [{...agentsTab, controller: 'person'}];
		expect(await requests(() => fireEvent.click(take))).toEqual([
			['/api/orgs/acme/connections/conn-1/browser/tabs/tab-3/take', 'POST'],
		]);
		expect(await popup().findByText('You’re in control')).toBeDefined();
		expect(popup().getByRole('img', {name: 'The tab'})).toBeDefined();
		expect(popup().queryByRole('img', {name: 'The agent’s tab'})).toBeNull();
		expect(popup().getByRole('button', {name: 'Give it back'})).toBeDefined();
		expect(popup().getByRole('button', {name: 'Close tab'})).toBeDefined();
		expect(screen.getAllByRole('dialog')).toHaveLength(1);
	});

	test('an agent’s tab asleep says where it is asleep, and is still taken with Take control', async () => {
		renderProfile({tabs: [asleepTab], egress: FROM_CLOUD}, linkTo('tab-5'));
		expect(await screen.findByText('Asleep at Orders')).toBeDefined();
		expect(popup().queryByRole('img')).toBeNull();
		expect(
			await requests(() => fireEvent.click(popup().getByRole('button', {name: 'Take control'}))),
		).toEqual([['/api/orgs/acme/connections/conn-1/browser/tabs/tab-5/take', 'POST']]);
	});

	test('a tab the person took is given back, its popup going on watching it', async () => {
		let current = [takenTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-6'));
		expect(await screen.findByText(/The agent waits until you give it back/)).toBeDefined();
		expect(popup().queryByRole('button', {name: 'Done'})).toBeNull();

		current = [{...takenTab, controller: 'agent'}];
		expect(
			await requests(() => fireEvent.click(popup().getByRole('button', {name: 'Give it back'}))),
		).toEqual([['/api/orgs/acme/connections/conn-1/browser/tabs/tab-6/done', 'POST']]);
		expect(await popup().findByText('Watching')).toBeDefined();
		expect(popup().getByRole('img', {name: 'The agent’s tab'})).toBeDefined();
	});

	test('a tab the person took is closed with Close tab, closing its popup', async () => {
		let current = [takenTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-6'));
		const close = await screen.findByRole('button', {name: 'Close tab'});

		current = [];
		expect(await requests(() => fireEvent.click(close))).toEqual([
			['/api/orgs/acme/connections/conn-1/browser/tabs/tab-6', 'DELETE'],
		]);
		await popupClosed();
		expect(screen.getByText('Closed the tab, saving your sign-ins')).toBeDefined();
	});

	test('a tab handed over says what the agent asks, and Done gives it back, closing its popup', async () => {
		let current = [handedTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-2'));
		expect(await screen.findByText('“Order the blue socks” asks you:')).toBeDefined();
		expect(
			popup().getByText('The cart holds 2 items, $34.10 in all: place the order.'),
		).toBeDefined();
		expect(popup().getByRole('button', {name: 'Close tab'})).toBeDefined();

		current = [{...handedTab, controller: 'agent', reason: null}];
		expect(
			await requests(() => fireEvent.click(popup().getByRole('button', {name: 'Done'}))),
		).toEqual([['/api/orgs/acme/connections/conn-1/browser/tabs/tab-2/done', 'POST']]);
		await popupClosed();
		expect(screen.getByText('Gave the tab back to the agent, saving your sign-ins')).toBeDefined();
	});

	test('a tab handed over can be skipped instead, given back without doing it, closing its popup', async () => {
		let current = [handedTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-2'));
		expect(await screen.findByText('“Order the blue socks” asks you:')).toBeDefined();

		current = [{...handedTab, controller: 'agent', reason: null}];
		expect(
			await requests(() => fireEvent.click(popup().getByRole('button', {name: 'Skip'}))),
		).toEqual([['/api/orgs/acme/connections/conn-1/browser/tabs/tab-2/skip', 'POST']]);
		await popupClosed();
		expect(
			screen.getByText('Gave the tab back without doing it: the agent is told it wasn’t done'),
		).toBeDefined();
	});

	test('only a tab handed over has Skip', async () => {
		renderProfile(() => ({tabs: [takenTab], egress: FROM_CLOUD}), linkTo('tab-6'));
		expect(await screen.findByRole('button', {name: 'Give it back'})).toBeDefined();
		expect(popup().queryByRole('button', {name: 'Skip'})).toBeNull();
	});

	test('the person’s own tab is finished with Done, saving their sign-ins and closing it', async () => {
		let current = [ownTab];
		renderProfile(() => ({tabs: current, egress: FROM_CLOUD}), linkTo('tab-1'));
		expect(await screen.findByText(/then press Done to save your sign-ins/)).toBeDefined();
		expect(popup().getByText('Your tab')).toBeDefined();
		expect(popup().queryByRole('button', {name: 'Close tab'})).toBeNull();
		expect(popup().queryByRole('button', {name: 'Take control'})).toBeNull();

		current = [];
		expect(
			await requests(() => fireEvent.click(popup().getByRole('button', {name: 'Done'}))),
		).toEqual([['/api/orgs/acme/connections/conn-1/browser/tabs/tab-1/done', 'POST']]);
		await popupClosed();
	});

	const MAC = {id: '0b6b3a52-3d0e-4f1c-9a43-6f1b2c3d4e5f', name: 'Dana’s MacBook'};
	const STUDIO = {id: '5f4e3d2c-1b6f-4a34-8c1e-0d3a5b2c6b0b', name: 'Studio'};

	test('browsing from the person’s computer is off to start with, and turned on on the profile’s page', async () => {
		renderProfile({tabs: [], egress: FROM_CLOUD});
		const box = await screen.findByRole('checkbox', {name: 'Browse from your computer'});
		expect(box.getAttribute('aria-checked')).toBe('false');
		expect(screen.queryByText(/Browsers start from/)).toBeNull();

		const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({offered: true, on: true, computers: [MAC]}), {
				headers: {'content-type': 'application/json'},
			}),
		);
		try {
			fireEvent.click(box);
			await waitFor(() => expect(fetch).toHaveBeenCalled());
			const [url, options] = fetch.mock.calls[0] ?? [];
			expect([String(url), options?.method, options?.body]).toEqual([
				'/api/orgs/acme/connections/conn-1/browser/egress',
				'PUT',
				JSON.stringify({on: true}),
			]);
		} finally {
			fetch.mockRestore();
		}
	});

	test('on, it says which computer browsers start from, the one turned to last first', async () => {
		renderProfile({tabs: [], egress: {offered: true, on: true, computers: [MAC, STUDIO]}});
		expect(
			await screen.findByText(
				'Browsers start from Dana’s MacBook, the one you turned to last. Also online: Studio.',
			),
		).toBeDefined();
		expect(
			screen
				.getByRole('checkbox', {name: 'Browse from your computer'})
				.getAttribute('aria-checked'),
		).toBe('true');
	});

	test('on with none of the person’s computers online, it says no browser can start', async () => {
		renderProfile({tabs: [], egress: {offered: true, on: true, computers: []}});
		expect(await screen.findByText(/None of your computers is online/)).toBeDefined();
	});

	test('where the server doesn’t offer it, it isn’t shown', async () => {
		renderProfile({tabs: [], egress: {offered: false, on: false, computers: []}});
		expect(await screen.findByRole('button', {name: 'Open a tab'})).toBeDefined();
		expect(screen.queryByRole('checkbox', {name: 'Browse from your computer'})).toBeNull();
	});

	test('a tab says which computer it browses from', async () => {
		renderProfile({
			tabs: [{...agentsTab, computer: MAC.name}],
			egress: {offered: true, on: true, computers: [MAC]},
		});
		expect(await screen.findAllByText(/· from Dana’s MacBook/)).not.toHaveLength(0);
	});

	test('in the desktop app, it says whether this computer carries browsing, and offers turning to it', async () => {
		const claimed: string[] = [];
		window.personalAgentProxyDesktop = {
			updateReady: async () => null,
			onUpdateReady: () => () => undefined,
			restart: () => undefined,
			egress: {
				status: async () => ({enabled: true, state: 'online', device: STUDIO}),
				setEnabled: async (enabled) => ({enabled, state: 'online', device: STUDIO}),
				claim: async () => {
					claimed.push(STUDIO.id);
					return {enabled: true, state: 'online', device: STUDIO};
				},
				onStatus: () => () => undefined,
			},
		};
		try {
			renderProfile({tabs: [], egress: {offered: true, on: true, computers: [MAC, STUDIO]}});
			expect(await screen.findByText(/Let Studio carry browsing/)).toBeDefined();
			expect(screen.getByText('· Online.')).toBeDefined();
			fireEvent.click(screen.getByRole('button', {name: 'Browse from this computer'}));
			await waitFor(() => expect(claimed).toEqual([STUDIO.id]));
		} finally {
			delete window.personalAgentProxyDesktop;
		}
	});
});

describe('a vault’s page', () => {
	const ownVault: Connection = {
		...mailbox,
		integrationId: 'vault',
		account: 'Acme',
		defaults: ['readEntries'],
		builtIn: true,
	};
	const madeVault: Connection = {...ownVault, name: 'Finance', builtIn: false};
	const entry = (id: string, values: Record<string, string>): DataRecord => ({
		id,
		values,
		updatedAt: '2026-10-21T00:00:00.000Z',
	});
	const home = entry('entry-1', {
		title: 'Home',
		type: 'Address',
		content: '1 Main St\n10115 Berlin',
	});

	test('opens on its entries, the first of its tabs, each by its title, with its type and the first line of its content', async () => {
		renderConnectionPage('/acme/connections/conn-1', ownVault, [claude], [home]);

		const row = await screen.findByRole('button', {name: /Home/});
		expect(row.textContent).toContain('Address');
		expect(row.textContent).toContain('1 Main St');
		expect(row.textContent).not.toContain('Berlin');
		expect(tabs()).toEqual([
			['Entries1', 'page'],
			['Secrets0', null],
			['Permissions', null],
			['Recent activity', null],
		]);
		expect(screen.getByText('What your agents should know about you')).toBeDefined();
	});

	test('a vault a member made has Sharing beside its entries, and says what it is for while it is empty', async () => {
		renderConnectionPage('/acme/connections/conn-1', madeVault, [claude], []);

		expect(
			await screen.findByText(/everyone who uses this vault should know, or let them keep/),
		).toBeDefined();
		expect(tabs().map(([label]) => label)).toEqual([
			'Entries0',
			'Secrets0',
			'Permissions',
			'Sharing',
			'Recent activity',
		]);

		fireEvent.click(tab('Permissions'));
		expect(await screen.findByRole('checkbox', {name: 'Read entries by default'})).toBeDefined();
		expect(
			screen.queryByText(/everyone who uses this vault should know, or let them keep/),
		).toBeNull();
	});

	test('a new entry needs something written, its type alone is not enough', async () => {
		renderConnectionPage(
			'/acme/connections/conn-1',
			ownVault,
			[claude],
			[entry('entry-2', {title: 'Phone', type: 'Phone number', content: ''})],
		);

		fireEvent.click(await screen.findByRole('button', {name: 'Add entry'}));
		const save = await screen.findByRole('button', {name: 'Save'});
		expect(save).toHaveProperty('disabled', true);
		fireEvent.change(screen.getByLabelText('Title'), {target: {value: 'Shoe size'}});
		expect(save).toHaveProperty('disabled', false);
		fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));
		await waitFor(() => expect(screen.queryByRole('button', {name: 'Save'})).toBeNull());

		fireEvent.click(screen.getByRole('button', {name: /Phone/}));
		expect(await screen.findByRole('button', {name: 'Save'})).toHaveProperty('disabled', false);
	});

	test('its secrets are listed by name and note, each value hidden until shown', async () => {
		const key = entry('secret-1', {
			name: 'OPENAI_API_KEY',
			value: 'sk-test-123',
			note: 'For the reports',
		});
		renderConnectionPage(
			'/acme/connections/conn-1?tab=secrets',
			ownVault,
			[claude],
			[home],
			null,
			null,
			null,
			null,
			[key],
		);

		const row = await screen.findByRole('button', {name: /OPENAI_API_KEY/});
		expect(row.textContent).toContain('For the reports');
		expect(document.body.textContent).not.toContain('sk-test-123');
		fireEvent.click(screen.getByRole('button', {name: 'Show'}));
		expect(await screen.findByText('sk-test-123')).toBeDefined();
	});
});

test('a custom MCP server’s All row saves the defaults of only the tools the sign-in allows', async () => {
	const connection: Connection = {
		...mailbox,
		integrationId: 'mcp',
		name: 'Example server',
		defaults: [],
		unavailable: ['blocked'],
		notGranted: {},
		tools: [
			{name: 'read', inputSchema: {type: 'object'}},
			{name: 'write', inputSchema: {type: 'object'}},
			{name: 'blocked', inputSchema: {type: 'object'}},
		],
	};
	const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
		new Response(JSON.stringify(connection), {headers: {'content-type': 'application/json'}}),
	);
	try {
		renderConnectionPage('/acme/connections/conn-1', connection);
		fireEvent.click(await screen.findByRole('checkbox', {name: 'All by default'}));
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		const writes = fetch.mock.calls.filter(
			([url, options]) => String(url).endsWith('/defaults') && options?.method === 'PUT',
		);
		expect(writes).toHaveLength(1);
		expect(JSON.parse(String(writes[0]?.[1]?.body))).toEqual({actions: {read: true, write: true}});
	} finally {
		fetch.mockRestore();
	}
});

describe('editing a custom MCP server', () => {
	const connection: Connection = {
		...mailbox,
		integrationId: 'mcp',
		account: 'mcp.example.com/mcp',
		name: 'Example server',
		defaults: [],
		tools: [{name: 'read', inputSchema: {type: 'object'}}],
	};
	const server: CustomMcpServer = {url: 'https://mcp.example.com/mcp', auth: 'token'};

	// The page's edit route, answering it was saved.
	function answerSaved() {
		return spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({kind: 'connected', connection}), {
				headers: {'content-type': 'application/json'},
			}),
		);
	}

	function edits(fetch: ReturnType<typeof answerSaved>): unknown[] {
		return fetch.mock.calls
			.filter(([url, options]) => String(url).endsWith('/server') && options?.method === 'PUT')
			.map(([, options]) => JSON.parse(String(options?.body)));
	}

	test('only a custom MCP server the person may change can be edited', async () => {
		renderConnectionPage('/acme/connections/conn-1');
		await screen.findByRole('checkbox', {name: 'Read by default'});
		expect(screen.queryByRole('button', {name: 'Edit the server'})).toBeNull();
	});

	test('sends only what changed: a new address keeps the token', async () => {
		const fetch = answerSaved();
		try {
			renderConnectionPage(
				'/acme/connections/conn-1',
				connection,
				[claude],
				null,
				null,
				null,
				null,
				null,
				null,
				server,
			);
			fireEvent.click(await screen.findByRole('button', {name: 'Edit the server'}));
			const address = await screen.findByLabelText('Server address');
			expect(address).toHaveProperty('value', 'https://mcp.example.com/mcp');
			fireEvent.change(address, {target: {value: 'https://mcp.example.com/v2/mcp'}});
			fireEvent.click(screen.getByRole('button', {name: 'Save'}));
			await waitFor(() => expect(edits(fetch)).toEqual([{url: 'https://mcp.example.com/v2/mcp'}]));
		} finally {
			fetch.mockRestore();
		}
	});

	test('a new token alone leaves the address out', async () => {
		const fetch = answerSaved();
		try {
			renderConnectionPage(
				'/acme/connections/conn-1',
				connection,
				[claude],
				null,
				null,
				null,
				null,
				null,
				null,
				server,
			);
			fireEvent.click(await screen.findByRole('button', {name: 'Edit the server'}));
			fireEvent.change(await screen.findByLabelText('New access token'), {
				target: {value: ' tok-2 '},
			});
			fireEvent.click(screen.getByRole('button', {name: 'Save'}));
			await waitFor(() => expect(edits(fetch)).toEqual([{token: 'tok-2'}]));
		} finally {
			fetch.mockRestore();
		}
	});

	test('removing the token sends none', async () => {
		const fetch = answerSaved();
		try {
			renderConnectionPage(
				'/acme/connections/conn-1',
				connection,
				[claude],
				null,
				null,
				null,
				null,
				null,
				null,
				server,
			);
			fireEvent.click(await screen.findByRole('button', {name: 'Edit the server'}));
			fireEvent.click(await screen.findByText('Remove the token'));
			await waitFor(() =>
				expect(screen.getByLabelText('New access token')).toHaveProperty('disabled', true),
			);
			fireEvent.click(screen.getByRole('button', {name: 'Save'}));
			await waitFor(() => expect(edits(fetch)).toEqual([{token: null}]));
		} finally {
			fetch.mockRestore();
		}
	});
});

describe('a Cloudflare sign-in narrowed on Cloudflare’s page', () => {
	const cloudflare: Connection = {
		...mailbox,
		integrationId: 'cloudflare',
		defaults: ['read', 'write'],
	};

	test('says what of each action it reaches, or doesn’t, offering to sign in again', async () => {
		renderConnectionPage('/acme/connections/conn-1', {
			...cloudflare,
			notGranted: {
				write: {only: ['Zone', 'DNS', 'Cache Purge']},
				delete: {not: ['Workers Scripts', 'D1']},
			},
		});

		expect(await screen.findByText(/Only for Zone, DNS and Cache Purge\./)).toBeDefined();
		expect(screen.getByText(/Not for Workers Scripts and D1\./)).toBeDefined();
		expect(screen.getByText(/weren't allowed, or not in full/)).toBeDefined();
	});

	test('where what it was granted wasn’t kept, says agents may be turned down, offering to sign in again', async () => {
		renderConnectionPage('/acme/connections/conn-1', {...cloudflare, notGranted: null});

		expect(
			await screen.findByText(/allowed wasn't kept, so agents may be turned down/),
		).toBeDefined();
		expect(screen.getByRole('link', {name: 'Sign in again'})).toBeDefined();
	});
});
