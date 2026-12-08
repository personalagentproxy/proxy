import {
	liveViewEventSchema,
	liveViewPath,
	type LiveViewEvent,
	type LiveViewInput,
} from '@proxy/contracts/live-view';
import {Input} from '@proxy/ui/components/input';
import {ArrowLeftIcon, ArrowRightIcon, RotateCwIcon} from 'lucide-react';
import {PillButton} from '@proxy/ui/components/pill-button';
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type ClipboardEvent,
	type FormEvent,
	type KeyboardEvent,
	type PointerEvent,
} from 'react';
import {Result} from 'ts-results-es';
import {IconButton} from '@/components/icon-button';

type Props = {
	org: string;
	connectionId: string;
	// The tab of the profile's browser shown.
	tabId: string;
	// What the view is, to a screen reader.
	title: string;
	// The view ended, as the tab closing or being given back, or couldn't be opened.
	onEnded: () => void;
};

type Status =
	{kind: 'connecting'} | {kind: 'open'} | {kind: 'ended'; message: string} | {kind: 'failed'};

type Viewport = {width: number; height: number};

// The browser's size until it says: the size the browser service opens them at.
const DEFAULT_VIEWPORT: Viewport = {width: 1280, height: 720};

// Sockets that never opened, in a row, before the view gives up; and the longest wait between them.
const MAX_FAILURES = 5;
const MAX_RETRY_MS = 10_000;

// How close in time and place presses are to count as one double or triple click.
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 4;

// What a wheel's line and page are in pixels, where it counts in those.
const LINE_PX = 40;

// What one paste may be, as the api takes it.
const MAX_PASTE = 10_000;

const BUTTONS = ['left', 'middle', 'right'] as const;

type Modifiers = {altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean};

// The keys held, as the browser's protocol counts them. The browser runs on Linux, where Command's
// shortcuts are Control's, so Command is sent as Control.
function modifiersOf({altKey, ctrlKey, metaKey, shiftKey}: Modifiers): number {
	return (altKey ? 1 : 0) | (ctrlKey || metaKey ? 2 : 0) | (shiftKey ? 8 : 0);
}

// The button held during a move, as the protocol has one.
function heldButton(buttons: number): 'none' | 'left' | 'middle' | 'right' {
	if (buttons & 1) {
		return 'left';
	}
	if (buttons & 2) {
		return 'right';
	}
	if (buttons & 4) {
		return 'middle';
	}
	return 'none';
}

// A point on the canvas in the browser's pixels.
function pointOn(
	target: HTMLCanvasElement,
	event: {clientX: number; clientY: number},
	{width, height}: Viewport,
): {x: number; y: number} {
	const box = target.getBoundingClientRect();
	return {
		x: Math.round(((event.clientX - box.left) * width) / Math.max(box.width, 1)),
		y: Math.round(((event.clientY - box.top) * height) / Math.max(box.height, 1)),
	};
}

function readEvent(data: string): LiveViewEvent | null {
	const parsed = Result.wrap((): unknown => JSON.parse(data));
	if (parsed.isErr()) {
		return null;
	}
	const event = liveViewEventSchema.safeParse(parsed.value);
	return event.success ? event.data : null;
}

// Whether a key pressed with Control or Command is a paste, which the paste event then brings.
function isPaste(event: KeyboardEvent): boolean {
	return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v';
}

// Whether a key is part of composing text, with an input method or a dead key, whose text comes
// once composed.
function isComposing(event: KeyboardEvent): boolean {
	return event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Dead';
}

// What pressing a key types, where it types something: a character, with Shift at most, or with
// Control and Alt together, which is AltGr on Windows; Enter's carriage return.
function typedBy(event: KeyboardEvent): string | undefined {
	const altGr = event.ctrlKey && event.altKey && !event.metaKey;
	if (event.key.length === 1 && (!(event.ctrlKey || event.metaKey) || altGr)) {
		return event.key;
	}
	if (event.key === 'Enter') {
		return '\r';
	}
	return undefined;
}

