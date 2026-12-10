import {beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import {Ok, type Result} from 'ts-results-es';

import type {ApiError} from '@proxy/utils';
import {findCollection, findIntegration, type Collection} from '@proxy/integrations';

const markCredentialRejected = mock(async () => Ok(true));
mock.module('@proxy/db/connection', () => ({markCredentialRejected, updateConnectionCredential: mock(), getConnectionCredential: mock(async () => Ok(null))}));

mock.module('../observability/log', () => ({
	log: {debug: mock(), info: mock(), warn: mock(), error: mock()},
	serializeError: mock(() => ({})),
}));

mock.module('../utils/env', () => ({env: {NODE_ENV: 'production', APP_URL: 'https://app.example.com', GOOGLE_CLIENT_ID: 'client-1', GOOGLE_CLIENT_SECRET: 'secret-1'}}));

mock.module('../utils/secret-crypto', () => ({
	encryptSecret: (plaintext: string): Result<string, ApiError> => Ok(`enc:${plaintext}`),
	decryptSecret: (stored: string): Result<string, ApiError> => Ok(stored.replace(/^enc:/, '')),
}));

function events(): Collection {
	const integration = findIntegration('google');
	const found = integration && findCollection(integration, 'events');
	if (!found) {
		throw new Error('No events collection');
	}
	return found;
}

// What a refusal says, or its kind where it says nothing of its own.
function messageOf<T>(result: Result<T, ApiError> | undefined): string | null {
	if (!result || result.isOk()) {
		return null;
	}
	return ('message' in result.error && result.error.message) || result.error.kind;
}

const CREDENTIAL = {accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), scopes: [], email: 'alex@example.com'};

const target = {
	connection: {
		id: 'google-1',
		integrationId: 'google',
		orgId: 'org-1',
		ownerUserId: 'user-1',
		sharedWithEveryone: false,
		shares: [],
		account: 'alex@example.com',
		createdAt: new Date(),
		tools: null,
		name: null,
		defaults: [],
		credentialRejectedAt: null,
		credential: `enc:${JSON.stringify(CREDENTIAL)}`,
	},
	collection: events(),
};

const PRIMARY = {id: 'alex@example.com', summary: 'alex@example.com', primary: true, timeZone: 'Europe/Berlin'};
const TEAM = {id: 'team@group.calendar.google.com', summary: 'Team', summaryOverride: 'Acme team', description: 'Offsites and launches', timeZone: 'Europe/Berlin'};

// Sam invited Alex; Room 3 is booked.
const PLANNING = {
	id: 'ev2',
	status: 'confirmed',
	htmlLink: 'https://www.google.com/calendar/event?eid=ev2',
	summary: 'Q4 planning',
	location: 'Room 3',
	start: {dateTime: '2026-10-15T14:00:00+02:00'},
	end: {dateTime: '2026-10-15T15:30:00+02:00'},
	organizer: {email: 'sam@example.com', displayName: 'Sam Lee'},
	attendees: [
		{email: 'sam@example.com', displayName: 'Sam Lee', organizer: true, responseStatus: 'accepted'},
		{email: 'alex@example.com', self: true, responseStatus: 'needsAction'},
		{email: 'lee@example.com', responseStatus: 'tentative'},
		{email: 'room-3@resource.calendar.google.com', resource: true, responseStatus: 'accepted'},
	],
	recurringEventId: 'ev2base',
	hangoutLink: 'https://meet.google.com/abc-defg-hij',
	updated: '2026-10-01T08:00:00.000Z',
};

const OFFSITE = {
	id: 'ev3',
	status: 'confirmed',
	summary: 'Offsite',
	start: {date: '2026-10-20'},
	end: {date: '2026-10-22'},
	organizer: {email: 'alex@example.com', self: true},
	updated: '2026-10-02T08:00:00.000Z',
};

const FOCUS = {
	id: 'ev1',
	status: 'confirmed',
	summary: 'Focus',
	start: {dateTime: '2026-10-15T09:00:00+02:00'},
	end: {dateTime: '2026-10-15T11:00:00+02:00'},
	organizer: {email: 'alex@example.com', self: true},
	updated: '2026-10-01T07:00:00.000Z',
};

type Request = {method: string; url: URL; body: string};

const google = {requests: [] as Request[], answer: (_request: Request): Response | null => null};

