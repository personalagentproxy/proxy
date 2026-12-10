import {z} from 'zod';

/**
 * A browser profile's live view: any tab of the profile, streamed by the api over a WebSocket at
 * `liveViewPath`. The api sends each picture of the page as a binary message, a JPEG at the
 * browser's own size, and what else changes as JSON (`liveViewEventSchema`), among it who drives the
 * tab (`control`): while the person does, the web app sends what they do as JSON
 * (`liveViewInputSchema`), in the browser's pixels; while an agent does, the view is only watched,
 * and what the web app sends is ignored. The view ends with an `ended` event and the socket closes;
 * a socket closed without one, as the api restarting, is opened again.
 */

// The modifier keys held, as the Chrome DevTools Protocol counts them: Alt 1, Control 2, Meta 4, Shift 8.
const modifiersSchema = z.number().int().min(0).max(15);

// A point on the page, in the browser's pixels.
const coordinateSchema = z.number().min(-10_000).max(10_000);

export const liveViewInputSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('mouse'),
		action: z.enum(['down', 'up', 'move']),
		x: coordinateSchema,
		y: coordinateSchema,
		// The button pressed or let go; for a move, the one held, if any.
		button: z.enum(['none', 'left', 'middle', 'right']),
		// The buttons held, as `MouseEvent.buttons` counts them.
		buttons: z.number().int().min(0).max(31),
		// Which click of a double or triple click this is, from 1; 0 for a move.
		clicks: z.number().int().min(0).max(3),
		modifiers: modifiersSchema,
	}),
	z.object({
		type: z.literal('wheel'),
		x: coordinateSchema,
		y: coordinateSchema,
		deltaX: z.number().min(-10_000).max(10_000),
		deltaY: z.number().min(-10_000).max(10_000),
		modifiers: modifiersSchema,
	}),
	z.object({
		type: z.literal('key'),
		action: z.enum(['down', 'up']),
		// As `KeyboardEvent` has them: `a`, `Enter`, `ArrowLeft`; `KeyA`; and its key code.
		key: z.string().min(1).max(32),
		code: z.string().max(32),
		keyCode: z.number().int().min(0).max(255),
		// What pressing it types, where it types something.
		text: z.string().min(1).max(4).optional(),
		modifiers: modifiersSchema,
	}),
	// Text put in as a whole, as pasted or composed with an input method.
	z.object({type: z.literal('text'), text: z.string().min(1).max(10_000)}),
	z.object({type: z.literal('history'), action: z.enum(['back', 'forward', 'reload'])}),
	// An address typed into the view's own address bar.
	z.object({type: z.literal('go'), url: z.string().min(1).max(2048)}),
]);

export type LiveViewInput = z.infer<typeof liveViewInputSchema>;

/** Who drives a tab: the agent that opened it, or the person, their own or one handed to them. */
export const liveViewControllerSchema = z.enum(['agent', 'person']);

export type LiveViewController = z.infer<typeof liveViewControllerSchema>;

export const liveViewEventSchema = z.discriminatedUnion('type', [
	// The browser's size, which the pictures are at and the input is in.
	z.object({
		type: z.literal('viewport'),
		width: z.number().int().positive(),
		height: z.number().int().positive(),
	}),
	// The address of the page shown.
	z.object({type: z.literal('page'), url: z.string()}),
	// Who drives the tab, said as the view opens and again whenever it changes: the person's input
	// reaches the browser only while it is theirs.
	z.object({type: z.literal('control'), by: liveViewControllerSchema}),
	// The tab can't be shown any more, closed or asleep, or can't be shown at all, with why.
	z.object({type: z.literal('ended'), message: z.string()}),
]);

export type LiveViewEvent = z.infer<typeof liveViewEventSchema>;

/** Where the live view of a tab of an organization's browser profile is, under the api's origin. */
export function liveViewPath(org: string, connectionId: string, tabId: string): string {
	return `/api/orgs/${encodeURIComponent(org)}/connections/${encodeURIComponent(connectionId)}/browser/tabs/${encodeURIComponent(tabId)}/live`;
}

/**
 * The web app's query naming the tab whose live view is open over a browser profile's page, on
 * its Browser tab (`?tab=browser&live=<tab id>`).
 */
export const LIVE_TAB_PARAM = 'live';

/**
 * The page in the web app with one tab's live view open, over its browser profile's page: the link
 * an agent sends the person to watch a tab, or to take it over for a step only they can do.
 */
export function liveTabPagePath(org: string, connectionId: string, tabId: string): string {
	return `/${encodeURIComponent(org)}/connections/${encodeURIComponent(connectionId)}?tab=browser&${LIVE_TAB_PARAM}=${encodeURIComponent(tabId)}`;
}
