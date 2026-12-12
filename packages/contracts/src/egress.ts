import {z} from 'zod';

/**
 * Browsing from the person's computer: a browser profile's cloud browser reaches the web through
 * the computer the person's desktop app runs on, so sites see their own address, not a data
 * centre's. Three parties speak it:
 * - The relay, run beside the browser service with a public address: an HTTP proxy the cloud
 *   browser is given, and a link server the desktop app holds a WebSocket open to. It never
 *   reaches the web itself: a stream it can't carry over a link is refused.
 * - The desktop app (`@proxy/desktop`'s `egress/`), which keeps the link open while the person
 *   lets it, opens each stream the relay asks for to the address it names, and checks first that
 *   the address is on the public internet, on the web's ports.
 * - The browser service, which mints the tokens the desktop attaches with and the credentials the
 *   cloud browser's proxy takes, and asks the relay which of a person's computers are attached.
 *
 * The link, `GET <relay>/link` upgraded to a WebSocket, with `Authorization: Bearer <token>` from
 * the browser service (`egressLinkSchema`), says in its headers which computer it is
 * (`EGRESS_HEADERS`). The relay greets an attached link with a text message
 * (`egressGreetingSchema`); every other message is binary, one frame each (`encodeFrame`). A
 * computer attaching again replaces its own older link; the relay closes a link with one of
 * `EGRESS_CLOSE` where the desktop should do something other than attach again after a pause.
 */

/** The path of the link on the relay. */
export const EGRESS_LINK_PATH = '/link';

/** The headers the desktop attaches with, beside the token. */
export const EGRESS_HEADERS = {
	/**
	 * The computer's name, as the person sees it in the web app: its own, at most 64 characters,
	 * percent-encoded (`encodeURIComponent`), since a header carries no more than Latin-1.
	 */
	deviceName: 'x-egress-device-name',
	/**
	 * `claim` where the person has just turned to this computer, by starting the app, waking the
	 * computer or saying so: browsers started from then on go out through it, as the computer most
	 * recently claimed. `resume` where the app is only attaching again after the link dropped: the
	 * computer keeps the place it had, so a flaky network doesn't take browsing from another one.
	 */
	attach: 'x-egress-attach',
} as const;

export const egressAttachSchema = z.enum(['claim', 'resume']);

export type EgressAttach = z.infer<typeof egressAttachSchema>;

/**
 * Close codes a link ends with where the desktop shouldn't simply attach again after a pause;
 * any other close, or a link that just drops, it attaches again after.
 */
export const EGRESS_CLOSE = {
	/** The same computer attached again, on another link: this one is spent; nothing to do. */
	replaced: 4001,
	/** The token was refused, or ran out: a new one first, then attach again. */
	unauthorized: 4002,
} as const;

/** The relay's first message on a link, once it's attached. */
export const egressGreetingSchema = z.object({
	type: z.literal('attached'),
	deviceId: z.string(),
	/** How often the relay pings: a link quiet for three times as long is gone. */
	pingSeconds: z.number().int().positive(),
});

export type EgressGreeting = z.infer<typeof egressGreetingSchema>;

/**
 * The frames on a link, one per binary WebSocket message: `[kind u8][stream u32 BE][body]`.
 * - `open`, relay to desktop: a new stream to `host` on `port`; body `[port u16 BE][host utf8]`.
 * - `opened`, desktop to relay: the stream's connection is up; no body.
 * - `data`, either way: the stream's bytes.
 * - `end`, either way: no more bytes from this side; the other may still send.
 * - `reset`, either way: the stream is over, at once; body `[reason u8]`, why.
 */
export const FRAME_KINDS = {open: 1, data: 2, end: 3, reset: 4, opened: 5} as const;

/**
 * Why a stream was reset: `forbidden`, the address isn't on the public internet, or is the
 * computer's own; `port`, not a port of the web's; `unresolvable`, the name has no address;
 * `refused` and `timeout`, the connection; `limit`, too many streams at once; `error`, anything
 * else, a stream simply ended among them.
 */
