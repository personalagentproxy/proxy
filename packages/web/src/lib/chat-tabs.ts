import type {ChatTab} from '@proxy/contracts/harness';

/** A chat's tabs by where they sit: those just before each thing said, by its place, and those after all of it. */
export type PlacedTabs = {before: ChatTab[][]; after: ChatTab[]};

/**
 * Where a chat's tabs sit among what was said in it: each just before the first thing said after it
 * was opened, so a tab opened in a turn shows within it, after what set it going and before what
 * the agent answered; one opened after everything said, at the end. Those in one place keep the
 * order they come in, the first opened first.
 */
export function placeTabs(said: Array<{at: string}>, tabs: ChatTab[]): PlacedTabs {
	const before = said.map((): ChatTab[] => []);
	const after: ChatTab[] = [];
	for (const tab of tabs) {
		const opened = Date.parse(tab.at);
		const next = said.findIndex((message) => Date.parse(message.at) > opened);
		(next === -1 ? after : before[next])?.push(tab);
	}
	return {before, after};
}
