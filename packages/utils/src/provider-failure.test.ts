import {describe, expect, it} from 'bun:test';

import {ApiErr} from './api-error';

const url = 'https://api.example.com/v1/items';

function messageOf(error: Parameters<typeof ApiErr.providerFailed>[1]): string | undefined {
	const failed = ApiErr.providerFailed('Example', error);
	return 'message' in failed ? failed.message : undefined;
}

describe('ApiErr.providerFailed', () => {
	it('keeps the request’s error as the cause, under the kind clients know', () => {
		const error = {kind: 'network' as const, url, cause: new Error('ECONNRESET')};
		expect(ApiErr.providerFailed('Example', error)).toEqual({
			kind: 'provider_unreachable',
			statusCode: 502,
			cause: error,
			message: 'Example could not be reached; try again.',
		});
	});

	it('says how long to wait, as the provider asked, in seconds, minutes or hours', () => {
		expect(messageOf({kind: 'http', url, status: 429, body: null, retryAfterMs: 1_500})).toBe(
			'Example is rate limiting requests. Wait 2 seconds before trying again, and make fewer calls to it at once.',
		);
		expect(messageOf({kind: 'http', url, status: 503, body: null, retryAfterMs: 150_000})).toBe(
			'Example answered with an error (HTTP 503). Try again in 3 minutes.',
		);
		expect(
			messageOf({kind: 'http', url, status: 429, body: null, retryAfterMs: 3 * 3_600_000}),
		).toBe(
			'Example is rate limiting requests. Wait 3 hours before trying again, and make fewer calls to it at once.',
		);
	});

	it('says a timeout is the provider too slow, and another status is the provider’s answer', () => {
		expect(messageOf({kind: 'timeout', url, timeoutMs: 30_000})).toBe(
			'Example didn’t answer within 30 seconds. Try again in a moment.',
		);
		expect(messageOf({kind: 'http', url, status: 400, body: null})).toBe(
			'Example answered with an error (HTTP 400).',
		);
	});
});
