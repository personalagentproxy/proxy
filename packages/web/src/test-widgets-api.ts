import {
	agendaSchema,
	answerSchema,
	askBodySchema,
	bankAccountsSchema,
	bankTransactionsSchema,
	dayRatesSchema,
	emailReplyBodySchema,
	eventChangeBodySchema,
	foundEmailsSchema,
	foundEventsSchema,
	foundFilesSchema,
	foundMeetingsSchema,
	foundRecordsSchema,
	madeEventSchema,
	mailboxesSchema,
	newEmailBodySchema,
	newEventBodySchema,
	peopleSchema,
	writtenEmailSchema,
	type AgendaEvent,
	type BankAccount,
	type BankTransaction,
	type FoundEmail,
	type FoundFile,
	type FoundMeeting,
	type FoundRecord,
	type Person,
	type SourceSummary,
} from '@proxy/contracts/widgets';
import type {z} from 'zod';
import {
	useAccounts,
	useAgenda,
	useAnswer,
	useEmails,
	useEvents,
	useFiles,
	useMailboxes,
	useMeetings,
	usePeople,
	useRates,
	useRecords,
	useTransactions,
} from '@/hooks/widget-lookups';

// A fake of the command bar's widgets' api (`/api/widgets/…`) for the web app's tests: one Google
// account with contacts, a calendar, mail and files, and one bank, answering as the api does.
// `widgetsAnswer` answers a widget request, or null for any other. Every answer is parsed by the
// api's own schema first, so the fake can't answer what the api couldn't.

function answered<S extends z.ZodType>(schema: S, body: z.input<S>): Response {
	return Response.json(schema.parse(body));
}

// What a widget sent, parsed as the api parses it, so a body the api would refuse fails the test.
function sent<S extends z.ZodType>(schema: S, init: RequestInit | undefined): z.output<S> {
	return schema.parse(JSON.parse(String(init?.body)));
}

const google: SourceSummary = {
	connectionId: 'google-1',
	integrationId: 'google',
	account: 'me@example.com',
	name: null,
};

const bank: SourceSummary = {
	connectionId: 'bank-1',
	integrationId: 'plaid',
	account: 'First Platypus Bank',
	name: null,
};

const contact = (name: string, jobTitle: string, phone: string): Person => ({
	origin: 'contacts',
	connectionId: 'google-1',
	id: `c${name.length}${name.charCodeAt(0)}`,
	name,
	emails: [`${name.toLowerCase().replace(' ', '.')}@example.com`],
	phones: [phone],
	company: 'Example',
	jobTitle,
	addresses: [],
	link: `https://contacts.google.com/person/${name.split(' ')[0]?.toLowerCase()}`,
});

export const CONTACTS = [
	contact('Jacky Doe', 'Product Designer', '+1 415 555 0178'),
	contact('Jacky Chen', 'Engineer', '+1 415 555 0100'),
	contact('Hugo Brandt', 'Operations', '+49 30 5557 0123'),
	contact('Paul Mercer', 'Engineering Manager', '+44 20 7946 0321'),
];

function people(url: URL) {
	const names = url.searchParams.getAll('name');
	return {
		sources: [google],
		people: names.map((name) => ({
			name,
			// As Google's search: the names beginning with every word searched for.
			matches: CONTACTS.filter((candidate) =>
				name
					.toLowerCase()
					.split(' ')
					.every((wanted) =>
						candidate.name
							.toLowerCase()
							.split(' ')
							.some((word) => word.startsWith(wanted)),
					),
			),
		})),
		failed: [],
	};
}

// Focus time from 2 to 4 in the afternoon of whatever day is asked for, on the test's clock.
function agenda(url: URL) {
	const day = new Date(url.searchParams.get('from') ?? '');
	const at = (hour: number) => {
		const time = new Date(day);
		time.setHours(hour, 0, 0, 0);
		return time.toISOString();
	};
	return {
		sources: [google],
		calendars: [
			{
				connectionId: 'google-1',
				id: 'me@example.com',
				name: 'me@example.com',
				primary: true,
				writable: true,
				color: null,
			},
			{
				connectionId: 'google-1',
				id: 'team@group.calendar.google.com',
				name: 'Team',
				primary: false,
				writable: true,
				color: null,
			},
		],
		events: [
			{
				connectionId: 'google-1',
				calendarId: 'me@example.com',
				id: 'e1',
				title: 'Focus time',
				start: at(14),
				end: at(16),
				allDay: false,
				location: '',
				guests: [],
				editable: true,
				link: null,
			},
		],
		target: {connectionId: 'google-1', calendarId: 'me@example.com'},
		failed: [],
	};
}

