import net from 'node:net';

import {Result} from 'ts-results-es';
import {type RawData, WebSocket} from 'ws';
import {
	decodeFrame,
	EGRESS_CLOSE,
	EGRESS_HEADERS,
	EGRESS_MAX_STREAMS,
	type EgressAttach,
	type EgressFrame,
	type EgressGreeting,
	egressGreetingSchema,
	encodeFrame,
	type ResetReason,
} from '@proxy/contracts/egress';

import type {CheckTarget} from './policy';

// One link to the relay (`@proxy/contracts/egress`): a WebSocket the computer holds open, over
// which the relay asks for streams, each to a host and port of the web's, and the bytes of each
// go both ways. Each stream is checked by the policy (policy.ts) before it's dialled, and dialled
// at the address checked. Nothing of where a stream went is kept or logged: only how many there
// were, and why those refused were.

// The bytes the link may have queued to send before the computer's sockets stop reading from the
// web, and start again once it has sent them.
const HIGH_WATER = 1 << 20;
// The bytes a stream may be sent before its connection is up, as an http:// request is sent at
// once; more than a request's worth, and it's reset.
const EARLY_LIMIT = 1 << 20;
// How long a connection to a site may take before its stream is reset.
const CONNECT_TIMEOUT_MS = 15_000;
// How long attaching, the WebSocket's handshake and the relay's greeting, may take.
const ATTACH_TIMEOUT_MS = 15_000;
// How often the sockets paused for a full link look again at whether it has room.
const RESUME_POLL_MS = 10;
// The largest message the relay sends: a frame of a socket's read, well under this.
const MAX_PAYLOAD = 4 << 20;

/** How a socket to a checked address is made: a TCP connection, unless a test stands in for it. */
export type Dial = (address: string, port: number) => net.Socket;

const tcp: Dial = (address, port) => net.connect({host: address, port, noDelay: true});

export type LinkOptions = {
	/** The link's address on the relay, from the api. */
	url: string;
	/** The token the api minted for attaching. */
	token: string;
	/** The computer's name, as the person sees it. */
	deviceName: string;
	attach: EgressAttach;
	/** Where a stream may go. */
	check: CheckTarget;
	dial?: Dial;
	connectTimeoutMs?: number;
};

/**
 * How a link ended, where it wasn't closed from this side: `replaced`, the same computer attached
 * on another link; `unauthorized`, the token was refused or ran out; `lost`, anything else.
 */
export type LinkEnd = 'replaced' | 'unauthorized' | 'lost';

export type LinkEvents = {
	/** The relay greeted the link: it's attached. */
	attached: (greeting: EgressGreeting) => void;
	/** The link is over, said once, unless `close` ended it. */
	ended: (how: LinkEnd) => void;
	/** How many streams are open, as that changes. */
	streams?: (open: number) => void;
};

/** What a link did, in counts only. */
export type LinkCounts = {
	opened: number;
	refused: Partial<Record<ResetReason, number>>;
	bytesUp: number;
	bytesDown: number;
};

export type Link = {
	/** Ends the link from this side, with its streams; `ended` isn't said. */
	close: () => void;
	counts: () => LinkCounts;
};

type Stream = {
	// Null while the address is checked and dialled.
	socket: net.Socket | null;
	// What the relay sent before the socket was made.
	early: Uint8Array[];
	earlyBytes: number;
	// Whether the relay ended its side before the socket was made.
	ended: boolean;
};

// A message's bytes, however the WebSocket library hands them over.
function bytesOf(data: RawData): Uint8Array {
	if (Array.isArray(data)) {
		return Buffer.concat(data);
	}
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}
	return data;
}

// Why a socket failed, as a reset says it.
function reasonOf(error: NodeJS.ErrnoException): ResetReason {
	if (error.code === 'ECONNREFUSED') {
		return 'refused';
	}
	if (error.code === 'ETIMEDOUT') {
		return 'timeout';
	}
	return 'error';
}

