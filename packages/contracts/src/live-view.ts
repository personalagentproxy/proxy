import {z} from 'zod';

/**
 * A browser profile's live view: a tab of its browser a person drives, shown in the web app as
 * the api streams it, over a WebSocket at
 * `/api/orgs/:org/connections/:connectionId/browser/tabs/:tabId/live`, open to anyone the
 * connection is shared with, its owner among them, while the tab is one they drive: their own, or
 * one an agent handed over, which several may watch and drive at once, the browser being one. A tab
 * the shown one opens, as a sign-in's popup, is shown in its place until it closes. What the person
 * does counts as a use of the tab, keeping it open. The api sends each picture of the
 * page as a binary message, a JPEG at the browser's own size, and what else changes as JSON
 * (`liveViewEventSchema`); the web app sends what the person does as JSON (`liveViewInputSchema`),
 * in the browser's pixels. The view ends with an `ended` event once the tab is no longer the
 * person's, closed or given back, and the socket closes; a socket closed without one, as the api
 * restarting, is opened again.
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

export const liveViewEventSchema = z.discriminatedUnion('type', [
	// The browser's size, which the pictures are at and the input is in.
	z.object({
		type: z.literal('viewport'),
		width: z.number().int().positive(),
		height: z.number().int().positive(),
	}),
	// The address of the page shown.
	z.object({type: z.literal('page'), url: z.string()}),
	// The tab is no longer the person's to see, or can't be shown, with why.
	z.object({type: z.literal('ended'), message: z.string()}),
]);

export type LiveViewEvent = z.infer<typeof liveViewEventSchema>;

/** Where the live view of a tab of an organization's browser profile is, under the api's origin. */
export function liveViewPath(org: string, connectionId: string, tabId: string): string {
	return `/api/orgs/${encodeURIComponent(org)}/connections/${encodeURIComponent(connectionId)}/browser/tabs/${encodeURIComponent(tabId)}/live`;
}