// Hugo's 1:1, on the Tuesday after the day searched from and the one after, found by his name or
// his address, as Google's search finds guests.
function foundEvents(url: URL) {
	const from = new Date(url.searchParams.get('from') ?? '');
	const searches = url.searchParams.getAll('search');
	const tuesday = (weeks: number, hour: number) => {
		const time = new Date(from);
		time.setDate(time.getDate() + ((9 - time.getDay()) % 7 || 7) + weeks * 7);
		time.setHours(hour, 0, 0, 0);
		return time.toISOString();
	};
	const found = searches.some((search) => /hugo/i.test(search));
	return {
		sources: [google],
		events: found
			? [0, 1].map((weeks): AgendaEvent => ({
					connectionId: 'google-1',
					calendarId: 'me@example.com',
					id: `hugo-${weeks}`,
					title: 'Hugo / me',
					start: tuesday(weeks, 15),
					end: tuesday(weeks, 16),
					allDay: false,
					location: 'Nopa',
					guests: ['hugo.brandt@example.com'],
					editable: true,
					link: `https://calendar.google.com/event?eid=hugo-${weeks}`,
				}))
			: [],
		failed: [],
	};
}

const EMAILS: FoundEmail[] = [
	{
		connectionId: 'google-1',
		id: 'm1',
		from: 'Sam Lee <sam.lee@example.com>',
		subject: 'Invoice #1042 for September',
		date: '2026-10-11T10:00:00.000Z',
		unread: true,
		link: 'https://mail.google.com/mail/?authuser=me%40example.com#all/m1',
	},
];

const EMAIL_TEXT = [
	'Hi Alex,',
	'',
	'Invoice #1042 for September is attached. Could you let me know once it is paid?',
	'',
	'Thanks,',
	'Sam',
	'',
	'On Mon, Sep 14, 2026 at 9:12 AM Alex Kim <me@example.com> wrote:',
	'> Thanks, paid.',
].join('\n');

const FILES: FoundFile[] = [
	{
		connectionId: 'google-1',
		id: 'f1',
		name: 'Pricing 2026',
		kind: 'Spreadsheet',
		owner: 'Paul Mercer',
		modified: '2026-10-08T09:00:00.000Z',
		link: 'https://docs.google.com/spreadsheets/d/f1',
		matched: 'name',
	},
];

const granola: SourceSummary = {
	connectionId: 'granola-1',
	integrationId: 'granola',
	account: 'me@example.com',
	name: null,
};

export const MEETINGS: FoundMeeting[] = [
	{
		connectionId: 'granola-1',
		id: 'm2',
		title: 'Hugo / me',
		date: 'Oct 13, 2026 3:00 PM PDT',
		participants: 'Me (note creator), Hugo Brandt <hugo.brandt@example.com>',
		link: 'https://notes.granola.ai/d/m2',
	},
	{
		connectionId: 'granola-1',
		id: 'm1',
		title: 'Pricing review',
		date: 'Oct 6, 2026 11:00 AM PDT',
		participants: 'Me (note creator), Hugo Brandt <hugo.brandt@example.com>',
		link: 'https://notes.granola.ai/d/m1',
	},
];

const notion: SourceSummary = {
	connectionId: 'notion-1',
	integrationId: 'notion',
	account: 'Example workspace',
	name: null,
};

const linear: SourceSummary = {
	connectionId: 'linear-1',
	integrationId: 'linear',
	account: 'Example',
	name: null,
};