/** Attaches to the relay, and carries the streams it asks for until the link ends. */
export function openLink(options: LinkOptions, events: LinkEvents): Link {
	const dial = options.dial ?? tcp;
	const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
	const counts: LinkCounts = {opened: 0, refused: {}, bytesUp: 0, bytesDown: 0};
	const streams = new Map<number, Stream>();
	// Streams whose socket can't take more just now: the link stops reading until they drain.
	const congested = new Set<number>();
	// Sockets stopped reading until the link has sent what it holds.
	const paused = new Set<net.Socket>();
	let resumePoll: ReturnType<typeof setInterval> | null = null;
	let quietTimer: ReturnType<typeof setTimeout> | null = null;
	let over = false;

	const ws = new WebSocket(options.url, {
		headers: {
			authorization: `Bearer ${options.token}`,
			// Percent-encoded, as the contract has it: a header carries Latin-1 alone.
			[EGRESS_HEADERS.deviceName]: encodeURIComponent(options.deviceName),
			[EGRESS_HEADERS.attach]: options.attach,
		},
		handshakeTimeout: ATTACH_TIMEOUT_MS,
		maxPayload: MAX_PAYLOAD,
		// What goes over the link is mostly TLS already, which doesn't compress.
		perMessageDeflate: false,
	});

	const attachTimer = setTimeout(() => ws.terminate(), ATTACH_TIMEOUT_MS);

	const send = (frame: EgressFrame): void => {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(encodeFrame(frame));
		}
	};

	const refuse = (stream: number, reason: ResetReason): void => {
		counts.refused[reason] = (counts.refused[reason] ?? 0) + 1;
		send({kind: 'reset', stream, reason});
	};

	const changed = (): void => {
		events.streams?.(streams.size);
	};

	// Lets a stream go, with its socket; the relay is told where it doesn't know yet.
	const drop = (id: number, reason: ResetReason | null): void => {
		const stream = streams.get(id);
		if (stream === undefined) {
			return;
		}
		streams.delete(id);
		if (congested.delete(id) && congested.size === 0) {
			ws.resume();
		}
		if (stream.socket !== null) {
			paused.delete(stream.socket);
			stream.socket.destroy();
		}
		if (reason !== null) {
			send({kind: 'reset', stream: id, reason});
		}
		changed();
	};

	// Sockets wait while the link holds more than it should, and read again once it has sent it.
	const holdBack = (socket: net.Socket): void => {
		if (ws.bufferedAmount <= HIGH_WATER) {
			return;
		}
		socket.pause();
		paused.add(socket);
		resumePoll ??= setInterval(() => {
			if (ws.bufferedAmount > HIGH_WATER && ws.readyState === WebSocket.OPEN) {
				return;
			}
			for (const waiting of paused) {
				waiting.resume();
			}
			paused.clear();
			if (resumePoll !== null) {
				clearInterval(resumePoll);
			}
			resumePoll = null;
		}, RESUME_POLL_MS);
	};

	const connect = (id: number, stream: Stream, address: string, port: number): void => {
		const socket = dial(address, port);
		stream.socket = socket;
		let failure: ResetReason = 'error';
		let connected = false;
		socket.setTimeout(connectTimeoutMs, () => {
			failure = 'timeout';
			socket.destroy();
		});
		socket.once('connect', () => {
			socket.setTimeout(0);
			connected = true;
			counts.opened += 1;
			send({kind: 'opened', stream: id});
		});
		for (const chunk of stream.early) {
			socket.write(chunk);
		}
		stream.early = [];
		if (stream.ended) {
			socket.end();
		}
		socket.on('data', (data: Buffer) => {
			counts.bytesDown += data.length;
			send({kind: 'data', stream: id, data});
			holdBack(socket);
		});
		socket.on('end', () => send({kind: 'end', stream: id}));
		socket.on('drain', () => {
			if (congested.delete(id) && congested.size === 0) {
				ws.resume();
			}
		});
		socket.on('error', (error: NodeJS.ErrnoException) => {
			failure = reasonOf(error);
		});
		socket.on('close', () => {
			if (streams.get(id)?.socket !== socket) {
				return;
			}
			// A connection that never came up is a refusal; one that did and closed is a stream over.
			if (!connected) {
				counts.refused[failure] = (counts.refused[failure] ?? 0) + 1;
			}
			drop(id, failure);
		});
	};

	const open = async (id: number, host: string, port: number): Promise<void> => {
		if (streams.has(id)) {
			return;
		}
		if (streams.size >= EGRESS_MAX_STREAMS) {
			refuse(id, 'limit');
			return;
		}
		const stream: Stream = {socket: null, early: [], earlyBytes: 0, ended: false};
		streams.set(id, stream);
		changed();
		const target = await options.check(host, port);
		// The relay may have let the stream go meanwhile, or the link ended.
		if (streams.get(id) !== stream || over) {
			return;
		}
		if (target.isErr()) {
			streams.delete(id);
			changed();
			refuse(id, target.error);
			return;
		}
		connect(id, stream, target.value, port);
	};

	const onFrame = (frame: EgressFrame): void => {
		if (frame.kind === 'open') {
			void open(frame.stream, frame.host, frame.port);
			return;
		}
		const stream = streams.get(frame.stream);
		if (stream === undefined) {
			return;
		}
		if (frame.kind === 'reset') {
			drop(frame.stream, null);
			return;
		}
		if (frame.kind === 'end') {
			stream.ended = true;
			stream.socket?.end();
			return;
		}
		if (frame.kind !== 'data') {
			return;
		}
		counts.bytesUp += frame.data.length;
		if (stream.socket === null) {
			stream.early.push(frame.data);
			stream.earlyBytes += frame.data.length;
			if (stream.earlyBytes > EARLY_LIMIT) {
				drop(frame.stream, 'error');
			}
			return;
		}
		if (!stream.socket.write(frame.data)) {
			congested.add(frame.stream);
			ws.pause();
		}
	};

	// A link the relay stops pinging is gone, even where the computer's network hasn't said so.
	const quietFor = (ms: number): void => {
		if (quietTimer !== null) {
			clearTimeout(quietTimer);
		}
		quietTimer = setTimeout(() => ws.terminate(), ms);
	};

	const finish = (how: LinkEnd | null): void => {
		if (over) {
			return;
		}
		over = true;
		clearTimeout(attachTimer);
		if (quietTimer !== null) {
			clearTimeout(quietTimer);
		}
		if (resumePoll !== null) {
			clearInterval(resumePoll);
		}
		for (const id of [...streams.keys()]) {
			drop(id, null);
		}
		if (how !== null) {
			events.ended(how);
		}
	};

	ws.on('message', (data: RawData, binary: boolean) => {
		if (!binary) {
			const text = Result.wrap(() => JSON.parse(data.toString()));
			const greeting = egressGreetingSchema.safeParse(text.isOk() ? text.value : null);
			if (!greeting.success) {
				return;
			}
			clearTimeout(attachTimer);
			quietFor(greeting.data.pingSeconds * 3_000);
			ws.on('ping', () => quietFor(greeting.data.pingSeconds * 3_000));
			events.attached(greeting.data);
			return;
		}
		const frame = decodeFrame(bytesOf(data));
		if (frame !== null) {
			onFrame(frame);
		}
	});
	// A refused upgrade: the token, where the relay says so, else anything.
	ws.on('unexpected-response', (_request, response) => {
		finish(response.statusCode === 401 || response.statusCode === 403 ? 'unauthorized' : 'lost');
		ws.terminate();
	});
	// Said before every close it comes with; the close says how it ended.
	ws.on('error', () => undefined);
	ws.on('close', (code: number) => {
		if (code === EGRESS_CLOSE.replaced) {
			finish('replaced');
			return;
		}
		finish(code === EGRESS_CLOSE.unauthorized ? 'unauthorized' : 'lost');
	});

	return {
		close: () => {
			finish(null);
			if (ws.readyState === WebSocket.OPEN) {
				ws.close(1000);
				return;
			}
			ws.terminate();
		},
		counts: () => counts,
	};
}
