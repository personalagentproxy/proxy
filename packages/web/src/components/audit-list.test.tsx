/// <reference types="bun" />

import type {ActivityTask, AuditEntry} from '@proxy/contracts/activity';
import type {AgentLogin} from '@proxy/contracts/agents';
import type {Connection} from '@proxy/contracts/connections';
import {afterEach, describe, expect, test} from 'bun:test';
import {cleanup, fireEvent, render, screen, within} from '@testing-library/react';
import {createMemoryRouter, RouterProvider} from 'react-router';
import {TooltipProvider} from '@proxy/ui/components/tooltip';
import {AuditList} from '@/components/audit-list';

afterEach(() => {
	cleanup();
});

const agent: AgentLogin = {
	id: 'agent-1',
	providerId: 'claude',
	name: 'Claude',
	username: 'claude-1',
	shared: false,
	createdById: 'user-1',
	createdBy: null,
	createdAt: '2026-10-01T00:00:00.000Z',
	lastActiveAt: null,
	revokedAt: null,
	grants: [],
};

const connection: Connection = {
	id: 'connection-1',
	orgId: 'org-1',
	integrationId: 'email',
	ownerUserId: 'user-1',

	owner: 'Alex',

	sharedWithEveryone: false,

	sharedWith: [],

	shared: false,

	builtIn: false,
	account: 'me@example.com',
	defaults: [],
	tools: null,
	name: null,
	unavailable: [],
	notGranted: {},
	signInNeeded: false,
};

const task: ActivityTask = {
	id: 'task-1',
	agentId: agent.id,
	title: 'Triage inbox',
	goal: 'Archive the newsletters',
	via: 'mcp',
	startedAt: '2026-10-14T21:00:00.000Z',
	lastActiveAt: '2026-10-14T21:00:00.000Z',
	finishedAt: null,
	persona: null,
	parentId: null,
	outcome: null,
};

const entry: AuditEntry = {
	id: 'entry-1',
	at: '2026-10-14T21:15:32.000Z',
	agentId: agent.id,
	connectionId: connection.id,
	collectionId: 'emails',
	action: 'archive',
	recordTitle: 'Weekly digest',
	query: null,
	userId: null,
	userName: null,
	outcome: 'denied',
	error: null,
	via: 'mcp',
	taskId: task.id,
	durationMs: 640,
};

function renderList(entries: AuditEntry[]) {
	const router = createMemoryRouter(
		[
			{
				path: '/:org/activity',
				element: (
					<TooltipProvider>
						<AuditList
							entries={entries}
							agents={[agent]}
							connections={[connection]}
							tasks={[task]}
						/>
					</TooltipProvider>
				),
			},
		],
		{initialEntries: ['/org-1/activity']},
	);
	render(<RouterProvider router={router} />);
}

describe('AuditList', () => {
	test('opens an entry in full from its row', async () => {
		renderList([entry]);

		const row = await screen.findByRole('button', {name: /Tried to archive email/});
		expect(row.textContent).toContain('· for Triage inbox');
		fireEvent.click(row);

		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText('Denied')).toBeDefined();
		expect(within(dialog).getByRole('link', {name: 'Triage inbox'}).getAttribute('href')).toBe(
			'/org-1/activity/tasks/task-1',
		);
		expect(within(dialog).queryByText('Archive the newsletters')).toBeNull();
		expect(within(dialog).getByRole('link', {name: 'Claude'}).getAttribute('href')).toBe(
			'/org-1/agents/agent-1',
		);
		expect(within(dialog).getByText('me@example.com')).toBeDefined();
		expect(within(dialog).getByText('Weekly digest')).toBeDefined();
		expect(within(dialog).getByText('Archive')).toBeDefined();
		expect(within(dialog).getByText('MCP')).toBeDefined();
	});

	test('keeps a tall entry inside the viewport and scrolls its details', async () => {
		renderList([
			{...entry, query: 'newsletter '.repeat(500), recordTitle: 'Weekly digest '.repeat(50)},
		]);

		fireEvent.click(await screen.findByRole('button', {name: /Tried to archive email/}));

		const dialog = await screen.findByRole('dialog');
		expect(dialog.classList.contains('max-h-[calc(100dvh-2rem)]')).toBe(true);
		expect(dialog.classList.contains('overflow-hidden')).toBe(true);
		expect(dialog.querySelector('.overflow-y-auto')).not.toBeNull();
	});

	test('a failed request says so, and what went wrong', async () => {
		renderList([{...entry, outcome: 'failed', error: 'provider_unreachable 429'}]);

		fireEvent.click(
			await screen.findByRole('button', {name: /Failed to archive email “Weekly digest”/}),
		);

		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText('Failed')).toBeDefined();
		expect(
			within(dialog).getByText('The service turned it down for too many requests (HTTP 429)'),
		).toBeDefined();
	});

	test('what Personal Agent Proxy did itself from the command bar says who asked', async () => {
		const byDana: AuditEntry = {
			...entry,
			id: 'entry-2',
			agentId: null,
			action: 'sendNew',
			outcome: 'allowed',
			via: 'web',
			taskId: null,
			userId: 'user-2',
			userName: 'Dana',
		};
		renderList([byDana, {...byDana, id: 'entry-3', userName: null}]);

		expect(await screen.findByRole('img', {name: 'Personal Agent Proxy for Dana'})).toBeDefined();
		expect(
			screen.getByRole('img', {name: 'Personal Agent Proxy for a former member'}),
		).toBeDefined();
	});
});