const PAGES: FoundRecord[] = [
	{
		connectionId: 'notion-1',
		id: 'p2',
		title: 'Team handbook',
		updated: '2026-10-09T09:00:00.000Z',
		link: 'https://www.notion.so/p2',
	},
	{
		connectionId: 'notion-1',
		id: 'p1',
		title: 'Pricing FAQ',
		updated: '2026-10-02T09:00:00.000Z',
		link: 'https://www.notion.so/p1',
	},
];

const ISSUES: FoundRecord[] = [
	{
		connectionId: 'linear-1',
		id: 'ENG-12',
		title: 'Checkout fails on Safari',
		updated: '2026-10-13T09:00:00.000Z',
		link: 'https://linear.app/example/issue/ENG-12',
	},
];

// Notion's pages and Linear's issues, whatever the words.
function records(url: URL) {
	if (url.searchParams.get('collection') === 'pages') {
		return {sources: [notion], records: PAGES, failed: []};
	}
	return {sources: [linear], records: ISSUES, failed: []};
}

// What each meeting, file, email, page or issue says of anything asked of it.
function answer(body: z.output<typeof askBodySchema>) {
	const meeting = MEETINGS.find((candidate) => candidate.id === body.id);
	if (body.collectionId === 'notes' && meeting) {
		return {
			title: meeting.title,
			link: meeting.link,
			found: true,
			answer: `You talked with Hugo about hiring, in ${meeting.title}.`,
			quotes: ['We should hire two more engineers.'],
			cut: false,
		};
	}
	if (body.collectionId === 'files') {
		return {
			title: 'Pricing 2026',
			link: null,
			found: false,
			answer: 'The file doesn’t say; it lists prices.',
			quotes: [],
			cut: false,
		};
	}
	return {
		title: body.id,
		link: null,
		found: true,
		answer: `The ${body.collectionId} ${body.id} says so.`,
		quotes: [],
		cut: false,
	};
}

export const ACCOUNTS: BankAccount[] = [
	{
		connectionId: 'bank-1',
		id: 'checking',
		name: 'Plaid Checking',
		type: 'Checking',
		mask: '0000',
		owed: false,
		balance: 110,
		available: 100,
		limit: null,
		currency: 'USD',
	},
	{
		connectionId: 'bank-1',
		id: 'card',
		name: 'Plaid Credit Card',
		type: 'Credit card',
		mask: '3333',
		owed: true,
		balance: 410,
		available: 1590,
		limit: 2000,
		currency: 'USD',
	},
];

const transaction = (
	id: string,
	accountId: string,
	date: string,
	merchant: string | null,
	name: string,
	amount: number,
	category: string | null,
	pending = false,
): BankTransaction => ({
	connectionId: 'bank-1',
	accountId,
	id,
	date,
	name,
	merchant,
	amount,
	currency: 'USD',
	category,
	pending,
});

// On the test's clock, Wednesday 14 October 2026: this month's, and September's before them.
export const TRANSACTIONS = [
	transaction(
		'uber',
		'checking',
		'2026-10-11',
		'Uber',
		'Uber 063015 SF**POOL**',
		-5.4,
		'TRANSPORTATION',
	),
	transaction('payroll', 'checking', '2026-10-10', null, 'ACME PAYROLL', 2500, 'INCOME', true),
	transaction(
		'wholefoods',
		'card',
		'2026-10-03',
		'Whole Foods',
		'WHOLEFDS SF 10013',
		-82.15,
		'FOOD_AND_DRINK',
	),
	transaction('netflix', 'card', '2026-10-01', 'Netflix', 'Netflix.com', -15.49, 'ENTERTAINMENT'),
	transaction('nopa', 'card', '2026-09-20', 'Nopa', 'NOPA SAN FRANCISCO', -64, 'FOOD_AND_DRINK'),
	transaction(
		'uber-sep',
		'checking',
		'2026-09-12',
		'Uber',
		'Uber 091215 SF**POOL**',
		-12.8,
		'TRANSPORTATION',
	),
];

function transactions(url: URL) {
	const from = url.searchParams.get('from') ?? '';
	const to = url.searchParams.get('to') ?? '';
	return {
		sources: [bank],
		accounts: ACCOUNTS,
		transactions: TRANSACTIONS.filter((one) => one.date >= from && one.date <= to),
		more: false,
		failed: [],
	};
}