export const RESET_REASONS = {
	error: 0,
	forbidden: 1,
	unresolvable: 2,
	refused: 3,
	timeout: 4,
	port: 5,
	limit: 6,
} as const;

export type ResetReason = keyof typeof RESET_REASONS;

/** The ports a stream may go to: the web's, https and http (which a browser's timezone check takes). */
export const EGRESS_PORTS: ReadonlySet<number> = new Set([443, 80]);

/** The most streams a link carries at once; one more is reset with `limit`. */
export const EGRESS_MAX_STREAMS = 512;

/** The longest a host in an `open` frame may be, as DNS has it. */
const MAX_HOST = 253;

export type EgressFrame =
	| {kind: 'open'; stream: number; host: string; port: number}
	| {kind: 'opened'; stream: number}
	| {kind: 'data'; stream: number; data: Uint8Array}
	| {kind: 'end'; stream: number}
	| {kind: 'reset'; stream: number; reason: ResetReason};

const KIND_NAMES = new Map<number, string>(
	Object.entries(FRAME_KINDS).map(([name, code]) => [code, name]),
);
const REASON_NAMES = new Map<number, ResetReason>(
	Object.entries(RESET_REASONS).map(([name, code]) => [code, name as ResetReason]),
);
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

// A frame's head: its kind and stream, with room for `body` bytes after.
function head(kind: number, stream: number, body: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(5 + body);
	out[0] = kind;
	new DataView(out.buffer).setUint32(1, stream);
	return out;
}

/** A frame as the bytes of one binary message. */
export function encodeFrame(frame: EgressFrame): Uint8Array<ArrayBuffer> {
	if (frame.kind === 'open') {
		const host = utf8.encode(frame.host);
		const out = head(FRAME_KINDS.open, frame.stream, 2 + host.length);
		new DataView(out.buffer).setUint16(5, frame.port);
		out.set(host, 7);
		return out;
	}
	if (frame.kind === 'data') {
		const out = head(FRAME_KINDS.data, frame.stream, frame.data.length);
		out.set(frame.data, 5);
		return out;
	}
	if (frame.kind === 'reset') {
		const out = head(FRAME_KINDS.reset, frame.stream, 1);
		out[5] = RESET_REASONS[frame.reason];
		return out;
	}
	return head(FRAME_KINDS[frame.kind], frame.stream, 0);
}

/**
 * The frame a binary message holds, or null for one that isn't a frame: too short, of no kind,
 * or an `open` whose host isn't one. `data`'s bytes are a view of the message's, not a copy.
 */
export function decodeFrame(bytes: Uint8Array): EgressFrame | null {
	if (bytes.length < 5) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const kind = KIND_NAMES.get(bytes[0] ?? 0);
	const stream = view.getUint32(1);
	if (kind === 'open') {
		return decodeOpen(bytes, view, stream);
	}
	if (kind === 'data') {
		return {kind, stream, data: bytes.subarray(5)};
	}
	if (kind === 'reset') {
		return {kind, stream, reason: REASON_NAMES.get(bytes[5] ?? 0) ?? 'error'};
	}
	if (kind === 'end' || kind === 'opened') {
		return bytes.length === 5 ? {kind, stream} : null;
	}
	return null;
}

function decodeOpen(bytes: Uint8Array, view: DataView, stream: number): EgressFrame | null {
	if (bytes.length < 8 || bytes.length > 7 + MAX_HOST) {
		return null;
	}
	const port = view.getUint16(5);
	// Bytes that aren't UTF-8 decode to U+FFFD, which no host has.
	const host = fromUtf8.decode(bytes.subarray(7));
	if (port === 0 || !/^[\w.:-]+$/.test(host)) {
		return null;
	}
	return {kind: 'open', stream, host, port};
}