const EVENTS: Record<string, object> = {ev1: FOCUS, ev2: PLANNING, ev3: OFFSITE};

spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
	const request = {method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? init.body : ''};
	google.requests.push(request);
	const custom = google.answer(request);
	if (custom) {
		return custom;
	}
	const path = decodeURIComponent(url.pathname);
	if (path === '/calendar/v3/users/me/calendarList') {
		return Response.json({items: [TEAM, PRIMARY]});
	}
	if (path.startsWith('/calendar/v3/users/me/calendarList/')) {
		const id = path.split('/').at(-1);
		return Response.json(id === TEAM.id ? TEAM : PRIMARY);
	}
	if (path.endsWith('/events') && request.method === 'GET') {
		return Response.json({items: [FOCUS, PLANNING], nextPageToken: 'google-page-2'});
	}
	if (path.endsWith('/events') && request.method === 'POST') {
		return Response.json({id: 'ev9', status: 'confirmed', organizer: {self: true}, ...JSON.parse(request.body)});
	}
	const id = path.split('/').at(-1) ?? '';
	const event = EVENTS[id];
	if (!event) {
		return Response.json({error: {code: 404, message: 'Not Found'}}, {status: 404});
	}
	if (request.method === 'PATCH') {
		return Response.json({...event, ...JSON.parse(request.body)});
	}
	return Response.json(event);
}) as typeof fetch);

beforeEach(() => {
	google.requests = [];
	google.answer = () => null;
});

const LIST = {search: null, page: null, filter: null, parent: null};

describe('listing', () => {
	test('the top is the calendars, the primary first, each holding its events', async () => {
		const {eventsConnector} = await import('./google-events');
		const page = (await eventsConnector.list(target, LIST)).unwrap();

		expect(page.records.map((record) => [record.id, record.values.title, record.hasChildren])).toEqual([
			['alex@example.com', 'alex@example.com', true],
			['team@group.calendar.google.com', 'Acme team', true],
		]);
		expect(page.nextPage).toBeNull();

		const paged = await eventsConnector.list(target, {...LIST, page: 'next'});
		expect(paged.isErr() && paged.error.kind).toBe('validation_error');
	});

	test("inside a calendar are its events from now on, soonest first, every time a repeating one comes round, and the calendar's name in the trail", async () => {
		const {eventsConnector} = await import('./google-events');
		const before = Date.now();
		const page = (await eventsConnector.list(target, {...LIST, parent: TEAM.id})).unwrap();

		const list = google.requests.find((request) => request.url.pathname.endsWith('/events'));
		expect(decodeURIComponent(list?.url.pathname ?? '')).toBe('/calendar/v3/calendars/team@group.calendar.google.com/events');
		expect(list?.url.searchParams.get('singleEvents')).toBe('true');
		expect(list?.url.searchParams.get('orderBy')).toBe('startTime');
		expect(Date.parse(list?.url.searchParams.get('timeMin') ?? '')).toBeGreaterThanOrEqual(before - 1000);
		expect(page.records.map((record) => record.id)).toEqual(['team@group.calendar.google.com:ev1', 'team@group.calendar.google.com:ev2']);
		expect(page.trail).toEqual([{id: TEAM.id, title: 'Acme team'}]);
		expect(page.nextPage).not.toBeNull();
	});

	test('the next page goes on from where the first began, with Google’s token', async () => {
		const {eventsConnector} = await import('./google-events');
		const first = (await eventsConnector.list(target, {...LIST, parent: TEAM.id})).unwrap();
		const firstFrom = google.requests.find((request) => request.url.pathname.endsWith('/events'))?.url.searchParams.get('timeMin');
		google.requests = [];
		await eventsConnector.list(target, {...LIST, parent: TEAM.id, page: first.nextPage});

		const second = google.requests.find((request) => request.url.pathname.endsWith('/events'));
		expect(second?.url.searchParams.get('pageToken')).toBe('google-page-2');
		expect(second?.url.searchParams.get('timeMin')).toBe(firstFrom ?? '');
	});

	test("a search that begins with a day lists from that day's start on the calendar's clock, its words searched for", async () => {
		const {eventsConnector} = await import('./google-events');
		await eventsConnector.list(target, {...LIST, search: '2026-10-15 planning'});

		const list = google.requests.find((request) => request.url.pathname.endsWith('/events'));
		expect(decodeURIComponent(list?.url.pathname ?? '')).toBe('/calendar/v3/calendars/alex@example.com/events');
		expect(list?.url.searchParams.get('timeMin')).toBe('2026-10-14T22:00:00.000Z');
		expect(list?.url.searchParams.get('q')).toBe('planning');
	});

	test('a search of words alone is from now on, in the primary calendar at the top', async () => {
		const {eventsConnector} = await import('./google-events');
		const page = (await eventsConnector.list(target, {...LIST, search: 'planning'})).unwrap();

		const list = google.requests.find((request) => request.url.pathname.endsWith('/events'));
		expect(list?.url.searchParams.get('q')).toBe('planning');
		expect(page.trail).toBeUndefined();
	});

	test('events hold nothing to list', async () => {
		const {eventsConnector} = await import('./google-events');
		const result = await eventsConnector.list(target, {...LIST, parent: 'alex@example.com:ev1'});

		expect(messageOf(result)).toBe('Events hold nothing: give a calendar’s id as parent');
	});
});

