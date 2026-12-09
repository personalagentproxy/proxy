/// <reference types="bun" />

import {afterEach, describe, expect, mock, test} from 'bun:test';
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {Ok} from 'ts-results-es';
import {createMemoryRouter, RouterProvider} from 'react-router';
import {ThemeProvider} from '@proxy/ui/components/theme-provider';
import {TooltipProvider} from '@proxy/ui/components/tooltip';
import {DEFAULT_LOOK} from '@proxy/utils/harness';
import type {Alert} from '@proxy/contracts/alerts';
import {HumanSide} from '@/components/human-side';
import {AlertsPage} from '@/pages/alerts-page';
import {later} from '@/lib/loader-utils';
import {testHuman} from '@/test-org';

const deleteAlert = mock(async () => Ok(undefined));
mock.module('@/client/alerts-client', () => ({deleteAlert}));

afterEach(() => {
	cleanup();
});

const persona = {id: 'persona-1', name: 'General', look: DEFAULT_LOOK, color: 'blue' as const};
const finance = {id: 'finance', name: 'Finance', look: DEFAULT_LOOK, color: 'green' as const};

const alerts: Alert[] = [
	{
		id: 'alert-1',
		title: 'Mail from the bank',
		brief: 'Tell me what it says.',
		persona,
		at: null,
		every: null,
		collection: 'emails',
		connections: [{id: 'conn-a', integrationId: 'google', name: 'Google (a@example.com)'}],
		terms: ['loan', 'mortgage'],
		lastMatchedAt: null,
		createdAt: '2026-11-04T10:00:00.000Z',
	},
	{
		id: 'alert-2',
		title: 'Call Dana',
		brief: 'Remind them of the call.',
		persona: finance,
		at: '2026-11-05T09:00:00.000Z',
		every: null,
		collection: null,
		connections: [],
		terms: [],
		lastMatchedAt: null,
		createdAt: '2026-11-04T10:00:00.000Z',
	},
	{
		id: 'alert-3',
		title: 'Weekly review',
		brief: 'Sum up the week.',
		persona,
		at: '2026-11-09T08:00:00.000Z',
		every: 'every week on Monday at 9:00 (Europe/Berlin)',
		collection: null,
		connections: [],
		terms: [],
		lastMatchedAt: null,
		createdAt: '2026-11-04T10:00:00.000Z',
	},
];

function renderPage(listed: Alert[], at = '/acme/alerts') {
	const router = createMemoryRouter(
		[
			{
				id: 'human',
				loader: () => testHuman(),
				element: <HumanSide />,
				children: [
					{
						path: '/:org/alerts',
						loader: later(async () => ({alerts: listed})),
						element: <AlertsPage />,
					},
				],
			},
		],
		{initialEntries: [at]},
	);
	render(
		<ThemeProvider>
			<TooltipProvider>
				<RouterProvider router={router} />
			</TooltipProvider>
		</ThemeProvider>,
	);
	return router;
}

describe('AlertsPage', () => {
	test('lists each alert in a line: when it was made, when it last matched or is due, and its agent', async () => {
		renderPage(alerts);
		const bank = await screen.findByText('Mail from the bank');
		const row = bank.closest('li');
		expect(row?.textContent).toContain('Never');
		expect(row?.textContent).toContain('General');
		expect(row?.textContent).not.toContain('loan');
		expect(screen.getByText('Call Dana').closest('li')?.textContent).toContain('Due Nov 5');
	});

	test('says which chat each comes to, and that a timed one repeats', async () => {
		renderPage(alerts);
		expect((await screen.findByText('Call Dana')).closest('li')?.textContent).toContain(
			'In your chat with Finance',
		);
		expect(screen.getByText('Mail from the bank').closest('li')?.textContent).toContain(
			'In your chat with General',
		);
		expect(screen.getByText('Weekly review').closest('li')?.textContent).toContain('repeats');
	});

	test('shows the alerts of the chat the address names alone, with a way back to them all', async () => {
		renderPage(alerts, '/acme/alerts?agent=finance');
		expect(await screen.findByText('Call Dana')).toBeTruthy();
		expect(screen.queryByText('Mail from the bank')).toBeNull();
		expect(screen.queryByText('Weekly review')).toBeNull();
		expect(screen.getByText(/Alerts of your chat with/).textContent).toContain('Finance');
		expect(screen.getByRole('link', {name: 'Finance'}).getAttribute('href')).toBe(
			'/acme/chat/finance',
		);
		fireEvent.click(screen.getByRole('button', {name: 'Show all'}));
		expect(await screen.findByText('Mail from the bank')).toBeTruthy();
		expect(screen.getByText('Weekly review')).toBeTruthy();
	});

	test('says none comes to the chat the address names once none does', async () => {
		renderPage(alerts, '/acme/alerts?agent=gone');
		expect(await screen.findByText('No alerts come to this chat.')).toBeTruthy();
	});

	test('a row opens the alert in full: what it watches, its words, the note and a link to its chat', async () => {
		renderPage(alerts);
		const row = (await screen.findByText('Mail from the bank')).closest('button');
		expect(row).not.toBeNull();
		fireEvent.click(row as HTMLElement);
		const dialog = await screen.findByRole('dialog');
		expect(dialog.textContent).toContain('Google (a@example.com)');
		expect(dialog.textContent).toContain('loan');
		expect(dialog.textContent).toContain('mortgage');
		expect(dialog.textContent).toContain('Tell me what it says.');
		const links = [...dialog.querySelectorAll('a')].map((a) => [
			a.textContent,
			a.getAttribute('href'),
		]);
		expect(links).toEqual([['General', '/acme/chat/persona-1']]);
	});

	test('a timed alert in full links to the chat it comes to, and one that repeats says how', async () => {
		renderPage(alerts);
		fireEvent.click((await screen.findByText('Call Dana')).closest('button') as HTMLElement);
		const dialog = await screen.findByRole('dialog');
		const comes = [...dialog.querySelectorAll('a')].find((a) => a.textContent === 'Finance');
		expect(comes?.getAttribute('href')).toBe('/acme/chat/finance');
		fireEvent.keyDown(dialog, {key: 'Escape'});
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		fireEvent.click(screen.getByText('Weekly review').closest('button') as HTMLElement);
		const weekly = await screen.findByRole('dialog');
		expect(weekly.textContent).toContain('every week on Monday at 9:00 (Europe/Berlin)');
	});

	test('a row’s menu opens the chat it comes to', async () => {
		const router = renderPage(alerts);
		fireEvent.contextMenu((await screen.findByText('Call Dana')).closest('button') as HTMLElement);
		fireEvent.click(await screen.findByRole('menuitem', {name: 'Open chat'}));
		await waitFor(() => expect(router.state.location.pathname).toBe('/acme/chat/finance'));
	});

	test('deleting one asks first, then deletes it', async () => {
		renderPage(alerts);
		fireEvent.click(await screen.findByRole('button', {name: 'Delete Call Dana'}));
		fireEvent.click(await screen.findByRole('button', {name: 'Delete'}));
		expect(deleteAlert).toHaveBeenCalledWith('acme', 'alert-2');
	});

	test('says what to do when none is set', async () => {
		renderPage([]);
		expect((await screen.findByText(/No alerts set/)).textContent).toContain(
			'Ask an agent in Chat',
		);
	});
});
