import type {Alert} from '@proxy/contracts/alerts';

// Where an alert comes, as the Alerts page and its dialog show it.

/** Where an alert comes, in a few words, under its title: its thread, by its title. */
export function threadOf(alert: Alert): string {
	return `In “${alert.thread.title || 'Thread'}”`;
}

/** The address of the thread an alert comes to, in its agent's chat. */
export function threadTo(org: string, alert: Alert): string {
	return `/${org}/chat/${alert.persona.id}/threads/${alert.thread.id}`;
}