describe('opening', () => {
	test("an invitation reads with its guests by address, their answers, the account's own, the organizer, and where it repeats", async () => {
		const {eventsConnector} = await import('./google-events');
		const record = (await eventsConnector.get(target, 'alex@example.com:ev2')).unwrap();

		expect(record.values).toEqual({
			title: 'Q4 planning',
			kind: 'Event',
			start: '2026-10-15T14:00:00+02:00',
			end: '2026-10-15T15:30:00+02:00',
			location: 'Room 3',
			guests: 'sam@example.com, lee@example.com',
			description: '',
			answers: 'Sam Lee <sam@example.com>: Accepted\nlee@example.com: Maybe',
			response: 'Needs action',
			organizer: 'Sam Lee <sam@example.com>',
			repeats: 'Yes',
			meet: 'Yes',
			meeting: 'https://meet.google.com/abc-defg-hij',
		});
		expect(record.url).toBe('https://www.google.com/calendar/event?eid=ev2');
	});

	test("an all-day event's end reads as its last day, and the account's own event has no answer", async () => {
		const {eventsConnector} = await import('./google-events');
		const record = (await eventsConnector.get(target, 'alex@example.com:ev3')).unwrap();

		expect(record.values).toMatchObject({start: '2026-10-20', end: '2026-10-21', response: '', organizer: '', meet: '', meeting: ''});
	});

	test('a calendar opens as one, and an event that is gone or an id that is no event is not found', async () => {
		const {eventsConnector} = await import('./google-events');

		expect((await eventsConnector.get(target, TEAM.id)).unwrap().values).toEqual({title: 'Acme team', kind: 'Calendar', description: 'Offsites and launches'});
		expect(messageOf(await eventsConnector.get(target, 'alex@example.com:gone'))).toBe('not_found');
		expect(messageOf(await eventsConnector.get(target, 'alex@example.com:ev/1'))).toBe('not_found');
	});
});

const BLANK = {title: '', start: '', end: '', location: '', guests: '', description: '', meet: ''};

// An event as Google answers a Google Meet asked for with it: made, still being made, or not made.
function withConference(event: Record<string, unknown>, statusCode: 'success' | 'pending' | 'failure'): object {
	const made = statusCode === 'success';
	return {
		id: 'ev9',
		status: 'confirmed',
		organizer: {self: true},
		...event,
		...(made ? {hangoutLink: 'https://meet.google.com/new-meet-ing'} : {}),
		conferenceData: {
			createRequest: {status: {statusCode}},
			...(made ? {conferenceSolution: {key: {type: 'hangoutsMeet'}}, entryPoints: [{entryPointType: 'video', uri: 'https://meet.google.com/new-meet-ing'}]} : {}),
		},
	};
}

