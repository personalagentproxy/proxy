import {describe, expect, it} from 'bun:test';

import {ApiErr} from './api-error';
import {fetchFailureSchema, providerFailureMessage, waitInWords} from './provider-failure';

const URL = 'https://mcp.example.com/mcp';

describe('providerFailureMessage', () => {
	it('says a 429 is rate limiting, for as long as it asked where it said', () => {
		expect(
			providerFailureMessage('scrape.example.com', {
				kind: 'http',
				status: 429,
				retryAfterMs: 20_000,
			}),
		).toBe(
			'scrape.example.com is rate limiting requests. Wait 20 seconds before trying again, and make fewer calls to it at once.',
		);
		expect(providerFailureMessage('scrape.example.com', {kind: 'http', status: 429})).toBe(
			'scrape.example.com is rate limiting requests. Wait a minute before trying again, and make fewer calls to it at once.',
		);
	});

	it('says a 5xx is the provider failing, with its status', () => {
		expect(providerFailureMessage('Linear', {kind: 'http', status: 503})).toBe(
			'Linear answered with an error (HTTP 503). Try again in a moment.',
		);
		expect(
			providerFailureMessage('Linear', {kind: 'http', status: 503, retryAfterMs: 300_000}),
		).toBe('Linear answered with an error (HTTP 503). Try again in 5 minutes.');
		expect(providerFailureMessage('Linear', {kind: 'http', status: 400})).toBe(
			'Linear answered with an error (HTTP 400).',
		);
	});

	it('says a timeout is the provider too slow, out of reach as out of reach, and an unreadable answer as such', () => {
		expect(providerFailureMessage('Notion', {kind: 'timeout', timeoutMs: 30_000})).toBe(
			'Notion didn’t answer within 30 seconds. Try again in a moment.',
		);
		expect(providerFailureMessage('Notion', {kind: 'network'})).toBe(
			'Notion could not be reached; try again.',
		);
		expect(providerFailureMessage('Notion', {kind: 'parse'})).toBe(
			'Notion answered with something that couldn’t be read.',
		);
	});
});

describe('waitInWords', () => {
	it('rounds up to seconds, minutes or hours', () => {
		expect(waitInWords(0)).toBe('1 second');
		expect(waitInWords(1_500)).toBe('2 seconds');
		expect(waitInWords(119_000)).toBe('119 seconds');
		expect(waitInWords(150_000)).toBe('3 minutes');
		expect(waitInWords(3 * 3_600_000)).toBe('3 hours');
	});
});

describe('ApiErr.providerFailed', () => {
	it('keeps the failed request as the cause, the kind as it was, and says how it failed', () => {
		const error = {kind: 'http' as const, url: URL, status: 429, body: null, retryAfterMs: 2_000};
		expect(ApiErr.providerFailed('Example', error)).toEqual({
			kind: 'provider_unreachable',
			statusCode: 502,
			cause: error,
			message:
				'Example is rate limiting requests. Wait 2 seconds before trying again, and make fewer calls to it at once.',
		});
	});
});

describe('fetchFailureSchema', () => {
	it('reads a failed request back from an error’s cause, and nothing else', () => {
		expect(
			fetchFailureSchema.safeParse({kind: 'timeout', url: URL, timeoutMs: 30_000}).data,
		).toEqual({kind: 'timeout', timeoutMs: 30_000});
		expect(fetchFailureSchema.safeParse(new Error('boom')).success).toBe(false);
	});
});
