import {AVATAR_COLORS, lookSchema} from '@proxy/utils/harness';
import {z} from 'zod';

/**
 * The Alerts page (`/api/orgs/:org/alerts`): the person's alerts, those the agents they talk with
 * on the Chat page set in their chats' threads, to be woken outside them: at a time, again and
 * again where it repeats, or a watch on a collection of some connections, which fires for each new
 * record there that carries any of its words. Each comes to the thread it was set in. An alert is
 * gone once it fires, unless it repeats or is a watch, or when the agent or the person cancels it.
 */

export const alertSchema = z.object({
	id: z.string(),
	title: z.string(),
	/** What the agent noted for it: what to tell the person at the time, or what the watch is for. */
	brief: z.string(),
	/** The agent it was set with, in whose chat it is told. */
	persona: z.object({
		id: z.string(),
		name: z.string(),
		look: lookSchema,
		color: z.enum(AVATAR_COLORS),
	}),
	/** The thread it comes to, the one it was set in. */
	thread: z.object({id: z.string(), title: z.string()}),
	/** A timed alert's time, its next where it repeats; null for a watch. */
	at: z.string().nullable(),
	/** How a timed alert repeats, in words ("every week on Monday at 9:00 (Europe/Berlin)"); null for one that comes once, and for a watch. */
	every: z.string().nullable(),
	/** A watch: what it watches, in words ("emails"), the connections it watches, each with its integration, and the words it looks for; null and none for a timed alert. */
	collection: z.string().nullable(),
	connections: z.array(z.object({id: z.string(), integrationId: z.string(), name: z.string()})),
	terms: z.array(z.string()),
	/** When a watch last matched a record; null before the first match, and for a timed alert. */
	lastMatchedAt: z.string().nullable(),
	createdAt: z.string(),
});

export type Alert = z.infer<typeof alertSchema>;

/** `GET alerts`: the person's alerts in the organization, newest first. */
export const alertListSchema = z.object({alerts: z.array(alertSchema)});
