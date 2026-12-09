import {app, type BrowserWindow, ipcMain, powerMonitor, powerSaveBlocker, session} from 'electron';
import {Err, Ok, Result} from 'ts-results-es';
import {
	DESKTOP_EGRESS_LINK_PATH,
	type DesktopEgressLinkBody,
	type DesktopEgressStatus,
	egressLinkSchema,
	type EgressLink,
} from '@proxy/contracts/egress';
import {sessionCookieNames} from '@proxy/utils';

import {EGRESS_CLAIM_CHANNEL, EGRESS_SET_ENABLED_CHANNEL, EGRESS_STATUS_CHANNEL} from '../channels';
import {APP_URL} from '../env';
import {fromApp} from '../ipc';
import {createController, type FetchLink} from './controller';
import {deviceName, loadSettings, saveSettings} from './device';
import {openLink} from './link';
import {createPolicy} from './policy';
import {createEgressTray} from './tray';

// Browsing from this computer (`@proxy/contracts/egress`), in the main process: the person's
// switch, kept on this computer; the link, kept up while it's on (controller.ts); the menu-bar
// item while it's on (tray.ts); and the app's pages told where it stands, through the preload's
// `egress`, as the page asks and as it changes.

// How long the computer is kept from sleeping after a browser's last stream through it ends.
const AWAKE_AFTER_MS = 60_000;

const SESSION_COOKIES: ReadonlySet<string> = new Set(Object.values(sessionCookieNames));

export type Egress = {
	/** Whether the app should go on running with no window: browsing from this computer is on. */
	keepsRunning: () => boolean;
	/** The app was signed in. */
	signedIn: () => void;
};

// The token for attaching, from the api, as whoever the app's window is signed in as: the
// window's session makes the request, with its cookie.
function fetchLinkFor(deviceId: string): FetchLink {
	const body: DesktopEgressLinkBody = {deviceId};
	return async () => {
		const response = await Result.wrapAsync<Response, Error>(() =>
			session.defaultSession.fetch(`${APP_URL}${DESKTOP_EGRESS_LINK_PATH}`, {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify(body),
				credentials: 'include',
			}),
		);
		if (response.isErr()) {
			return Err('unreachable');
		}
		if (response.value.status === 401) {
			return Err('signed_out');
		}
		if (!response.value.ok) {
			return Err('unreachable');
		}
		const json = await Result.wrapAsync<EgressLink, Error>(() => response.value.json());
		const link = egressLinkSchema.safeParse(json.isOk() ? json.value : null);
		if (!link.success) {
			return Err('unreachable');
		}
		// A packaged app attaches over TLS only, whatever it's told.
		if (link.data.offered && app.isPackaged && !link.data.url.startsWith('wss:')) {
			return Err('unreachable');
		}
		return Ok(link.data);
	};
}

export function initEgress({
	currentWindow,
	openWindow,
}: {
	currentWindow: () => BrowserWindow | null;
	openWindow: () => void;
}): Egress {
	const dir = app.getPath('userData');
	const settings = loadSettings(dir);
	const policy = createPolicy();

	// The computer is kept from sleeping while a browser is going out through it, and a minute
	// after, so an agent's task isn't cut off as the computer idles; never while the link is only
	// up, waiting, which would keep a laptop awake all day for browsing that may never come. The
	// display may still sleep, and closing the lid still sleeps the computer.
	let blocker: number | null = null;
	let release: ReturnType<typeof setTimeout> | null = null;
	const busy = (now: boolean): void => {
		if (release !== null) {
			clearTimeout(release);
			release = null;
		}
		if (now) {
			blocker ??= powerSaveBlocker.start('prevent-app-suspension');
			return;
		}
		if (blocker === null) {
			return;
		}
		release = setTimeout(() => {
			if (blocker !== null) {
				powerSaveBlocker.stop(blocker);
			}
			blocker = null;
			release = null;
		}, AWAKE_AFTER_MS);
	};

	// The tray and the controller are made below; nothing here is called before they are.
	const announce = (status: DesktopEgressStatus): void => {
		tray.update(status);
		currentWindow()?.webContents.send(EGRESS_STATUS_CHANNEL, status);
	};

	const setEnabled = (enabled: boolean): DesktopEgressStatus => {
		settings.enabled = enabled;
		saveSettings(dir, settings);
		controller.setEnabled(enabled);
		const now = controller.status();
		announce(now);
		return now;
	};

	const tray = createEgressTray({
		claim: () => controller.claim(),
		turnOff: () => void setEnabled(false),
		open: openWindow,
		quit: () => app.quit(),
	});

	const controller = createController({
		device: {id: settings.deviceId, name: deviceName()},
		enabled: settings.enabled,
		fetchLink: fetchLinkFor(settings.deviceId),
		openLink: (options, events) => openLink({...options, check: policy}, events),
		onStatus: announce,
		onBusy: busy,
		// Counts only: never where a stream went.
		onEnded: (how, counts) => console.info('egress link ended', {how, ...counts}),
	});
	tray.update(controller.status());

	ipcMain.handle(EGRESS_STATUS_CHANNEL, (event) => (fromApp(event) ? controller.status() : null));
	ipcMain.handle(EGRESS_SET_ENABLED_CHANNEL, (event, enabled) => {
		if (!fromApp(event) || typeof enabled !== 'boolean') {
			return null;
		}
		return setEnabled(enabled);
	});
	ipcMain.handle(EGRESS_CLAIM_CHANNEL, (event) => {
		if (!fromApp(event)) {
			return null;
		}
		controller.claim();
		return controller.status();
	});

	powerMonitor.on('suspend', () => controller.suspend());
	powerMonitor.on('resume', () => controller.resume());
	powerMonitor.on('unlock-screen', () => controller.unlocked());

	// Signing out in the window takes the session cookie away: the link attached as the person is
	// closed with it, rather than left up as someone no longer signed in here. A cookie replaced,
	// as a session's is when it's renewed, isn't a sign-out.
	const appHost = new URL(APP_URL).hostname;
	session.defaultSession.cookies.on('changed', (_event, cookie, cause, removed) => {
		if (!removed || cause === 'overwrite' || !SESSION_COOKIES.has(cookie.name)) {
			return;
		}
		if (cookie.domain?.replace(/^\./, '') !== appHost) {
			return;
		}
		controller.signedOut();
	});

	app.on('before-quit', () => controller.stop());

	return {
		keepsRunning: () => settings.enabled,
		signedIn: () => controller.signedIn(),
	};
}