// A tab of a browser profile's browser as the api streams it (`@proxy/contracts/live-view`), and the
// popups it opens, as a sign-in's, in its place until they close: its pictures drawn
// on a canvas at the browser's own size, scaled to the page's width, with what the person does on
// it, pointer, wheel and keys, sent back at the browser's pixels, and pasting and composed text
// put in whole. Keys go to a hidden text area that the view focuses when clicked, so typing reaches
// the browser and not this page. A socket lost on the way is opened again; one that won't open,
// or ends, says why and lets the page load the browser's state again.
export function LiveView({org, connectionId, tabId, title, onEnded}: Props) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const keys = useRef<HTMLTextAreaElement>(null);
	const socket = useRef<WebSocket | null>(null);
	const viewportRef = useRef<Viewport>(DEFAULT_VIEWPORT);
	const editingAddress = useRef(false);
	const ended = useRef(onEnded);
	useEffect(() => {
		ended.current = onEnded;
	}, [onEnded]);
	const [status, setStatus] = useState<Status>({kind: 'connecting'});
	const [viewport, setViewport] = useState<Viewport>(DEFAULT_VIEWPORT);
	const [address, setAddress] = useState('');
	// Opening the view again after it ended or failed, by the person's asking.
	const [attempt, setAttempt] = useState(0);

	const send = useCallback((input: LiveViewInput) => {
		if (socket.current?.readyState !== WebSocket.OPEN) {
			return;
		}
		socket.current.send(JSON.stringify(input));
	}, []);

	// The socket, opened again when lost, until the view ends or the page leaves.
	useEffect(() => {
		let stopped = false;
		let failures = 0;
		let retry: ReturnType<typeof setTimeout> | undefined;
		// The newest picture not drawn yet: one arriving while another is decoded replaces it.
		let pending: Blob | null = null;
		let drawing = false;

		const draw = async () => {
			drawing = true;
			while (pending !== null) {
				const picture = pending;
				pending = null;
				const bitmap = await Result.wrapAsync(() => createImageBitmap(picture));
				const target = canvas.current;
				if (bitmap.isErr() || target === null) {
					continue;
				}
				if (target.width !== bitmap.value.width || target.height !== bitmap.value.height) {
					target.width = bitmap.value.width;
					target.height = bitmap.value.height;
				}
				target.getContext('2d')?.drawImage(bitmap.value, 0, 0);
				bitmap.value.close();
			}
			drawing = false;
		};

		const onEvent = (event: LiveViewEvent) => {
			if (event.type === 'viewport') {
				viewportRef.current = {width: event.width, height: event.height};
				setViewport(viewportRef.current);
				return;
			}
			if (event.type === 'page') {
				if (!editingAddress.current) {
					setAddress(event.url);
				}
				return;
			}
			stopped = true;
			setStatus({kind: 'ended', message: event.message});
			ended.current();
		};

		const connect = () => {
			const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
			const opened = new WebSocket(
				`${scheme}//${window.location.host}${liveViewPath(org, connectionId, tabId)}`,
			);
			opened.binaryType = 'blob';
			socket.current = opened;
			let wasOpen = false;
			opened.onopen = () => {
				wasOpen = true;
				failures = 0;
				setStatus({kind: 'open'});
			};
			opened.onmessage = (message: MessageEvent<Blob | string>) => {
				if (typeof message.data !== 'string') {
					pending = message.data;
					if (!drawing) {
						void draw();
					}
					return;
				}
				const event = readEvent(message.data);
				if (event !== null) {
					onEvent(event);
				}
			};
			opened.onclose = () => {
				if (socket.current === opened) {
					socket.current = null;
				}
				if (stopped) {
					return;
				}
				failures = wasOpen ? 1 : failures + 1;
				if (failures >= MAX_FAILURES) {
					setStatus({kind: 'failed'});
					ended.current();
					return;
				}
				setStatus({kind: 'connecting'});
				retry = setTimeout(connect, Math.min(500 * 2 ** failures, MAX_RETRY_MS));
			};
		};

		connect();
		return () => {
			stopped = true;
			clearTimeout(retry);
			socket.current?.close();
			socket.current = null;
		};
	}, [org, connectionId, tabId, attempt]);

	// The wheel, taken from the page, which would scroll otherwise; its turns sent once a frame.
	useEffect(() => {
		const target = canvas.current;
		if (target === null) {
			return;
		}
		let wheel: {x: number; y: number; deltaX: number; deltaY: number; modifiers: number} | null =
			null;
		let frame = 0;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const unit =
				event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? viewportRef.current.height : 1;
			const {x, y} = pointOn(target, event, viewportRef.current);
			wheel = {
				x,
				y,
				deltaX: (wheel?.deltaX ?? 0) + event.deltaX * unit,
				deltaY: (wheel?.deltaY ?? 0) + event.deltaY * unit,
				modifiers: modifiersOf(event),
			};
			if (frame !== 0) {
				return;
			}
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (wheel !== null) {
					send({type: 'wheel', ...wheel});
				}
				wheel = null;
			});
		};
		target.addEventListener('wheel', onWheel, {passive: false});
		return () => {
			target.removeEventListener('wheel', onWheel);
			cancelAnimationFrame(frame);
		};
	}, [send]);

	// The last press, to count a double or triple click by.
	const lastPress = useRef({at: 0, x: 0, y: 0, clicks: 0});
	// A move waiting for the next frame, so moves go at most once a frame.
	const move = useRef<LiveViewInput | null>(null);

	const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
		const button = BUTTONS[event.button];
		if (button === undefined) {
			return;
		}
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		keys.current?.focus({preventScroll: true});
		const {x, y} = pointOn(event.currentTarget, event, viewportRef.current);
		const last = lastPress.current;
		const again =
			event.timeStamp - last.at < MULTI_CLICK_MS &&
			Math.abs(x - last.x) <= MULTI_CLICK_PX &&
			Math.abs(y - last.y) <= MULTI_CLICK_PX;
		const clicks = again ? Math.min(last.clicks + 1, 3) : 1;
		lastPress.current = {at: event.timeStamp, x, y, clicks};
		const modifiers = modifiersOf(event);
		send({type: 'mouse', action: 'down', x, y, button, buttons: event.buttons, clicks, modifiers});
	};

	const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
		const button = BUTTONS[event.button];
		if (button === undefined) {
			return;
		}
		const {x, y} = pointOn(event.currentTarget, event, viewportRef.current);
		const {clicks} = lastPress.current;
		const modifiers = modifiersOf(event);
		send({type: 'mouse', action: 'up', x, y, button, buttons: event.buttons, clicks, modifiers});
	};

	const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
		const {x, y} = pointOn(event.currentTarget, event, viewportRef.current);
		const input: LiveViewInput = {
			type: 'mouse',
			action: 'move',
			x,
			y,
			button: heldButton(event.buttons),
			buttons: event.buttons,
			clicks: 0,
			modifiers: modifiersOf(event),
		};
		const waiting = move.current !== null;
		move.current = input;
		if (waiting) {
			return;
		}
		requestAnimationFrame(() => {
			if (move.current !== null) {
				send(move.current);
			}
			move.current = null;
		});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event) || isPaste(event)) {
			return;
		}
		// Kept from this page, Tab included, so the key reaches the browser alone.
		event.preventDefault();
		const text = typedBy(event);
		send({
			type: 'key',
			action: 'down',
			key: event.key,
			code: event.code,
			// The key code the browser's protocol still identifies keys by.
			keyCode: event.keyCode,
			text,
			// A character typed is that character: the keys that made it aren't held for the page.
			modifiers: text === undefined ? modifiersOf(event) : event.shiftKey ? 8 : 0,
		});
	};

	const onKeyUp = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event) || isPaste(event)) {
			return;
		}
		event.preventDefault();
		const modifiers = typedBy(event) === undefined ? modifiersOf(event) : event.shiftKey ? 8 : 0;
		send({
			type: 'key',
			action: 'up',
			key: event.key,
			code: event.code,
			keyCode: event.keyCode,
			modifiers,
		});
	};

	// Text the text area got whole, composed or from a dead key, put into the browser and cleared.
	const putText = (text: string) => {
		if (keys.current !== null) {
			keys.current.value = '';
		}
		if (text !== '') {
			send({type: 'text', text});
		}
	};

	// Whether an input method is composing text, which comes whole once it ends.
	const composing = useRef(false);

	const onInput = (event: FormEvent<HTMLTextAreaElement>) => {
		if (composing.current) {
			return;
		}
		putText(event.currentTarget.value);
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		event.preventDefault();
		putText(event.clipboardData.getData('text/plain').slice(0, MAX_PASTE));
	};

	const go = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (address.trim() === '') {
			return;
		}
		send({type: 'go', url: address.trim()});
		editingAddress.current = false;
		keys.current?.focus({preventScroll: true});
	};

	const open = status.kind === 'open';
	return (
		<div className="page-column relative left-1/2 w-[100cqw] -translate-x-1/2">
			<div className="mx-auto w-full max-w-[calc(1280px+2px)] overflow-hidden rounded-xl border border-border bg-muted focus-within:border-ring">
				<div className="flex items-center gap-1 border-b border-border bg-background px-2 py-1">
					<IconButton
						label="Back"
						disabled={!open}
						onClick={() => send({type: 'history', action: 'back'})}
					>
						<ArrowLeftIcon className="size-4" />
					</IconButton>
					<IconButton
						label="Forward"
						disabled={!open}
						onClick={() => send({type: 'history', action: 'forward'})}
					>
						<ArrowRightIcon className="size-4" />
					</IconButton>
					<IconButton
						label="Reload"
						disabled={!open}
						onClick={() => send({type: 'history', action: 'reload'})}
					>
						<RotateCwIcon className="size-4" />
					</IconButton>
					<form className="min-w-0 flex-1" onSubmit={go}>
						<Input
							aria-label="Address"
							placeholder="Type an address, such as example.com"
							className="h-8"
							value={address}
							disabled={!open}
							spellCheck={false}
							onChange={(event) => setAddress(event.target.value)}
							onFocus={(event) => {
								editingAddress.current = true;
								event.target.select();
							}}
							onBlur={() => {
								editingAddress.current = false;
							}}
						/>
					</form>
				</div>
				<div className="relative">
					<canvas
						ref={canvas}
						role="img"
						aria-label={title}
						className="block w-full touch-none select-none"
						style={{aspectRatio: `${viewport.width} / ${viewport.height}`}}
						onPointerDown={onPointerDown}
						onPointerUp={onPointerUp}
						onPointerMove={onPointerMove}
						onContextMenu={(event) => event.preventDefault()}
					/>
					<textarea
						ref={keys}
						aria-label="Type into the browser"
						className="pointer-events-none absolute top-0 left-0 size-px resize-none opacity-0"
						autoCapitalize="off"
						autoComplete="off"
						autoCorrect="off"
						spellCheck={false}
						onKeyDown={onKeyDown}
						onKeyUp={onKeyUp}
						onInput={onInput}
						onCompositionStart={() => {
							composing.current = true;
						}}
						onCompositionEnd={(event) => {
							composing.current = false;
							putText(event.data);
						}}
						onPaste={onPaste}
					/>
					{!open && (
						<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-muted/80 p-4 text-center text-sm text-muted-foreground">
							<p>{statusLine(status)}</p>
							{status.kind !== 'connecting' && (
								<PillButton
									variant="ghost"
									onClick={() => {
										setStatus({kind: 'connecting'});
										setAttempt((count) => count + 1);
									}}
								>
									Try again
								</PillButton>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

function statusLine(status: Status): string {
	if (status.kind === 'ended') {
		return status.message;
	}
	if (status.kind === 'failed') {
		return 'The browser’s view could not be opened. Try again in a moment.';
	}
	return 'Connecting to the browser…';
}
