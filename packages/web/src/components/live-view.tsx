import {
	liveViewEventSchema,
	liveViewPath,
	type LiveViewController,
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
	type FormEvent,
	type KeyboardEvent,
	type PointerEvent,
} from 'react';
import {Result} from 'ts-results-es';
import {IconButton} from '@/components/icon-button';
import {DEFAULT_VIEWPORT, stageWidth, type Viewport} from '@/lib/live-stage';

type Props = {
	org: string;
	connectionId: string;
	tabId: string;
	// What the view is, to a screen reader.
	title: string;
	// The view ended, as the tab closed or was given back, or couldn't be opened.
	onEnded: () => void;
	// The api said who drives the tab, as the view opened or as it changed.
	onControl?: (by: LiveViewController) => void;
	// The person pressed the view while only watching it, which sends nothing.
	onWatchedPress?: () => void;
};

// Opening the socket, the first time or again after it was lost; open; ended by the api, with why;
// or given up on.
type Status =
	| {kind: 'connecting'}
	| {kind: 'reconnecting'}
	| {kind: 'open'}
	| {kind: 'ended'; message: string}
	| {kind: 'failed'};

// The address bar's height, over the picture, in the frame's.
const ADDRESS_BAR = '2.5rem';
// Sockets that never opened, in a row, before the view gives up; and the longest wait between them.
const MAX_FAILURES = 5;
const MAX_RETRY_MS = 10_000;
// How close in time and place presses are to count as one double or triple click.
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_PX = 4;
// A wheel's line in pixels, where it counts in lines.
const LINE_PX = 40;
// What one paste may be, as the api takes it.
const MAX_PASTE = 10_000;

const BUTTONS = ['left', 'middle', 'right'] as const;
const HISTORY = [
	{action: 'back', label: 'Back', Icon: ArrowLeftIcon},
	{action: 'forward', label: 'Forward', Icon: ArrowRightIcon},
	{action: 'reload', label: 'Reload', Icon: RotateCwIcon},
] as const;

type Modifiers = {altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean};

// The keys held, as the browser's protocol counts them. The browser runs on Linux, where Command's
// shortcuts are Control's, so Command is sent as Control.
function modifiersOf({altKey, ctrlKey, metaKey, shiftKey}: Modifiers): number {
	return (altKey ? 1 : 0) | (ctrlKey || metaKey ? 2 : 0) | (shiftKey ? 8 : 0);
}