describe('creating', () => {
	test('an event without guests goes in the calendar given, on its clock, an hour long, telling no one', async () => {
		const {eventsConnector} = await import('./google-events');
		const record = (await eventsConnector.create(target, {...BLANK, title: 'Focus', start: '2026-10-15 09:30'}, TEAM.id)).unwrap();

		const insert = google.requests.find((request) => request.method === 'POST');
		expect(decodeURIComponent(insert?.url.pathname ?? '')).toBe('/calendar/v3/calendars/team@group.calendar.google.com/events');
		expect(insert?.url.searchParams.get('sendUpdates')).toBe('none');
		expect(JSON.parse(insert?.body ?? '')).toEqual({
			summary: 'Focus',
			start: {dateTime: '2026-10-15T09:30:00', timeZone: 'Europe/Berlin'},
			end: {dateTime: '2026-10-15T10:30:00', timeZone: 'Europe/Berlin'},
		});
		expect(insert?.url.searchParams.get('conferenceDataVersion')).toBeNull();
		expect(record.id).toBe('team@group.calendar.google.com:ev9');
	});

	test('one made at the top goes in the primary calendar, by its own id', async () => {
		const {eventsConnector} = await import('./google-events');
		const record = (await eventsConnector.create(target, {...BLANK, title: 'Focus', start: '2026-10-15T09:30:00Z'}, null)).unwrap();

		const insert = google.requests.find((request) => request.method === 'POST');
		expect(JSON.parse(insert?.body ?? '').start).toEqual({dateTime: '2026-10-15T09:30:00Z'});
		expect(JSON.parse(insert?.body ?? '').end).toEqual({dateTime: '2026-10-15T10:30:00Z'});
		expect(record.id).toBe('alex@example.com:ev9');
	});

	test("an all-day event's end is written as its last day, which Google keeps as the day after", async () => {
		const {eventsConnector} = await import('./google-events');
		await eventsConnector.create(target, {...BLANK, title: 'Offsite', start: '2026-10-20', end: '2026-10-21'}, null);
		await eventsConnector.create(target, {...BLANK, title: 'Holiday', start: '2026-10-23'}, null);

		const [offsite, holiday] = google.requests.filter((request) => request.method === 'POST').map((request) => JSON.parse(request.body));
		expect([offsite.start, offsite.end]).toEqual([{date: '2026-10-20'}, {date: '2026-10-22'}]);
		expect([holiday.start, holiday.end]).toEqual([{date: '2026-10-23'}, {date: '2026-10-24'}]);
	});

	test('guests are invited, and Google emails them', async () => {
		const {eventsConnector} = await import('./google-events');
		await eventsConnector.create(target, {...BLANK, title: 'Q4 planning', start: '2026-10-15T14:00', guests: 'Sam@example.com, Lee <lee@example.com>'}, null);

		const insert = google.requests.find((request) => request.method === 'POST');
		expect(insert?.url.searchParams.get('sendUpdates')).toBe('all');
		expect(JSON.parse(insert?.body ?? '').attendees).toEqual([{email: 'sam@example.com'}, {email: 'lee@example.com'}]);
	});

	test('a Google Meet asked for is made by Google with the event, a new request each time, and its link read back', async () => {
		const {eventsConnector} = await import('./google-events');
		google.answer = (request) => (request.method === 'POST' ? Response.json(withConference(JSON.parse(request.body), 'success')) : null);
		const record = (await eventsConnector.create(target, {...BLANK, title: 'Pricing review', start: '2026-10-15T14:00', guests: 'dana@example.com', meet: 'Yes'}, null)).unwrap();
		await eventsConnector.create(target, {...BLANK, title: 'Pricing review, again', start: '2026-10-16T14:00', meet: 'Yes'}, null);

		const [insert, again] = google.requests.filter((request) => request.method === 'POST');
		expect(insert?.url.searchParams.get('conferenceDataVersion')).toBe('1');
		expect(insert?.url.searchParams.get('sendUpdates')).toBe('all');
		const asked = JSON.parse(insert?.body ?? '').conferenceData;
		expect(asked).toEqual({createRequest: {requestId: expect.any(String), conferenceSolutionKey: {type: 'hangoutsMeet'}}});
		expect(JSON.parse(again?.body ?? '').conferenceData.createRequest.requestId).not.toBe(asked.createRequest.requestId);
		expect(record.values).toMatchObject({meet: 'Yes', meeting: 'https://meet.google.com/new-meet-ing'});
	});

	test('a Google Meet Google is still making, or didn’t make, says so rather than giving a link', async () => {
		const {eventsConnector} = await import('./google-events');
		google.answer = (request) => (request.method === 'POST' ? Response.json(withConference(JSON.parse(request.body), 'pending')) : null);
		const pending = (await eventsConnector.create(target, {...BLANK, title: 'Standup', start: '2026-10-15T09:00', meet: 'Yes'}, null)).unwrap();
		google.answer = (request) => (request.method === 'POST' ? Response.json(withConference(JSON.parse(request.body), 'failure')) : null);
		const failed = (await eventsConnector.create(target, {...BLANK, title: 'Standup', start: '2026-10-15T09:00', meet: 'Yes'}, null)).unwrap();

		expect(pending.values.meet).toBe('Yes');
		expect(pending.values.meeting).toStartWith('Pending: Google is still making the Google Meet call');
		expect(failed.values.meet).toBe('');
		expect(failed.values.meeting).toContain('Google didn’t make the Google Meet call asked for, as where a Google Workspace admin turned Meet off');
	});

	test('a Google Meet is refused before the event is made where the calendar has Meet off', async () => {
		const {eventsConnector} = await import('./google-events');
		google.answer = (request) => (request.url.pathname.includes('/calendarList/') ? Response.json({...PRIMARY, conferenceProperties: {allowedConferenceSolutionTypes: []}}) : null);

		expect(messageOf(await eventsConnector.create(target, {...BLANK, title: 'Standup', start: '2026-10-15T09:00', meet: 'Yes'}, null))).toContain('Google Meet is off for this calendar');
		expect(google.requests.filter((request) => request.method === 'POST')).toEqual([]);
		// Without one asked for, it is made as any event.
		expect((await eventsConnector.create(target, {...BLANK, title: 'Standup', start: '2026-10-15T09:00'}, null)).isOk()).toBe(true);
	});

	test('a time Google would not take, a missing start or a day with a time is refused before Google is asked', async () => {
		const {eventsConnector} = await import('./google-events');

		expect(messageOf(await eventsConnector.create(target, {...BLANK, start: 'tomorrow at 3'}, null))).toContain('Write start as a time, 2026-10-15T14:00');
		expect(messageOf(await eventsConnector.create(target, {...BLANK, start: '2026-02-30'}, null))).toContain('Write start as a time');
		expect(messageOf(await eventsConnector.create(target, BLANK, null))).toContain('Say when the event starts');
		expect(messageOf(await eventsConnector.create(target, {...BLANK, start: '2026-10-15', end: '2026-10-15T10:00'}, null))).toBe(
			'Write start and end both as days, for an all-day event, or both as times',
		);
		expect(messageOf(await eventsConnector.create(target, {...BLANK, start: '2026-10-15T09:00', guests: 'sam'}, null))).toBe('Write each guest as their email address, not “sam”');
		expect(google.requests.filter((request) => request.method === 'POST')).toEqual([]);
	});
});

