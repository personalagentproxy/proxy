import {randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {Result} from 'ts-results-es';
import {z} from 'zod';

// What the app keeps of browsing from this computer, in the app's own folder (`userData`):
// the computer's id, which the relay knows it by among the person's, and whether the person lets
// browsers go out through it, off until they turn it on. It's this computer's, not the account's:
// signing in as someone else on it leaves both as they were.

const FILE = 'egress.json';

const settingsSchema = z.object({
	deviceId: z.uuid(),
	enabled: z.boolean(),
});

export type EgressSettings = z.infer<typeof settingsSchema>;

/** The settings kept in `dir`, made where there are none, or none the app can read. */
export function loadSettings(dir: string): EgressSettings {
	const file = path.join(dir, FILE);
	const text = Result.wrap(() => JSON.parse(readFileSync(file, 'utf8')));
	const kept = settingsSchema.safeParse(text.isOk() ? text.value : null);
	if (kept.success) {
		return kept.data;
	}
	const made: EgressSettings = {deviceId: randomUUID(), enabled: false};
	saveSettings(dir, made);
	return made;
}

/** Keeps the settings in `dir`, for the person alone to read. */
export function saveSettings(dir: string, settings: EgressSettings): void {
	writeFileSync(path.join(dir, FILE), JSON.stringify(settings), {mode: 0o600});
}

// A name in a header: printable ASCII, as HTTP takes, and no longer than the relay keeps.
const MAX_NAME = 64;

/**
 * The computer's name, as the person sees it among theirs: its host name, without macOS's
 * `.local`, its hyphens spaces again ("Danas-MacBook-Pro.local" is "Danas MacBook Pro").
 */
export function deviceName(hostname: string = os.hostname()): string {
	const name = hostname
		.replace(/\.local\.?$/i, '')
		.replace(/[^\x20-\x7e]/g, '')
		.replace(/-/g, ' ')
		.trim()
		.slice(0, MAX_NAME);
	return name === '' ? 'This computer' : name;
}
