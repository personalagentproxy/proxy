import {afterAll, describe, expect, mock, spyOn, test} from 'bun:test';
import {Ok} from 'ts-results-es';
import {z} from 'zod';

mock.module('@proxy/db/connection', () => ({markCredentialRejected: mock(async () => Ok(true)), updateConnectionCredential: mock(), getConnectionCredential: mock(async () => Ok(null))}));
mock.module('../../observability/log', () => ({log: {debug: mock(), info: mock(), warn: mock(), error: mock()}, serializeError: mock(() => ({}))}));
mock.module('../../utils/env', () => ({env: {NODE_ENV: 'production'}}));

const answers: Array<() => Response> = [];

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => (answers.shift() ?? (() => Response.json({})))(), {preconnect: fetch.preconnect}));

afterAll(() => {
	fetchSpy.mockRestore();
});

const repoSchema = z.object({full_name: z.string()});

describe('githubRequest', () => {
	test('GitHub rate limiting, with a 403 or a 429, says so and for how long; failing, its status', async () => {
		answers.push(
			() => Response.json({message: 'API rate limit exceeded for user ID 1.'}, {status: 403, headers: {'retry-after': '90'}}),
			() => Response.json({message: 'You have exceeded a secondary rate limit.'}, {status: 429}),
			() => Response.json({message: 'Resource not accessible by integration'}, {status: 403}),
			() => new Response('', {status: 502}),
		);
		const {githubRequest} = await import('./github-client');
		const messages = [];
		for (let i = 0; i < 4; i += 1) {
			const error = (await githubRequest('token-1', 'https://api.github.com/repos/acme/widgets', repoSchema)).unwrapErr();
			messages.push([error.kind, 'message' in error ? error.message : undefined]);
		}

		expect(messages).toEqual([
			['provider_unreachable', 'GitHub is rate limiting requests. Wait 90 seconds before trying again, and make fewer calls to it at once.'],
			['provider_unreachable', 'GitHub is rate limiting requests. Wait a minute before trying again, and make fewer calls to it at once.'],
			['provider_unreachable', 'GitHub answered with an error (HTTP 403).'],
			['provider_unreachable', 'GitHub answered with an error (HTTP 502). Try again in a moment.'],
		]);
	});
});