// The button held during a move, as the protocol has one.
function heldButton(buttons: number): 'none' | 'left' | 'middle' | 'right' {
	return buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none';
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

// A tab of a browser profile's browser as the api streams it (`@proxy/contracts/live-view`), its
// popups in its place until they close: drawn on a canvas under its address bar, as large as fits
// the stage it is on at the browser's shape, with the person's pointer, wheel and keys sent back at
// the browser's pixels while the api says the tab is theirs to drive. While an agent drives it, or
// before the api has said, it is only watched: nothing is sent, the page under it scrolls as any,
// and a press is told to whoever shows it, to say how to drive it. Keys go to a hidden text area
// focused on click, so typing reaches the browser and not this page. A lost socket is opened again,
// saying so; one that won't open says so.
export function LiveView({
	org,
	connectionId,
	tabId,
	title,
	onEnded,
	onControl,
	onWatchedPress,
}: Props) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const keys = useRef<HTMLTextAreaElement>(null);
	const socket = useRef<WebSocket | null>(null);
	const viewportRef = useRef<Viewport>(DEFAULT_VIEWPORT);
	const editingAddress = useRef(false);
	const ended = useRef(onEnded);
	const controlled = useRef(onControl);
	useEffect(() => {
		ended.current = onEnded;
		controlled.current = onControl;
	}, [onEnded, onControl]);
	const [status, setStatus] = useState<Status>({kind: 'connecting'});
	const [viewport, setViewport] = useState<Viewport>(DEFAULT_VIEWPORT);
	const [address, setAddress] = useState('');
	// Who drives the tab, as the api last said; none until it has, which is watched.
	const [control, setControl] = useState<LiveViewController | null>(null);
	const driving = useRef(false);
	// Opening the view again after it ended or failed, by the person's asking.
	const [attempt, setAttempt] = useState(0);
	// The last press, to count a double or triple click by.
	const lastPress = useRef({at: 0, x: 0, y: 0, clicks: 0});
	// A move waiting for the next frame, so moves go at most once a frame.
	const move = useRef<LiveViewInput | null>(null);
	// Whether an input method is composing text, which comes whole once it ends.
	const composing = useRef(false);

	const send = useCallback((input: LiveViewInput) => {
		if (!driving.current || socket.current?.readyState !== WebSocket.OPEN) {
			return;
		}
		socket.current.send(JSON.stringify(input));
	}, []);

	// The socket, opened again when lost, until the view ends or the page leaves.
	useEffect(() => {
		let stopped = false;
		let failures = 0;
		// Whether a socket of this view ever opened, so that one lost says it is opened again.
		let everOpen = false;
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
			if (event.type === 'control') {
				driving.current = event.by === 'person';
				setControl(event.by);
				controlled.current?.(event.by);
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
			// Watched until the new socket says who drives the tab.
			driving.current = false;
			setControl(null);
			let wasOpen = false;
			opened.onopen = () => {
				wasOpen = true;
				everOpen = true;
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
				const text = message.data;
				const parsed = Result.wrap((): unknown => JSON.parse(text));
				const event = liveViewEventSchema.safeParse(parsed.unwrapOr(null));
				if (event.success) {
					onEvent(event.data);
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
				setStatus({kind: everOpen ? 'reconnecting' : 'connecting'});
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
			if (!driving.current) {
				return;
			}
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

	// A press or release of a pointer's button, with the clicks of the last press.
	const sendPress = (event: PointerEvent<HTMLCanvasElement>, action: 'down' | 'up') => {
		const button = BUTTONS[event.button];
		if (button === undefined) {
			return;
		}
		const {x, y} = pointOn(event.currentTarget, event, viewportRef.current);
		const {clicks} = lastPress.current;
		const modifiers = modifiersOf(event);
		send({type: 'mouse', action, x, y, button, buttons: event.buttons, clicks, modifiers});
	};

	const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
		if (BUTTONS[event.button] === undefined) {
			return;
		}
		if (!driving.current) {
			onWatchedPress?.();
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
		sendPress(event, 'down');
	};

	const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
		if (!driving.current) {
			return;
		}
		const waiting = move.current !== null;
		move.current = {
			type: 'mouse',
			action: 'move',
			...pointOn(event.currentTarget, event, viewportRef.current),
			button: heldButton(event.buttons),
			buttons: event.buttons,
			clicks: 0,
			modifiers: modifiersOf(event),
		};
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

	const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		const command = event.ctrlKey || event.metaKey;
		const paste = command && !event.altKey && event.key.toLowerCase() === 'v';
		// Composed text and pastes come whole, with the composition and paste events.
		if (event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Dead' || paste) {
			return;
		}
		// Kept from this page, Tab included, so the key reaches the browser alone.
		event.preventDefault();
		// What the key types: a character, with Shift at most, or with Control and Alt together, which
		// is AltGr on Windows; Enter's carriage return.
		const altGr = event.ctrlKey && event.altKey && !event.metaKey;
		const typed = event.key.length === 1 && (!command || altGr) ? event.key : undefined;
		const text = typed ?? (event.key === 'Enter' ? '\r' : undefined);
		const down = event.type === 'keydown';
		send({
			type: 'key',
			action: down ? 'down' : 'up',
			key: event.key,
			code: event.code,
			// The key code the browser's protocol still identifies keys by.
			keyCode: event.keyCode,
			text: down ? text : undefined,
			// A character typed is that character: the keys that made it aren't held for the page.
			modifiers: text === undefined ? modifiersOf(event) : event.shiftKey ? 8 : 0,
		});
	};

	// Text the text area got whole, composed or pasted, put into the browser and cleared.
	const putText = (text: string) => {
		if (keys.current !== null) {
			keys.current.value = '';
		}
		if (text !== '') {
			send({type: 'text', text});
		}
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
	const yours = open && control === 'person';
	return (
		<div
			className="flex max-h-full flex-col overflow-hidden rounded-xl border border-border bg-muted focus-within:border-ring"
			style={{width: stageWidth(viewport, ADDRESS_BAR)}}
		>
			<div
				className="flex shrink-0 items-center gap-1 border-b border-border bg-background px-2"
				style={{height: ADDRESS_BAR}}
			>
				{HISTORY.map(({action, label, Icon}) => (
					<IconButton
						key={action}
						label={label}
						disabled={!yours}
						onClick={() => send({type: 'history', action})}
					>
						<Icon className="size-4" />
					</IconButton>
				))}
				<form className="min-w-0 flex-1" onSubmit={go}>
					<Input
						aria-label="Address"
						placeholder="Type an address, such as example.com"
						className="h-8"
						value={address}
						disabled={!yours}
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
			<div className="relative min-h-0">
				<canvas
					ref={canvas}
					role="img"
					aria-label={title}
					className="block w-full touch-none select-none"
					style={{aspectRatio: `${viewport.width} / ${viewport.height}`}}
					onPointerDown={onPointerDown}
					onPointerUp={(event) => sendPress(event, 'up')}
					onPointerMove={onPointerMove}
					onContextMenu={(event) => event.preventDefault()}
				/>
				{yours && (
					<textarea
						ref={keys}
						data-live-keys
						aria-label="Type into the browser"
						className="pointer-events-none absolute top-0 left-0 size-px resize-none opacity-0"
						autoCapitalize="off"
						autoComplete="off"
						autoCorrect="off"
						spellCheck={false}
						onKeyDown={onKey}
						onKeyUp={onKey}
						onInput={(event) => {
							if (!composing.current) {
								putText(event.currentTarget.value);
							}
						}}
						onCompositionStart={() => {
							composing.current = true;
						}}
						onCompositionEnd={(event) => {
							composing.current = false;
							putText(event.data);
						}}
						onPaste={(event) => {
							event.preventDefault();
							putText(event.clipboardData.getData('text/plain').slice(0, MAX_PASTE));
						}}
					/>
				)}
				{!open && (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-muted/80 p-4 text-center text-sm text-muted-foreground">
						<p>{statusText(status)}</p>
						{(status.kind === 'ended' || status.kind === 'failed') && (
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
	);
}

// What the view says over the picture while it isn't open.
function statusText(status: Status): string {
	if (status.kind === 'ended') {
		return status.message;
	}
	if (status.kind === 'failed') {
		return 'The browser’s view could not be opened. Try again in a moment.';
	}
	if (status.kind === 'reconnecting') {
		return 'Reconnecting to the browser…';
	}
	return 'Connecting to the browser…';
}