describe('editing', () => {
	test('only what was written differently is sent, and an event without guests tells no one', async () => {
		const {eventsConnector} = await import('./google-events');
		const before = (await eventsConnector.get(target, 'alex@example.com:ev1')).unwrap();
		google.requests = [];
		await eventsConnector.update(target, 'alex@example.com:ev1', {...before.values, title: 'Deep work'});

		const patch = google.requests.find((request) => request.method === 'PATCH');
		expect(JSON.parse(patch?.body ?? '')).toEqual({summary: 'Deep work'});
		expect(patch?.url.searchParams.get('sendUpdates')).toBe('none');
	});

	test('a start moved without a new end keeps the event as long as it was', async () => {
		const {eventsConnector} = await import('./google-events');
		const before = (await eventsConnector.get(target, 'alex@example.com:ev1')).unwrap();
		await eventsConnector.update(target, 'alex@example.com:ev1', {...before.values, start: '2026-10-16T13:00'});
		await eventsConnector.update(target, 'alex@example.com:ev3', {...BLANK, title: 'Offsite', start: '2026-10-27', end: '2026-10-21'});

		const [moved, offsite] = google.requests.filter((request) => request.method === 'PATCH').map((request) => JSON.parse(request.body));
		expect(moved).toEqual({start: {dateTime: '2026-10-16T13:00:00', timeZone: 'Europe/Berlin'}, end: {dateTime: '2026-10-16T15:00:00', timeZone: 'Europe/Berlin'}});
		expect(offsite).toEqual({start: {date: '2026-10-27'}, end: {date: '2026-10-29'}});
	});

	test('changing the guests keeps the account, the rooms and the answers of those still invited, and Google tells them', async () => {
		const {eventsConnector} = await import('./google-events');
		const before = (await eventsConnector.get(target, 'alex@example.com:ev2')).unwrap();
		await eventsConnector.update(target, 'alex@example.com:ev2', {...before.values, guests: 'sam@example.com, kim@example.com'});

		const patch = google.requests.find((request) => request.method === 'PATCH');
		expect(patch?.url.searchParams.get('sendUpdates')).toBe('all');
		expect(JSON.parse(patch?.body ?? '')).toEqual({
			attendees: [
				{email: 'sam@example.com', displayName: 'Sam Lee', organizer: true, responseStatus: 'accepted'},
				{email: 'alex@example.com', self: true, responseStatus: 'needsAction'},
				{email: 'room-3@resource.calendar.google.com', resource: true, responseStatus: 'accepted'},
				{email: 'kim@example.com'},
			],
		});
	});

	test('a Google Meet asked for on an event without a video call is added, and its guests told', async () => {
		const {eventsConnector} = await import('./google-events');
		const before = (await eventsConnector.get(target, 'alex@example.com:ev1')).unwrap();
		google.answer = (request) => (request.method === 'PATCH' ? Response.json(withConference({...FOCUS, ...JSON.parse(request.body)}, 'success')) : null);
		const record = (await eventsConnector.update(target, 'alex@example.com:ev1', {...before.values, meet: 'Yes'})).unwrap();

		const patch = google.requests.find((request) => request.method === 'PATCH');
		expect(patch?.url.searchParams.get('conferenceDataVersion')).toBe('1');
		expect(JSON.parse(patch?.body ?? '')).toEqual({conferenceData: {createRequest: {requestId: expect.any(String), conferenceSolutionKey: {type: 'hangoutsMeet'}}}});
		expect(record.values.meeting).toBe('https://meet.google.com/new-meet-ing');
	});

	test('an event’s Google Meet is kept, never taken off, and one with another video call gets none', async () => {
		const {eventsConnector} = await import('./google-events');
		const planning = (await eventsConnector.get(target, 'alex@example.com:ev2')).unwrap();
		await eventsConnector.update(target, 'alex@example.com:ev2', {...planning.values, meet: 'Yes'});
		expect(messageOf(await eventsConnector.update(target, 'alex@example.com:ev2', {...planning.values, meet: 'No'}))).toBe(
			'An event’s Google Meet isn’t taken off here: take it off in Google Calendar',
		);
		const zoom = {...FOCUS, conferenceData: {conferenceSolution: {key: {type: 'addOn'}}, entryPoints: [{entryPointType: 'video', uri: 'https://zoom.example.com/j/1'}]}};
		google.answer = (request) => (request.url.pathname.endsWith('/ev1') && request.method === 'GET' ? Response.json(zoom) : null);
		const focus = (await eventsConnector.get(target, 'alex@example.com:ev1')).unwrap();
		expect(focus.values).toMatchObject({meet: '', meeting: 'https://zoom.example.com/j/1'});
		expect(messageOf(await eventsConnector.update(target, 'alex@example.com:ev1', {...focus.values, meet: 'Yes'}))).toBe('The event has a video call already: https://zoom.example.com/j/1');

		expect(google.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
	});

	test('nothing written differently sends nothing', async () => {
		const {eventsConnector} = await import('./google-events');
		const before = (await eventsConnector.get(target, 'alex@example.com:ev2')).unwrap();
		await eventsConnector.update(target, 'alex@example.com:ev2', {...before.values});

		expect(google.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
	});
});

describe('answering an invitation', () => {
	test("sets the account's own answer and tells the organizer", async () => {
		const {eventsConnector} = await import('./google-events');
		const record = (await eventsConnector.commands?.accept?.(target, 'alex@example.com:ev2'))?.unwrap();

		const patch = google.requests.find((request) => request.method === 'PATCH');
		expect(patch?.url.searchParams.get('sendUpdates')).toBe('all');
		expect(JSON.parse(patch?.body ?? '').attendees[1]).toEqual({email: 'alex@example.com', self: true, responseStatus: 'accepted'});
		expect(record?.values.response).toBe('Accepted');
	});

	test("the account's own event is not answered", async () => {
		const {eventsConnector} = await import('./google-events');
		const result = await eventsConnector.commands?.decline?.(target, 'alex@example.com:ev1');

		expect(messageOf(result)).toBe('Only an event someone else invited you to is answered');
		expect(google.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
	});
});
