import type {ChatAnswer} from '@proxy/contracts/harness';
import {createContext, useContext} from 'react';

/** The chat the Chat page shows, by its persona, and its unread answer once the page shows it. */
export type Viewing = {personaId: string; answerId: string | null};

/**
 * What the agents said that the person hasn't seen, across the organization's chats, as
 * the provider around the human side keeps it (components/unread-provider.tsx).
 */
export type Unread = {
	// How many chats ended their turn with an answer the person hasn't seen.
	count: number;
	// The personas whose chat's last answer is unread, at work or not.
	unreadIds: ReadonlySet<string>;
	// Each chat's last answer, whether it is unread and whether its turn ended, as the provider
	// last asked; null before it first has.
	answers: readonly ChatAnswer[] | null;
	// Which chat the Chat page shows, and its answer; null elsewhere. The chat is read up to the
	// answer it shows while the person looks at it.
	setViewing: (viewing: Viewing | null) => void;
	// Asks the api again now, as after the person said something in a chat, which reads it.
	refresh: () => void;
};

const NOTHING: Unread = {
	count: 0,
	unreadIds: new Set(),
	answers: null,
	setViewing: () => undefined,
	refresh: () => undefined,
};

export const UnreadContext = createContext<Unread>(NOTHING);

/** What is unread across the chats; nothing outside the provider. */
export function useUnread(): Unread {
	return useContext(UnreadContext);
}
