import {describe, expect, test} from 'bun:test';

import {decodeFrame, type EgressFrame, encodeFrame, FRAME_KINDS} from './egress';

describe('link frames', () => {
	test.each<EgressFrame>([
		{kind: 'open', stream: 1, host: 'example.com', port: 443},
		{kind: 'open', stream: 0xffffffff, host: '93.184.215.14', port: 80},
		{kind: 'opened', stream: 7},
		{kind: 'data', stream: 7, data: new Uint8Array([0, 1, 2, 255])},
		{kind: 'data', stream: 7, data: new Uint8Array()},
		{kind: 'end', stream: 7},
		{kind: 'reset', stream: 7, reason: 'forbidden'},
		{kind: 'reset', stream: 7, reason: 'limit'},
	])('a $kind frame comes back as it went', (frame) => {
		expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
	});

	test('reads a frame from the middle of a larger buffer, as a WebSocket library may hand one', () => {
		const frame = encodeFrame({kind: 'open', stream: 3, host: 'example.com', port: 443});
		const larger = new Uint8Array(frame.length + 10);
		larger.set(frame, 6);
		expect(decodeFrame(larger.subarray(6, 6 + frame.length))).toEqual({
			kind: 'open',
			stream: 3,
			host: 'example.com',
			port: 443,
		});
	});

	test('a reset of a reason it does not know is an error', () => {
		expect(decodeFrame(new Uint8Array([FRAME_KINDS.reset, 0, 0, 0, 1, 99]))).toEqual({
			kind: 'reset',
			stream: 1,
			reason: 'error',
		});
	});

	test.each([
		['too short', new Uint8Array([FRAME_KINDS.data, 0, 0])],
		['of no kind', new Uint8Array([9, 0, 0, 0, 1])],
		['an open with no host', new Uint8Array([FRAME_KINDS.open, 0, 0, 0, 1, 1, 187])],
		['an open to port 0', encodeFrame({kind: 'open', stream: 1, host: 'example.com', port: 0})],
		[
			'an open whose host is not one',
			encodeFrame({kind: 'open', stream: 1, host: 'a b/c', port: 443}),
		],
		[
			'an open whose host is not UTF-8',
			new Uint8Array([FRAME_KINDS.open, 0, 0, 0, 1, 1, 187, 0xff, 0xfe]),
		],
		[
			'an open with a host longer than DNS allows',
			encodeFrame({kind: 'open', stream: 1, host: 'a'.repeat(254), port: 443}),
		],
		['an end with a body', new Uint8Array([FRAME_KINDS.end, 0, 0, 0, 1, 0])],
	])('is no frame when %s', (_what, bytes) => {
		expect(decodeFrame(bytes)).toBeNull();
	});
});
