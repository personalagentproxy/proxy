/// <reference types="bun" />

import type {
	ChatAnswer,
	ChatAttachment,
	ChatMessage,
	ChatPersona,
	ChatTab,
	ChatView,
} from '@proxy/contracts/harness';
import {ATTACHMENT_MARK} from '@proxy/utils/harness';
import {ThemeProvider} from '@proxy/ui/components/theme-provider';
import {TooltipProvider} from '@proxy/ui/components/tooltip';
import {afterEach, beforeEach, describe, expect, mock, test} from 'bun:test';
import {act, cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {createMemoryRouter, RouterProvider} from 'react-router';
import {HumanSide} from '@/components/human-side';
import {pageSaysSafeToReload} from '@/hooks/use-reload-on-release';
import {ChatPage} from '@/pages/chat-page';
import {FROM_COMMAND_BAR} from '@/lib/command-bar';
import {later} from '@/lib/loader-utils';
import {oldThreadLoader} from '@/loaders';
import {testHuman, testOrg} from '@/test-org';

const realFetch = globalThis.fetch;
const fetchMock = mock<(input: string, init?: RequestInit) => Promise<Response>>();
const look = {nose: 0.48, noseOut: 0.35, eye: 27, eyeTheta: 55, eyeLat: 8, eyes: 2 as const};

function persona(id: string, name: string, mayChange: boolean): ChatPersona {
	return {
		id,
		name,
		shared: false,
		mayChange,
		look,
		color: 'blue',
		harness: 'proxy',
		chatModel: 'claude',
		lastMessage: null,
		draft: null,
		createdAt: '2026-10-20T10:00:00Z',
	};
}

// The harness the server has for an agent to run on.
const harnesses = [
	{
		id: 'proxy',
		label: 'OpenRouter',
		models: [
			{id: 'claude', label: 'Claude Sonnet 5.5'},
			{id: 'glm', label: 'GLM 5.3'},
		],
	},
];

const general = persona('general', 'General', false);
const finance = persona('finance', 'Finance', true);

function said(
	id: string,
	kind: ChatMessage['kind'],
	text: string,
	attachments: ChatAttachment[] = [],
): ChatMessage {
	return {id, kind, text, isError: false, at: '2026-10-21T10:00:00Z', attachments};
}

// A chat as its page shows it: stopped, unless a test says otherwise.
function chat(
	of: ChatPersona,
	messages: ChatMessage[],
	over: Partial<Omit<ChatView, 'persona' | 'messages'>> = {},
): ChatView {
	return {
		id: `chat-${of.id}`,
		persona: of,
		state: {kind: 'stopped'},
		busy: false,
		messages,
		alerts: 0,
		draft: null,
		draftAttachments: [],
		tabs: [],
		...over,
	};
}

const pricing = [
	said('m1', 'person', 'Move the pricing review'),
	said('m2', 'assistant', 'Moved it to **Thursday**.'),
];

// The last answers the provider around the page is given: none, unless a test says otherwise.
let answers: ChatAnswer[] = [];
// Each chat as the api reads it again, by its persona: as it opened, unless a test changes it.
let served: Record<string, ChatView> = {};

const CHAT_READ = /^\/api\/orgs\/acme\/chat\/personas\/([^/]+)$/;

// The api as the tests have it: the last answers, each chat as `served` has it, and nothing for
// the rest.
function api(input: string, init?: RequestInit): Promise<Response> {
	if (input.endsWith('/chat/answers')) {
		return Promise.resolve(Response.json({answers}));
	}
	const read = CHAT_READ.exec(input)?.[1];
	if (read !== undefined && (init?.method ?? 'GET') === 'GET' && served[read]) {
		return Promise.resolve(Response.json(served[read]));
	}
	return Promise.resolve(new Response(null, {status: 204}));
}

beforeEach(() => {
	fetchMock.mockReset();
	answers = [];
	served = {};
	fetchMock.mockImplementation(api);
	globalThis.fetch = ((input: string, init?: RequestInit) =>
		fetchMock(input, init)) as typeof fetch;
});

afterEach(() => {
	cleanup();
	globalThis.fetch = realFetch;
});

// Types into a box as a browser does: what it holds changes, and it says so.
function typeIn(box: HTMLElement, value: string): void {
	box.textContent = value;
	fireEvent.input(box);
}

function renderChatPage({
	personas = [general, finance],
	listPersonas = () => personas,
	views = {general: chat(general, pricing)},
	open = 'general',
	draft = null,
	draftAttachments = [],
	answered = () => Promise.resolve(),
	initial,
}: {
	personas?: ChatPersona[];
	listPersonas?: () => ChatPersona[];
	// Each chat as its page shows it, by its persona; an empty one for any other.
	views?: Record<string, ChatView>;
	// The agent whose chat is open, by its id.
	open?: string;
	// What was typed in the open chat and not sent, and the files put in its input, as the server
	// keeps them.
	draft?: string | null;
	draftAttachments?: ChatAttachment[];
	// When the api answers for a chat: at once, unless a test holds it back.
	answered?: (personaId: string) => Promise<void>;
	// The address the page opens on, where it is not the open chat's, with the history state it
	// came with.
	initial?: string | {pathname: string; state: string};
} = {}) {
	const viewOf = (id: string): ChatView => {
		const shown =
			views[id] ?? chat(personas.find((candidate) => candidate.id === id) ?? general, []);
		return id === open ? {...shown, draft, draftAttachments} : shown;
	};
	served = Object.fromEntries(personas.map((one) => [one.id, viewOf(one.id)]));
	const router = createMemoryRouter(
		[
			{
				id: 'human',
				loader: () => testHuman(testOrg),
				element: <HumanSide />,
				children: [
					{
						path: '/:org/chat/:id',
						loader: later(async ({params}: {params: {id?: string}}) => {
							await answered(params.id ?? '');
							return {chat: viewOf(params.id ?? ''), personas: listPersonas(), harnesses};
						}),
						element: <ChatPage />,
					},
					{path: '/:org/chat/:id/threads/:threadId', loader: oldThreadLoader, element: null},
				],
			},
		],
		{initialEntries: [initial ?? `/acme/chat/${open}`]},
	);

	return {
		router,
		...render(
			<ThemeProvider>
				<TooltipProvider>
					<RouterProvider router={router} />
				</TooltipProvider>
			</ThemeProvider>,
		),
	};
}

// The heads in the agent rows: each row is a link.
function rowHeads(container: HTMLElement): Element[] {
	return [...container.querySelectorAll('a [data-slot="live-head"]')];
}

// What a message that went is while it slides out (hooks/use-list-motion.ts): out of reach, and no
// longer the chat's.
const GOING = '[aria-hidden="true"] *, script, style';

// The input of the open chat, once it is there.
function input(): Promise<HTMLElement> {
	return screen.findByLabelText('Message');
}

// Follows a link of the page, and waits for React to have drawn where it leads. A click's own
// `act` ends at once: a render under it that reads the page's answer with `use` and isn't done by
// then is dropped, and React, holding on to it as still to come, never draws that page.
async function follow(link: HTMLElement, init?: MouseEventInit): Promise<void> {
	await act(async () => {
		fireEvent.click(link, init);
	});
}

// The api answering as the rest of the tests have it, and `answer` first where it answers.
function answering(answer: (input: string, init?: RequestInit) => Promise<Response> | null) {
	fetchMock.mockImplementation((input, init) => answer(input, init) ?? api(input, init));
}

const reads = () =>
	fetchMock.mock.calls.filter(([url]) => url === '/api/orgs/acme/chat/personas/general/read');

describe('ChatPage', () => {
	test('shows the chat the address names, with what was said in it, and its input, not focused', async () => {
		renderChatPage({
			views: {
				general: chat(general, [...pricing, said('m3', 'event', 'Every weekday at 9:00')]),
			},
		});

		const log = await screen.findByLabelText('Chat');
		expect(
			within(log).getByText('Move the pricing review').closest('[data-slot=bubble-content]'),
		).toBeTruthy();
		expect(within(log).getByText('Thursday').tagName).toBe('STRONG');
		expect(within(log).getByText('Every weekday at 9:00')).toBeTruthy();
		expect(within(log).queryByText('Working')).toBeNull();
		expect(within(screen.getByRole('banner')).getByText('General')).toBeTruthy();
		const box = await input();
		expect(box.closest('form')?.textContent).toBeDefined();
		expect(document.activeElement).not.toBe(box);
		// No list of tasks, and no way to start one.
		expect(screen.queryByLabelText('Tasks')).toBeNull();
		expect(screen.queryByRole('button', {name: /New task/})).toBeNull();
	});

	test('says what the agent is for in a chat where nothing was said yet, and asks what it should do', async () => {
		renderChatPage({open: 'finance'});

		expect(await screen.findByText('What should Finance do?')).toBeTruthy();
		expect((await input()).getAttribute('aria-placeholder')).toBe('What should Finance do?');
	});

	test('opens an old address of a thread as its chat', async () => {
		const {router} = renderChatPage({initial: '/acme/chat/general/threads/t1'});

		await waitFor(() => expect(router.state.location.pathname).toBe('/acme/chat/general'));
		expect(await screen.findByText('Thursday')).toBeTruthy();
	});

	test('puts the caret in the input of a chat opened from the command bar', async () => {
		renderChatPage({initial: {pathname: '/acme/chat/general', state: FROM_COMMAND_BAR}});

		await waitFor(() => {
			expect(document.activeElement).toBe(screen.getByLabelText('Message'));
		});
	});

	test('puts the caret in the input when the command bar goes to another chat', async () => {
		const {router} = renderChatPage();
		const before = await input();
		expect(document.activeElement).not.toBe(before);

		await act(async () => {
			await router.navigate('/acme/chat/finance', {state: FROM_COMMAND_BAR});
		});

		await waitFor(() => {
			expect(screen.getByRole('link', {name: /Finance/}).getAttribute('aria-current')).toBe('page');
			expect(document.activeElement).toBe(screen.getByLabelText('Message'));
		});
	});

	test('puts the caret in the input of a chat picked in the list', async () => {
		renderChatPage();
		await input();

		await follow(screen.getByRole('link', {name: /Finance/}));

		await waitFor(() => {
			expect(screen.getByRole('link', {name: /Finance/}).getAttribute('aria-current')).toBe('page');
			expect(document.activeElement).toBe(screen.getByLabelText('Message'));
		});
	});

	test('does not focus or navigate for a modified chat click', async () => {
		renderChatPage();

		await screen.findByText('Thursday');
		const financeRow = screen.getByRole('link', {name: /Finance/});
		financeRow.focus();
		fireEvent.click(financeRow, {metaKey: true});

		expect(screen.getByText('Thursday')).toBeDefined();
		expect(document.activeElement).toBe(financeRow);
	});

	test('lets each agent head follow the pointer only while that agent row is hovered', async () => {
		const {container} = renderChatPage();

		await waitFor(() => {
			expect(rowHeads(container)).toHaveLength(2);
		});
		const heads = rowHeads(container);
		expect(heads.every((head) => head.getAttribute('data-state') === 'rest')).toBe(true);
		const [firstHead, secondHead] = heads;
		if (!firstHead || !secondHead) {
			throw new Error('Expected two agent heads');
		}
		const secondRow = secondHead.closest('a');
		if (!secondRow) {
			throw new Error('Expected the agent head inside its row');
		}

		fireEvent.pointerEnter(secondRow);
		expect(firstHead.getAttribute('data-state')).toBe('rest');
		expect(secondHead.getAttribute('data-state')).toBe('watching');

		fireEvent.pointerLeave(secondRow);
		expect(secondHead.getAttribute('data-state')).toBe('rest');
	});

	test('keeps a hovered head in place when its chat opens', async () => {
		const {container} = renderChatPage();

		await waitFor(() => {
			expect(rowHeads(container)).toHaveLength(2);
		});
		const secondHead = rowHeads(container)[1];
		const secondRow = secondHead?.closest('a');
		if (!secondHead || !secondRow) {
			throw new Error('Expected the second agent head inside its row');
		}

		fireEvent.pointerEnter(secondRow);
		expect(secondHead.getAttribute('data-state')).toBe('watching');
		fireEvent.pointerUp(secondRow, {pointerType: 'mouse', button: 0});
		await follow(secondRow);

		await waitFor(() => {
			const openedHead = rowHeads(container)[1];
			expect(openedHead?.closest('a')?.getAttribute('aria-current')).toBe('page');
			expect(openedHead?.getAttribute('data-state')).toBe('watching');
		});
	});

	test('does not make a keyboard-opened agent head watch an unrelated pointer', async () => {
		const {container} = renderChatPage();
		const financeRow = await screen.findByRole('link', {name: /Finance/});

		await follow(financeRow, {detail: 0});

		await waitFor(() => {
			const openedHead = rowHeads(container)[1];
			expect(openedHead?.closest('a')?.getAttribute('aria-current')).toBe('page');
			expect(openedHead?.getAttribute('data-state')).toBe('rest');
		});
	});

	test('opens another chat at once, lit in the list and named in the header, while it loads', async () => {
		let arrive = () => undefined;
		const held = new Promise<void>((resolve) => {
			arrive = () => {
				resolve();
				return undefined;
			};
		});
		renderChatPage({
			views: {
				general: chat(general, pricing),
				finance: chat(finance, [said('f1', 'assistant', 'Paid the invoice.')]),
			},
			answered: (personaId) => (personaId === 'finance' ? held : Promise.resolve()),
		});
		await screen.findByText('Thursday');

		await follow(screen.getByRole('link', {name: /Finance/}));
		await screen.findByRole('status', {name: 'Loading'});
		expect(screen.getByRole('link', {name: /Finance/}).getAttribute('aria-current')).toBe('page');
		expect(screen.getByRole('link', {name: /General/}).getAttribute('aria-current')).toBeNull();
		expect(screen.getByRole('banner').textContent).toContain('Finance');
		expect(screen.queryByText('Thursday')).toBeNull();

		await act(async () => arrive());
		expect(
			await within(await screen.findByLabelText('Chat')).findByText('Paid the invoice.'),
		).toBeDefined();
		expect(screen.queryByRole('status', {name: 'Loading'})).toBeNull();
	});

	test('opens the new agent dialog at the platform’s shortcut with Shift and N, not without Shift', async () => {
		renderChatPage();
		await screen.findByText('Thursday');
		const apple = /Mac|iPhone|iPad/.test(navigator.userAgent);
		const press = (shiftKey: boolean) =>
			act(async () => {
				fireEvent.keyDown(document.body, {
					key: shiftKey ? 'N' : 'n',
					code: 'KeyN',
					metaKey: apple,
					ctrlKey: !apple,
					shiftKey,
				});
			});

		await press(false);
		expect(screen.queryByRole('heading', {name: 'New agent'})).toBeNull();
		expect(screen.queryByRole('dialog')).toBeNull();

		await press(true);
		expect(await screen.findByRole('heading', {name: 'New agent'})).toBeDefined();
	});

	test('shows no shortcut on New agent in a browser, which keeps it for its windows', async () => {
		renderChatPage();
		await screen.findByText('Thursday');

		expect(screen.getByRole('button', {name: /New agent/}).textContent).toBe('New agent');
	});

	test('edits a changeable agent from its right-click menu', async () => {
		answering((input, init) =>
			input === '/api/orgs/acme/chat/personas/finance' && init?.method === 'PUT'
				? Promise.resolve(Response.json({persona: {...finance, name: 'Accounting'}}))
				: null,
		);
		renderChatPage();

		fireEvent.contextMenu(await screen.findByRole('link', {name: /Finance/}));
		fireEvent.click(await screen.findByRole('menuitem', {name: 'Edit'}));
		expect(screen.getByRole('heading', {name: 'Edit agent'})).toBeDefined();
		expect(screen.getByText('Its name and its head. The chat stays as it is.')).toBeDefined();
		fireEvent.change(screen.getByLabelText('Name'), {target: {value: 'Accounting'}});
		fireEvent.click(screen.getByRole('button', {name: 'Save'}));

		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				'/api/orgs/acme/chat/personas/finance',
				expect.objectContaining({
					method: 'PUT',
					body: JSON.stringify({name: 'Accounting', look, color: 'blue'}),
				}),
			);
		});
	});

	test('switches what runs the agent from under the input, even one the person may not change, for its next turn', async () => {
		renderChatPage();
		await input();

		fireEvent.click(
			await screen.findByRole('button', {name: 'Model: Claude Sonnet 5.5 on OpenRouter'}),
		);
		fireEvent.click(await screen.findByRole('menuitemradio', {name: 'GLM 5.3'}));

		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				'/api/orgs/acme/chat/personas/general/model',
				expect.objectContaining({
					method: 'PUT',
					body: JSON.stringify({harness: 'proxy', chatModel: 'glm'}),
				}),
			);
		});
		// Shown at once, before the chat is read again.
		expect(screen.getByRole('button', {name: 'Model: GLM 5.3 on OpenRouter'})).toBeDefined();
		// Its name and head are left as they are.
		expect(
			fetchMock.mock.calls.some(
				([url, init]) => url === '/api/orgs/acme/chat/personas/general' && init?.method === 'PUT',
			),
		).toBe(false);
	});

	test('deletes a changeable agent from its right-click menu after confirmation', async () => {
		renderChatPage();

		fireEvent.contextMenu(await screen.findByRole('link', {name: /Finance/}));
		fireEvent.click(await screen.findByRole('menuitem', {name: 'Delete'}));

		expect(screen.getByRole('heading', {name: 'Delete Finance?'})).toBeDefined();
		expect(screen.getByText(/and your chat with it/)).toBeDefined();
		fireEvent.click(screen.getByRole('button', {name: 'Delete'}));

		await waitFor(() => {
			expect(fetchMock).toHaveBeenCalledWith(
				'/api/orgs/acme/chat/personas/finance',
				expect.objectContaining({method: 'DELETE'}),
			);
		});
	});

	test('does not offer deletion for a protected agent', async () => {
		renderChatPage();

		fireEvent.contextMenu(await screen.findByRole('link', {name: /General/}));

		expect(screen.queryByRole('menuitem', {name: 'Edit'})).toBeNull();
		expect(screen.queryByRole('menuitem', {name: 'Delete'})).toBeNull();
	});

	describe('what is unread', () => {
		const answer = (id: string, name: string, ended: boolean, answerId = `${id}-answer`) => ({
			personaId: id,
			name,
			answer: {id: answerId, text: 'Done.'},
			unread: true,
			ended,
		});

		test('marks each agent whose last answer is unread, at work or not, but the open one, and counts nothing on a row', async () => {
			const travel = persona('travel', 'Travel', true);
			answers = [
				answer('general', 'General', true),
				answer('finance', 'Finance', true),
				answer('travel', 'Travel', false),
			];
			renderChatPage({personas: [general, finance, travel]});

			const financeRow = await screen.findByRole('link', {name: /Finance/});
			await waitFor(() => {
				expect(within(financeRow).getByRole('status', {name: 'Unread'})).toBeDefined();
			});
			const travelRow = screen.getByRole('link', {name: /Travel/});
			expect(within(travelRow).getByRole('status', {name: 'Unread'})).toBeDefined();
			const generalRow = screen.getByRole('link', {name: /General/});
			expect(within(generalRow).queryByRole('status', {name: 'Unread'})).toBeNull();
			expect(screen.queryByRole('status', {name: /\d unread/})).toBeNull();

			await follow(travelRow);
			await waitFor(() => {
				expect(
					within(screen.getByRole('link', {name: /Travel/})).queryByRole('status', {
						name: 'Unread',
					}),
				).toBeNull();
			});
		});

		test('reads the open chat up to its unread answer once it shows it, once', async () => {
			answers = [answer('general', 'General', true, 'm2')];
			renderChatPage();

			await waitFor(() => expect(reads()).toHaveLength(1));
			expect(reads()[0]?.[1]).toEqual(
				expect.objectContaining({method: 'POST', body: JSON.stringify({entryId: 'm2'})}),
			);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(reads()).toHaveLength(1);
		});

		test('reads nothing of the open chat while it does not show its unread answer yet', async () => {
			answers = [answer('general', 'General', true, 'm9')];
			renderChatPage();

			await screen.findByText('Thursday');
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(reads()).toHaveLength(0);
		});

		test("shows another agent's new answer in its row, not what was said before it", async () => {
			const saidBy = (text: string) => ({
				...finance,
				lastMessage: {kind: 'assistant' as const, text, at: '2026-10-21T10:00:00Z'},
			});
			let listed = [general, saidBy('Old news.')];
			answers = [answer('general', 'General', true, 'm2')];
			// The provider asks again once the open chat is read: by then Finance has answered.
			answering((input) => {
				if (input.endsWith('/read')) {
					answers = [answer('finance', 'Finance', true, 'finance-new')];
					listed = [general, saidBy('New news.')];
				}
				return null;
			});
			renderChatPage({listPersonas: () => listed});

			const financeRow = await screen.findByRole('link', {name: /Finance/});
			expect(within(financeRow).getByText('Old news.')).toBeDefined();
			await waitFor(() => {
				const row = screen.getByRole('link', {name: /Finance/});
				expect(within(row).getByText('New news.')).toBeDefined();
				expect(within(row).getByRole('status', {name: 'Unread'})).toBeDefined();
			});
		});
	});

	test('lists the agent last active first, the open one by what was said in it here', async () => {
		answering((input, init) =>
			input.endsWith('/messages') && init?.method === 'POST'
				? Promise.resolve(Response.json({message: said('m3', 'person', 'Hi')}))
				: null,
		);
		// Travel was made after Finance last answered; General, open, was made before both.
		const travel = {...persona('travel', 'Travel', true), createdAt: '2026-10-22T10:00:00Z'};
		const answeredFinance = {
			...finance,
			lastMessage: {kind: 'assistant' as const, text: 'Paid.', at: '2026-10-21T10:00:00Z'},
		};
		const order = () =>
			screen
				.getAllByRole('link')
				.map((row) =>
					['General', 'Finance', 'Travel'].find((name) => row.textContent?.includes(name)),
				)
				.filter((name) => name !== undefined);

		renderChatPage({
			personas: [general, answeredFinance, travel],
			views: {general: chat(general, [])},
		});
		await screen.findByRole('link', {name: /Travel/});
		expect(order()).toEqual(['Travel', 'Finance', 'General']);

		// What the person says in the open chat puts General on top at once.
		typeIn(await input(), 'Hi');
		fireEvent.click(screen.getByRole('button', {name: 'Send'}));
		await waitFor(() => expect(order()).toEqual(['General', 'Travel', 'Finance']));
		expect(screen.getByRole('link', {name: /General/}).textContent).toContain('You: Hi');
	});

	describe('the chat', () => {
		test('says the agent is at work at its end while it is, and reads the chat again until it stops', async () => {
			renderChatPage({
				views: {general: chat(general, pricing, {state: {kind: 'working'}, busy: true})},
			});

			const log = await screen.findByLabelText('Chat');
			expect(within(log).getByText('Working')).toBeTruthy();
			served.general = chat(general, [...pricing, said('m3', 'assistant', 'Booked it.')]);
			// Read again every second while it is at work.
			await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
			expect(within(log).getByText('Booked it.')).toBeTruthy();
			expect(within(log).queryByText('Working')).toBeNull();
		}, 10000);

		test('shows the alerts that come to it at its end as a line to the Alerts page showing them', async () => {
			renderChatPage({views: {general: chat(general, pricing, {alerts: 2})}});

			const log = await screen.findByLabelText('Chat');
			const line = within(log).getByRole('link', {name: /Watching 2 things in the background/});
			expect(line.getAttribute('href')).toBe('/acme/alerts?agent=general');
		});

		test('says one alert in the singular, and nothing where none comes to it', async () => {
			renderChatPage({
				views: {
					general: chat(general, pricing, {alerts: 1}),
					finance: chat(finance, [said('f1', 'assistant', 'Paid the invoice.')]),
				},
			});

			expect(
				within(await screen.findByLabelText('Chat')).getByText(
					'Watching 1 thing in the background',
				),
			).toBeTruthy();
			await follow(screen.getByRole('link', {name: /Finance/}));
			await within(await screen.findByLabelText('Chat')).findByText('Paid the invoice.');
			expect(screen.queryByText(/in the background/)).toBeNull();
		});

		test('shows the pictures an answer kept where its words put them, any other file it kept as a chip, and loads no picture from anywhere else', async () => {
			const drive = `${window.location.origin}/acme/connections/drive-1`;
			const chart = {
				connectionId: 'drive-1',
				fileId: 'file-1',
				version: 'v2',
				name: 'chart.png',
				type: 'image/png',
				size: 2048,
				shown: true,
				gone: false,
			};
			const sheet = {...chart, fileId: 'file-2', name: 'q3.csv', type: 'text/csv', shown: false};
			renderChatPage({
				views: {
					general: chat(general, [
						said(
							'm1',
							'assistant',
							`Here it is: ![Revenue by month](${drive}?file=file-1), from ![the sheet](${drive}?file=file-2).\n\n![A cat](https://cdn.example.com/cat.png) ![Not kept](${drive}?file=file-3)`,
							[chart, sheet],
						),
					]),
				},
			});

			const picture = await screen.findByRole('img', {name: 'Revenue by month'});
			// The version kept with the answer, as a tile, opening the viewer.
			expect(picture.getAttribute('src')).toBe(
				'/api/orgs/acme/connections/drive-1/files/file-1/content?version=v2',
			);
			expect(picture.className).toContain('object-cover');
			expect(picture.closest('button')).toBeTruthy();
			expect(screen.getByRole('link', {name: 'q3.csv'}).getAttribute('href')).toBe(
				'/acme/connections/drive-1?file=file-2',
			);
			// Anything else is a link, and loads nothing.
			expect(screen.getAllByRole('img').map((image) => image.getAttribute('alt'))).toEqual([
				'Revenue by month',
			]);
			expect(screen.getByRole('link', {name: 'A cat'}).getAttribute('href')).toBe(
				'https://cdn.example.com/cat.png',
			);
			expect(screen.getByRole('link', {name: 'Not kept'}).getAttribute('href')).toBe(
				`${drive}?file=file-3`,
			);
		});

		test('shows a file deleted for good since as its name alone, struck through, linking nowhere, a picture among them', async () => {
			const drive = `${window.location.origin}/acme/connections/drive-1`;
			const notes = {
				connectionId: 'drive-1',
				fileId: 'file-1',
				version: 'v1',
				name: 'notes.md',
				type: 'text/markdown',
				size: 2048,
				shown: false,
				gone: true,
			};
			const chart = {...notes, fileId: 'file-2', name: 'chart.png', type: 'image/png', shown: true};
			renderChatPage({
				views: {
					general: chat(general, [
						said('m1', 'person', `Read ${ATTACHMENT_MARK}`, [notes]),
						said('m2', 'assistant', `Here: ![Revenue](${drive}?file=file-2)`, [chart]),
					]),
				},
			});

			await screen.findByLabelText('Chat');
			const deleted = await screen.findAllByTitle('notes.md was deleted');
			expect(deleted.every((one) => one.closest('a') === null)).toBe(true);
			expect(screen.getByTitle('chart.png was deleted').closest('a')).toBeNull();
			expect(screen.queryByRole('img', {name: 'Revenue'})).toBeNull();
		});

		test('opens a picture an answer showed in the viewer, whole, and steps through the answer’s pictures there', async () => {
			const drive = `${window.location.origin}/acme/connections/drive-1`;
			const chart = {
				connectionId: 'drive-1',
				fileId: 'file-1',
				version: 'v2',
				name: 'chart.png',
				type: 'image/png',
				size: 2048,
				shown: true,
				gone: false,
			};
			const map = {...chart, fileId: 'file-2', version: 'v1', name: 'map.png'};
			renderChatPage({
				views: {
					general: chat(general, [
						said(
							'm1',
							'assistant',
							`![Revenue](${drive}?file=file-1)\n\n![Stores](${drive}?file=file-2)`,
							[chart, map],
						),
					]),
				},
			});

			fireEvent.click(await screen.findByRole('img', {name: 'Stores'}));

			const viewer = await screen.findByRole('dialog');
			// Under the picture: what the answer said it shows, the file, and where it is among them.
			expect(within(viewer).getByText('map.png · 2 KB · 2 of 2')).toBeTruthy();
			expect(within(viewer).getByRole('link', {name: 'Open in Files'}).getAttribute('href')).toBe(
				'/acme/connections/drive-1?file=file-2',
			);
			const whole = () => within(viewer).getByRole('img');
			expect(whole().getAttribute('alt')).toBe('Stores');
			expect(whole().className).toContain('object-contain');

			// Round from the last to the first, by key and by its arrows.
			fireEvent.keyDown(viewer, {key: 'ArrowRight'});
			expect(whole().getAttribute('alt')).toBe('Revenue');
			expect(within(viewer).getByText('chart.png · 2 KB · 1 of 2')).toBeTruthy();
			fireEvent.click(within(viewer).getByRole('button', {name: 'Previous file'}));
			expect(whole().getAttribute('alt')).toBe('Stores');

			fireEvent.click(within(viewer).getByRole('button', {name: 'Close'}));
			await waitFor(() => expect(viewer.isConnected).toBe(false));
		});
	});

	describe('sending', () => {
		test('sends a message to the chat, shown at once, the agent at work under it', async () => {
			const answeredSend: ((response: Response) => void)[] = [];
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? new Promise((resolve) => answeredSend.push(resolve))
					: null,
			);
			renderChatPage();
			const log = await screen.findByLabelText('Chat');
			const box = await input();

			typeIn(box, 'Only mornings');
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			const sent = await within(log).findByText('Only mornings');
			expect(box.textContent).toBe('');
			expect(within(log).getByText('Working')).toBeTruthy();
			expect(sent.closest('[data-enter]')?.getAttribute('data-enter')).toBe('rise');
			// The list has it as the last thing said at once.
			expect(screen.getByRole('link', {name: /General/}).textContent).toContain(
				'You: Only mornings',
			);
			await waitFor(() => expect(answeredSend).toHaveLength(1));
			const posted = fetchMock.mock.calls.find(([url]) => url.endsWith('/messages'));
			expect(posted?.[0]).toBe('/api/orgs/acme/chat/personas/general/messages');
			// From the chat's own input, whose draft goes with it.
			expect(JSON.parse(String(posted?.[1]?.body))).toEqual({
				text: 'Only mornings',
				attachments: [],
				fromInput: true,
			});
			served.general = chat(general, [...pricing, said('m4', 'person', 'Only mornings')], {
				state: {kind: 'working'},
				busy: true,
			});
			await act(async () => {
				answeredSend[0]?.(Response.json({message: said('m4', 'person', 'Only mornings')}));
			});
			expect(within(log).getByText('Only mornings')).toBe(sent);
		});

		test('puts what was sent back in the box, and takes it out of the chat, where the send fails', async () => {
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? Promise.resolve(Response.json({error: 'The agent is gone'}, {status: 500}))
					: null,
			);
			renderChatPage();
			const log = await screen.findByLabelText('Chat');
			typeIn(await input(), 'Book the train');
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			// The box is made again, holding what was sent.
			await waitFor(() =>
				expect(screen.getByLabelText('Message').textContent).toBe('Book the train'),
			);
			expect(within(log).queryByText('Book the train', {ignore: GOING})).toBeNull();
		});

		test('answers a message of /trace with the chat’s id, sending nothing', async () => {
			renderChatPage();
			const log = await screen.findByLabelText('Chat');
			const box = await input();

			typeIn(box, '/trace');
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			expect(await within(log).findByText('chat-general')).toBeTruthy();
			expect(within(log).getByText('Chat id')).toBeTruthy();
			expect(within(log).getByRole('button', {name: 'Copy chat id'})).toBeTruthy();
			expect(within(log).queryByText('/trace')).toBeNull();
			expect(box.textContent).toBe('');
			expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/messages'))).toBe(false);
		});

		test('sends /trace among other words as any message', async () => {
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? Promise.resolve(Response.json({message: said('m4', 'person', 'what does /trace do')}))
					: null,
			);
			renderChatPage();
			typeIn(await input(), 'what does /trace do');
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			await waitFor(() =>
				expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/messages'))).toBe(true),
			);
		});
	});

	describe('drafts', () => {
		const draftUrl = '/api/orgs/acme/chat/personas/general/draft';
		// The drafts saved, in order.
		const saves = () =>
			fetchMock.mock.calls
				.filter(([url, init]) => url === draftUrl && init?.method === 'PUT')
				.map(([, init]) => JSON.parse(String(init?.body)) as {text: string});

		test('opens with what was typed and not sent, safe to reload', async () => {
			renderChatPage({draft: 'Move the pricing review'});

			const box = await input();
			expect(box.textContent).toBe('Move the pricing review');
			expect(pageSaysSafeToReload()).toBe(true);
			expect(saves()).toEqual([]);
		});

		test('saves what is typed a moment after the typing stops, once', async () => {
			renderChatPage();
			const box = await input();

			typeIn(box, 'Move the');
			typeIn(box, 'Move the pricing review');
			expect(pageSaysSafeToReload()).toBe(false);

			await waitFor(() => expect(saves()).toEqual([{text: 'Move the pricing review'}]), {
				timeout: 2000,
			});
			await waitFor(() => expect(pageSaysSafeToReload()).toBe(true));
		});

		test('saves at once as another chat opens, and lists it as a draft', async () => {
			renderChatPage();
			typeIn(await input(), 'Move the pricing review');

			await follow(screen.getByRole('link', {name: /Finance/}));
			await waitFor(() =>
				expect(screen.getByRole('link', {name: /Finance/}).getAttribute('aria-current')).toBe(
					'page',
				),
			);

			await waitFor(() => expect(saves()).toEqual([{text: 'Move the pricing review'}]));
			const generalRow = screen.getByRole('link', {name: /General/});
			expect(generalRow.textContent).toContain('Draft: Move the pricing review');
		});

		test('lists another chat’s draft as the server keeps it, not the open one’s', async () => {
			renderChatPage({
				personas: [
					{
						...general,
						lastMessage: {kind: 'assistant', text: 'How can I help?', at: '2026-10-21T10:00:00Z'},
					},
					{...finance, draft: 'Pay the invoice'},
				],
			});
			const box = await input();

			expect(screen.getByRole('link', {name: /Finance/}).textContent).toContain(
				'Draft: Pay the invoice',
			);
			const generalRow = screen.getByRole('link', {name: /General/});
			expect(generalRow.textContent).not.toContain('Draft:');

			typeIn(box, 'Book the train');
			expect(generalRow.textContent).not.toContain('Draft:');
		});

		test('sends without saving what was typed for it, and empties the box', async () => {
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? Promise.resolve(Response.json({message: said('m3', 'person', 'Book the train')}))
					: null,
			);
			renderChatPage();
			const box = await input();

			typeIn(box, 'Book the train');
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			await waitFor(() => expect(box.textContent).toBe(''));
			await new Promise((resolve) => setTimeout(resolve, 900));
			expect(saves()).toEqual([]);
			expect(screen.getByRole('link', {name: /General/}).textContent).not.toContain('Draft:');
		});
	});

	describe('files in the input', () => {
		const attachmentsUrl = '/api/orgs/acme/chat/personas/general/attachments';
		const kept = {
			connectionId: 'drive-1',
			fileId: 'file-1',
			version: 'v1',
			name: 'pricing.md',
			type: 'text/markdown',
			size: 2048,
			shown: false,
			gone: false,
		};
		// The calls made to the input's files, in order: uploads and removals.
		const calls = () =>
			fetchMock.mock.calls
				.filter(([url]) => url.startsWith(attachmentsUrl))
				.map(([url, init]) => [init?.method, url.slice(attachmentsUrl.length), init?.body]);

		// The chip of a file in the box, by its name: its cross's button.
		const chipOf = (name: string) => screen.queryByRole('button', {name: `Remove ${name}`});

		// The message sent last, as the api was given it.
		const sentBody = () =>
			JSON.parse(
				String(fetchMock.mock.calls.findLast(([url]) => url.endsWith('/messages'))?.[1]?.body),
			);

		test('opens with the files put there before, sends them with the message, and empties the input', async () => {
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? Promise.resolve(Response.json({message: said('m3', 'person', ATTACHMENT_MARK, [kept])}))
					: null,
			);
			renderChatPage({draftAttachments: [kept]});

			// A chip by its name in the box the message is typed in, its size said on hover.
			const box = await input();
			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(false));
			// With a space after it, so the caret has text to be in.
			expect(box.textContent).toBe('pricing.md ');
			expect(chipOf('pricing.md')?.parentElement?.getAttribute('title')).toBe('pricing.md · 2 KB');
			// The open chat keeps the last message in the sidebar; the file waits in the input.
			expect(screen.getByRole('link', {name: /General/}).textContent).not.toContain('Draft:');

			// A file alone is something to send.
			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(true));
			expect(box.textContent).toBe('');
			expect(sentBody()).toEqual({
				text: ATTACHMENT_MARK,
				attachments: [{connectionId: 'drive-1', fileId: 'file-1', version: 'v1'}],
				fromInput: true,
			});
		});

		test('puts the files of a send that failed back in the box where they sat, and takes nothing out on the server', async () => {
			answering((input, init) =>
				input.endsWith('/messages') && init?.method === 'POST'
					? Promise.resolve(Response.json({error: 'The agent is gone'}, {status: 500}))
					: null,
			);
			renderChatPage({draft: `Read ${ATTACHMENT_MARK}`, draftAttachments: [kept]});
			const log = await screen.findByLabelText('Chat');
			await input();
			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(false));

			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			await waitFor(() =>
				expect(screen.getByLabelText('Message').textContent).toBe('Read pricing.md '),
			);
			expect(chipOf('pricing.md') === null).toBe(false);
			expect(within(log).queryByText(/^Read/, {ignore: GOING})).toBeNull();
			expect(calls().filter(([method]) => method === 'DELETE')).toEqual([]);
		});

		test('opens with each file where it sat among the words, and sends the words with a mark for each, in their order', async () => {
			const chart = {...kept, fileId: 'file-2', name: 'chart.png', type: 'image/png'};
			const typed = `Does ${ATTACHMENT_MARK} match ${ATTACHMENT_MARK}?`;
			renderChatPage({draft: typed, draftAttachments: [chart, kept]});

			const box = await input();
			await waitFor(() => expect(box.textContent).toBe('Does chart.png match pricing.md?'));
			// Nothing was typed since it opened, so nothing is saved.
			expect(pageSaysSafeToReload()).toBe(true);

			fireEvent.click(screen.getByRole('button', {name: 'Send'}));

			await waitFor(() =>
				expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/messages'))).toBe(true),
			);
			expect(sentBody()).toEqual({
				text: typed,
				attachments: [
					{connectionId: 'drive-1', fileId: 'file-2', version: 'v1'},
					{connectionId: 'drive-1', fileId: 'file-1', version: 'v1'},
				],
				fromInput: true,
			});
		});

		test('gives a file the message ends with a space after it, for the caret to be in, and saves nothing for it', async () => {
			renderChatPage({draft: `Look at ${ATTACHMENT_MARK}`, draftAttachments: [kept]});

			const box = await input();
			await waitFor(() => expect(box.textContent).toBe('Look at pricing.md '));
			expect(box.lastChild?.nodeType).toBe(Node.TEXT_NODE);
			expect(pageSaysSafeToReload()).toBe(true);
		});

		test('marks a file whole where the selection takes it in, and not where it doesn’t', async () => {
			renderChatPage({draft: `Look at ${ATTACHMENT_MARK} today`, draftAttachments: [kept]});
			const box = await input();
			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(false));
			const place = box.querySelector('[data-file]');

			// Everything, as by selecting all.
			window.getSelection()?.selectAllChildren(box);
			fireEvent(document, new Event('selectionchange'));
			expect(place?.getAttribute('data-selected')).toBe('true');

			// The caret alone, after it.
			window.getSelection()?.collapseToEnd();
			fireEvent(document, new Event('selectionchange'));
			expect(place?.getAttribute('data-selected')).toBe('false');
		});

		test('saves what is typed around a file with which file each mark is', async () => {
			renderChatPage({draftAttachments: [kept]});
			const box = await input();
			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(false));

			// Typed after the chip and the space it has after it, as a browser adds a word to the box.
			box.append('what does this say?');
			fireEvent.input(box);

			const draftUrl = '/api/orgs/acme/chat/personas/general/draft';
			await waitFor(
				() =>
					expect(
						fetchMock.mock.calls
							.filter(([url, init]) => url === draftUrl && init?.method === 'PUT')
							.map(([, init]) => JSON.parse(String(init?.body)))
							.at(-1),
					).toEqual({
						text: `${ATTACHMENT_MARK} what does this say?`,
						attachments: [{connectionId: 'drive-1', fileId: 'file-1', version: 'v1'}],
					}),
				{timeout: 2000},
			);
		});

		test('takes a file out of the input on the server too, by its cross or by deleting it from the text', async () => {
			const chart = {...kept, fileId: 'file-2', name: 'chart.png', type: 'image/png'};
			renderChatPage({draftAttachments: [kept, chart]});
			const box = await input();
			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(false));

			fireEvent.click(screen.getByRole('button', {name: 'Remove pricing.md'}));

			await waitFor(() => expect(chipOf('pricing.md') === null).toBe(true));
			expect(calls()).toEqual([
				['DELETE', '', JSON.stringify({connectionId: 'drive-1', fileId: 'file-1', version: 'v1'})],
			]);

			// Backspace over a chip deletes it from the text as one thing: the box then has no place
			// for it, and says it changed.
			chipOf('chart.png')?.closest('[data-file]')?.remove();
			fireEvent.input(box);

			await waitFor(() => expect(calls()).toHaveLength(2));
			expect(calls()[1]).toEqual([
				'DELETE',
				'',
				JSON.stringify({connectionId: 'drive-1', fileId: 'file-2', version: 'v1'}),
			]);
			expect((screen.getByRole('button', {name: 'Send'}) as HTMLButtonElement).disabled).toBe(true);
		});

		test('uploads at once what is dropped anywhere on the window, showing where it will go while it is dragged', async () => {
			answering((input, init) =>
				input.startsWith(attachmentsUrl) && init?.method === 'POST'
					? Promise.resolve(
							Response.json({attachment: {...kept, fileId: 'file-2', name: 'notes.txt', size: 5}}),
						)
					: null,
			);
			renderChatPage();
			const box = await input();
			typeIn(box, 'See ');
			const file = new File(['hello'], 'notes.txt', {type: 'text/plain'});
			const dragged = {dataTransfer: {types: ['Files'], files: [file]}};

			fireEvent.dragEnter(window, dragged);
			expect(screen.getByText('Drop files to attach them')).toBeTruthy();
			fireEvent.drop(window, dragged);

			expect(screen.queryByText('Drop files to attach them')).toBeNull();
			// Its chip goes in the box, after what was typed.
			await waitFor(() => expect(box.textContent).toBe('See notes.txt '));
			// The file's name and its type go in the address; its bytes are the body.
			expect(calls()).toHaveLength(1);
			expect(calls()[0]?.slice(0, 2)).toEqual([
				'POST',
				`?${new URLSearchParams({name: 'notes.txt', type: file.type}).toString()}`,
			]);
			expect(calls()[0]?.[2]).toBe(file);
			await waitFor(() =>
				expect((screen.getByRole('button', {name: 'Send'}) as HTMLButtonElement).disabled).toBe(
					false,
				),
			);
		});

		test('opens a file the person attached in the viewer, and steps through the files of that message there, those deleted since left out', async () => {
			const chart = {...kept, fileId: 'file-2', name: 'chart.png', type: 'image/png', shown: true};
			const old = {...kept, fileId: 'file-3', name: 'old.md', gone: true};
			const sheet = {...kept, fileId: 'file-4', name: 'q3.csv', type: 'text/csv'};
			renderChatPage({
				views: {
					general: chat(general, [
						said(
							'm1',
							'person',
							`See ${ATTACHMENT_MARK} ${ATTACHMENT_MARK} ${ATTACHMENT_MARK} and ${ATTACHMENT_MARK}`,
							[kept, chart, old, sheet],
						),
						said('m2', 'assistant', 'Read them.'),
					]),
				},
			});

			const log = await screen.findByLabelText('Chat');
			// A deleted file opens nothing.
			expect(within(log).getByTitle('old.md was deleted').closest('button')).toBeNull();
			fireEvent.click(within(log).getByRole('button', {name: 'chart.png'}));

			const viewer = await screen.findByRole('dialog');
			expect(within(viewer).getByText('chart.png · 2 KB · 2 of 3')).toBeTruthy();
			const whole = within(viewer).getByRole('img');
			expect(whole.getAttribute('src')).toBe(
				'/api/orgs/acme/connections/drive-1/files/file-2/content?version=v1',
			);
			expect(whole.getAttribute('alt')).toBe('chart.png');

			// A file that is no picture, as its name, Files a click away.
			fireEvent.keyDown(viewer, {key: 'ArrowRight'});
			expect(within(viewer).getByText('q3.csv · 2 KB · 3 of 3')).toBeTruthy();
			expect(within(viewer).queryByRole('img')).toBeNull();
			expect(within(viewer).getByRole('link', {name: 'Open in Files'}).getAttribute('href')).toBe(
				'/acme/connections/drive-1?file=file-4',
			);
			fireEvent.click(within(viewer).getByRole('button', {name: 'Next file'}));
			expect(within(viewer).getByText('pricing.md · 2 KB · 1 of 3')).toBeTruthy();

			fireEvent.click(within(viewer).getByRole('button', {name: 'Close'}));
			await waitFor(() => expect(viewer.isConnected).toBe(false));
		});
	});
	describe('the browser tabs it browses in', () => {
		// Said at a time of its own, minutes past ten.
		const saidAt = (id: string, kind: ChatMessage['kind'], text: string, minute: number) => ({
			...said(id, kind, text),
			at: `2026-10-21T10:${String(minute).padStart(2, '0')}:00.000Z`,
		});
		// A tab of the person's profile the agent browses in for the chat, opened minutes past ten.
		const tabAt = (id: string, minute: number, over: Partial<ChatTab> = {}): ChatTab => ({
			id,
			connectionId: 'profile-1',
			controller: 'agent',
			agentsTab: true,
			task: 'Book a table for Friday',
			reason: null,
			url: 'https://tables.example.com/book',
			title: 'Book a table',
			asleep: false,
			at: `2026-10-21T10:${String(minute).padStart(2, '0')}:00.000Z`,
			...over,
		});
		const booking = [
			saidAt('m1', 'person', 'Book a table for Friday', 0),
			saidAt('m2', 'assistant', 'Booked it for 8pm.', 10),
		];
		const waiting = tabAt('tab-2', 4, {
			controller: 'person',
			reason: 'Sign in to the booking site, then press Done.',
			title: 'Sign in',
		});
		const cards = (log: HTMLElement) =>
			[...log.querySelectorAll<HTMLElement>('[data-tab-card]')].map((card) => [
				card.dataset.tabCard,
				card.textContent,
			]);
		// Whether `first` comes before `then` in the page.
		const before = (first: Element, then: Element) =>
			(first.compareDocumentPosition(then) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
		const popup = () => within(screen.getByRole('dialog'));
		// Waits for the popup to close, looking again every 25ms for a second at most: Testing
		// Library's waitFor never returns while base-ui's dialog closes under happy-dom.
		async function popupClosed() {
			for (let tries = 0; tries < 40 && screen.queryByRole('dialog') !== null; tries += 1) {
				await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
			}
			expect(screen.queryByRole('dialog')).toBeNull();
		}

		test('each sits where it was opened among what was said, saying where it stands, with Open', async () => {
			renderChatPage({
				views: {
					general: chat(general, booking, {
						tabs: [
							tabAt('tab-1', 2),
							tabAt('tab-3', 3, {asleep: true, url: 'https://maps.example.com/', title: 'Map'}),
							tabAt('tab-4', 12, {controller: 'person', title: 'Menu'}),
						],
					}),
				},
			});

			const log = await screen.findByLabelText('Chat');
			expect(cards(log)).toEqual([
				['working', 'Book a tableBrowsing · tables.example.comOpen'],
				['asleep', 'MapAsleep · maps.example.comOpen'],
				['taken', 'MenuYou took over · tables.example.comOpen'],
			]);
			const [working, , taken] = log.querySelectorAll('[data-tab-card]');
			const asked = within(log).getByText('Book a table for Friday');
			const answered = within(log).getByText('Booked it for 8pm.');
			expect(before(asked, working!)).toBe(true);
			expect(before(working!, answered)).toBe(true);
			expect(before(answered, taken!)).toBe(true);
			expect(within(log).getAllByRole('button', {name: /^Open /})).toHaveLength(3);
			expect(log.querySelector('.text-attention, .bg-attention')).toBeNull();
		});

		test('one handed to the person needs them, with what the agent asked, Take over, Done and Skip', async () => {
			renderChatPage({views: {general: chat(general, booking, {tabs: [waiting]})}});

			const log = await screen.findByLabelText('Chat');
			const card = within(log).getByRole('region', {name: 'Needs you'});
			expect(card.dataset.tabCard).toBe('waiting');
			expect(card.getAttribute('aria-describedby')).toBe(
				within(card).getByText('Sign in to the booking site, then press Done.').id,
			);
			expect(within(card).getByText('Needs you').className).toContain('text-attention');
			expect(within(card).getByText('Sign in · tables.example.com')).toBeTruthy();
			expect(
				within(card)
					.getAllByRole('button')
					.map((button) => button.textContent),
			).toEqual(['Skip', 'Done', 'Take over']);
		});

		test('Done gives it back, Skip and Done held back meanwhile, and the card shows the tab as it is after', async () => {
			let answer: (response: Response) => void = () => undefined;
			answering((url, init) =>
				url.endsWith('/tabs/tab-2/done') && init?.method === 'POST'
					? new Promise<Response>((resolve) => {
							answer = resolve;
						})
					: null,
			);
			renderChatPage({views: {general: chat(general, booking, {tabs: [waiting]})}});
			const card = within(await screen.findByLabelText('Chat')).getByRole('region', {
				name: 'Needs you',
			});

			fireEvent.click(within(card).getByRole('button', {name: 'Done'}));
			const giving = await within(card).findByRole('button', {name: 'Giving it back…'});
			expect(giving.hasAttribute('disabled')).toBe(true);
			expect(within(card).getByRole('button', {name: 'Skip'}).hasAttribute('disabled')).toBe(true);
			expect(fetchMock).toHaveBeenCalledWith(
				'/api/orgs/acme/connections/profile-1/browser/tabs/tab-2/done',
				expect.objectContaining({method: 'POST'}),
			);

			served.general = chat(general, booking, {
				tabs: [{...waiting, controller: 'agent', reason: null}],
			});
			await act(async () => {
				answer(new Response(null, {status: 204}));
			});
			const log = screen.getByLabelText('Chat');
			await waitFor(() =>
				expect(cards(log)).toEqual([['working', 'Sign inBrowsing · tables.example.comOpen']]),
			);
		});

		test('Skip gives it back without doing it, by its own route', async () => {
			renderChatPage({views: {general: chat(general, booking, {tabs: [waiting]})}});
			const card = within(await screen.findByLabelText('Chat')).getByRole('region', {
				name: 'Needs you',
			});
			served.general = chat(general, booking, {
				tabs: [{...waiting, controller: 'agent', reason: null}],
			});

			fireEvent.click(within(card).getByRole('button', {name: 'Skip'}));
			await waitFor(() =>
				expect(fetchMock).toHaveBeenCalledWith(
					'/api/orgs/acme/connections/profile-1/browser/tabs/tab-2/skip',
					expect.objectContaining({method: 'POST'}),
				),
			);
			const log = screen.getByLabelText('Chat');
			await waitFor(() => expect(cards(log)[0]?.[0]).toBe('working'));
		});

		test('a step the api refuses says why on its card', async () => {
			answering((url) =>
				url.endsWith('/tabs/tab-2/skip')
					? Promise.resolve(
							Response.json(
								{kind: 'conflict', message: 'The agent has the tab again.'},
								{status: 409},
							),
						)
					: null,
			);
			renderChatPage({views: {general: chat(general, booking, {tabs: [waiting]})}});
			const card = within(await screen.findByLabelText('Chat')).getByRole('region', {
				name: 'Needs you',
			});

			fireEvent.click(within(card).getByRole('button', {name: 'Skip'}));
			expect((await within(card).findByRole('alert')).textContent).toContain(
				'The agent has the tab again.',
			);
			expect(within(card).getByRole('button', {name: 'Skip'}).hasAttribute('disabled')).toBe(false);
		});

		test('Open opens the tab in the popup over the chat, watching it; Take over opens one handed over, the person’s to drive', async () => {
			const {router} = renderChatPage({
				views: {general: chat(general, booking, {tabs: [tabAt('tab-1', 2), waiting]})},
			});
			const log = await screen.findByLabelText('Chat');

			fireEvent.click(within(log).getByRole('button', {name: 'Open Book a table'}));
			expect(await screen.findByRole('dialog')).toBeTruthy();
			expect(
				popup().getByText('tables.example.com · Agent working · Book a table for Friday'),
			).toBeTruthy();
			expect(popup().getByText('Watching')).toBeTruthy();
			expect(popup().getByRole('button', {name: 'Take control'})).toBeTruthy();
			expect(router.state.location.pathname).toBe('/acme/chat/general');
			fireEvent.click(popup().getByRole('button', {name: 'Minimize'}));
			await popupClosed();

			const card = within(log).getByRole('region', {name: 'Needs you'});
			fireEvent.click(within(card).getByRole('button', {name: 'Take over'}));
			expect(await screen.findByText('You’re in control')).toBeTruthy();
			expect(popup().getByRole('button', {name: 'Done'})).toBeTruthy();
			expect(popup().getByRole('button', {name: 'Skip'})).toBeTruthy();
		});

		test('one closed is gone from the chat as it is read again', async () => {
			renderChatPage({
				views: {
					general: chat(general, booking, {
						state: {kind: 'working'},
						busy: true,
						tabs: [tabAt('tab-1', 2)],
					}),
				},
			});
			const log = await screen.findByLabelText('Chat');
			expect(cards(log)).toHaveLength(1);

			served.general = chat(general, booking, {state: {kind: 'working'}, busy: true});
			await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
			expect(cards(log)).toEqual([]);
		}, 10000);
	});
});