export function widgetsAnswer(input: string, init?: RequestInit): Response | null {
	// The routes are under the organization the address names (`/api/orgs/:org/…`), whichever it is.
	const url = new URL(input.replace(/^\/api\/orgs\/[^/]+\//, '/api/'), 'http://localhost');
	// An email opened whole, as Reply to email shows what it answers.
	if (url.pathname === '/api/connections/google-1/collections/emails/records/m1') {
		return Response.json({
			id: 'm1',
			values: {subject: EMAILS[0]?.subject ?? '', body: EMAIL_TEXT},
			updatedAt: '',
		});
	}
	if (!url.pathname.startsWith('/api/widgets/')) {
		return null;
	}
	const route = `${init?.method ?? 'GET'} ${url.pathname}`;
	if (route === 'GET /api/widgets/people') {
		return answered(peopleSchema, people(url));
	}
	if (route === 'GET /api/widgets/agenda') {
		return answered(agendaSchema, agenda(url));
	}
	if (route === 'GET /api/widgets/events') {
		return answered(foundEventsSchema, foundEvents(url));
	}
	if (route === 'POST /api/widgets/events') {
		const made = sent(newEventBodySchema, init);
		return answered(madeEventSchema, {
			title: 'Made',
			link: 'https://calendar.google.com/event?eid=1',
			meet: made.meet ? {status: 'made', link: 'https://meet.google.com/abc-defg-hij'} : null,
		});
	}
	if (route === 'PUT /api/widgets/events') {
		sent(eventChangeBodySchema, init);
		return answered(madeEventSchema, {
			title: 'Changed',
			link: 'https://calendar.google.com/event?eid=hugo-0',
			meet: null,
		});
	}
	if (route === 'GET /api/widgets/emails') {
		return answered(foundEmailsSchema, {sources: [google], emails: EMAILS, failed: []});
	}
	if (route === 'POST /api/widgets/emails') {
		sent(newEmailBodySchema, init);
		return answered(writtenEmailSchema, {sent: true});
	}
	if (route === 'POST /api/widgets/emails/reply') {
		sent(emailReplyBodySchema, init);
		return answered(writtenEmailSchema, {sent: true});
	}
	if (route === 'GET /api/widgets/mailboxes') {
		return answered(mailboxesSchema, {sources: [google], target: 'google-1'});
	}
	if (route === 'GET /api/widgets/rates') {
		return answered(dayRatesSchema, {
			date: '2026-10-14',
			rates: {EUR: 1, USD: 1.1195, GBP: 0.84385, JPY: 177.39, CHF: 0.933, CAD: 1.5918},
		});
	}
	if (route === 'GET /api/widgets/files') {
		return answered(foundFilesSchema, {sources: [google], files: FILES, failed: []});
	}
	if (route === 'GET /api/widgets/meetings') {
		const people = url.searchParams.getAll('with').map((person) => person.toLowerCase());
		const meetings = MEETINGS.filter((meeting) =>
			people.every((person) => meeting.participants.toLowerCase().includes(person)),
		);
		return answered(foundMeetingsSchema, {sources: [granola], meetings, failed: []});
	}
	if (route === 'GET /api/widgets/records') {
		return answered(foundRecordsSchema, records(url));
	}
	if (route === 'POST /api/widgets/answer') {
		return answered(answerSchema, answer(sent(askBodySchema, init)));
	}
	if (route === 'GET /api/widgets/accounts') {
		return answered(bankAccountsSchema, {sources: [bank], accounts: ACCOUNTS, failed: []});
	}
	if (route === 'GET /api/widgets/transactions') {
		return answered(bankTransactionsSchema, transactions(url));
	}
	return Response.json({error: 'not_found'}, {status: 404});
}

/** Forgets what the widgets read, between tests. */
export function clearWidgetLookups(): void {
	for (const lookup of [
		usePeople,
		useAgenda,
		useEvents,
		useEmails,
		useMailboxes,
		useFiles,
		useMeetings,
		useAnswer,
		useRates,
		useRecords,
		useAccounts,
		useTransactions,
	]) {
		lookup.clear();
	}
}
