import type {Alert} from '@proxy/contracts/alerts';

// Where an alert comes, as the Alerts page and its dialog show it.

/** Where an alert comes, in a few words, under its title: the chat with its agent. */
export function chatOf(alert: Alert): string {
	return `In your chat with ${alert.persona.name}`;
}

/** The address of the chat an alert comes to, its agent's. */
export function chatTo(org: string, alert: Alert): string {
	return `/${org}/chat/${alert.persona.id}`;
}