/**
 * The browser service's routes for it, beside the browser protocol's (`./browser`), with the
 * same token and errors:
 * - `POST /egress/link` with `egressLinkBodySchema`: a token for a computer to attach with, and
 *   where to, `egressLinkSchema`.
 * - `GET /egress/users/:userId/devices`: the person's computers attached now, `egressDevicesSchema`.
 * A service without a relay answers both with `offered: false`.
 */

export const egressLinkBodySchema = z.object({
	/** The person the computer is signed in as, in the api. */
	userId: z.string().min(1),
	/** The computer's id, which its app keeps. */
	deviceId: z.uuid(),
});

export type EgressLinkBody = z.infer<typeof egressLinkBodySchema>;

export const egressLinkSchema = z.discriminatedUnion('offered', [
	z.object({
		offered: z.literal(true),
		/** The link's address on the relay, `wss:`. */
		url: z.url(),
		/** For `Authorization: Bearer`, good for attaching for a few minutes. */
		token: z.string().min(1),
	}),
	z.object({offered: z.literal(false)}),
]);

export type EgressLink = z.infer<typeof egressLinkSchema>;

export const egressDeviceSchema = z.object({
	id: z.string(),
	name: z.string(),
	/** When the person last turned to it, ISO 8601: the most recent is the one browsers go out through. */
	claimedAt: z.iso.datetime(),
});

export type EgressDevice = z.infer<typeof egressDeviceSchema>;

export const egressDevicesSchema = z.discriminatedUnion('offered', [
	z.object({
		offered: z.literal(true),
		/** Most recently claimed first: the one a browser started now goes out through. */
		devices: z.array(egressDeviceSchema),
	}),
	z.object({offered: z.literal(false)}),
]);

export type EgressDevices = z.infer<typeof egressDevicesSchema>;

/**
 * The kind of error the browser service answers creating a browser with, where it was asked to
 * go out through the person's computer and none is attached, or the one chosen couldn't carry it,
 * with `EGRESS_OFFLINE_MESSAGE`, which the api passes on to agents and the person as it is.
 */
export const EGRESS_OFFLINE = 'egress_offline';

export const EGRESS_OFFLINE_MESSAGE =
	'This browser profile browses from its owner’s computer, and none of theirs is online: the Personal Agent Proxy desktop app has to be open on it, with browsing from the computer on. Ask them to open it, or to turn browsing from their computer off on the profile’s page, so the profile browses from the cloud again.';

/**
 * The api's route the desktop app asks for its link token at, signed in as the person, with
 * `desktopEgressLinkBodySchema`; it answers with `egressLinkSchema`, `offered: false` where this
 * server's browsers can't go out through a computer.
 */
export const DESKTOP_EGRESS_LINK_PATH = '/api/desktop/egress/link';

export const desktopEgressLinkBodySchema = egressLinkBodySchema.pick({deviceId: true});

export type DesktopEgressLinkBody = z.infer<typeof desktopEgressLinkBodySchema>;

/**
 * What the desktop app says of browsing from the computer it runs on, to the web app it shows
 * (`window.personalAgentProxyDesktop.egress`):
 * - `off`: the person hasn't let it, on this computer.
 * - `signed_out`: let, but the app isn't signed in, so it can't attach as anyone.
 * - `unavailable`: this server's browsers can't go out through a computer.
 * - `connecting`: attaching, or attaching again after the link dropped or the computer woke.
 * - `online`: attached; browsers go out through it while it's the one most recently claimed.
 */
export const desktopEgressStateSchema = z.enum([
	'off',
	'signed_out',
	'unavailable',
	'connecting',
	'online',
]);

export const desktopEgressStatusSchema = z.object({
	/** Whether the person lets browsers go out through this computer. */
	enabled: z.boolean(),
	state: desktopEgressStateSchema,
	/** This computer, as the web app shows it among the person's. */
	device: z.object({id: z.uuid(), name: z.string()}),
});

export type DesktopEgressStatus = z.infer<typeof desktopEgressStatusSchema>;
