import {Menu, nativeImage, type NativeImage, Tray} from 'electron';
import type {DesktopEgressStatus} from '@proxy/contracts/egress';

// The menu-bar item, there while the person lets browsers go out through this computer, so it's
// never done unseen: a ring while the link isn't up, a disc while it is, and a menu that says
// where it stands, claims the browsing for this computer, turns it off, opens the app, and quits.
// The icon is drawn here, a template image macOS tints for the menu bar, so nothing more ships.

export type TrayActions = {
	claim: () => void;
	turnOff: () => void;
	open: () => void;
	quit: () => void;
};

const LABELS: Record<DesktopEgressStatus['state'], string> = {
	off: 'Browsing from this computer is off',
	online: 'Agents’ browsers can go out through this computer',
	connecting: 'Connecting…',
	signed_out: 'Sign in to the app to browse from this computer',
	unavailable: 'Browsing from this computer isn’t offered here',
};

// The icon's side, in pixels at twice the menu bar's scale: 16 points.
const SIDE = 32;

// A disc, or a ring where `filled` is false, black with the edge's coverage as its alpha, as raw
// BGRA pixels.
function draw(filled: boolean): NativeImage {
	const pixels = Buffer.alloc(SIDE * SIDE * 4);
	const centre = SIDE / 2;
	const outer = 11;
	const inner = filled ? 0 : 7.5;
	for (let y = 0; y < SIDE; y += 1) {
		for (let x = 0; x < SIDE; x += 1) {
			const distance = Math.hypot(x + 0.5 - centre, y + 0.5 - centre);
			const coverage = Math.min(
				1,
				Math.max(0, outer - distance + 0.5),
				Math.max(0, distance - inner + 0.5),
			);
			pixels[(y * SIDE + x) * 4 + 3] = Math.round(coverage * 255);
		}
	}
	const image = nativeImage.createFromBitmap(pixels, {width: SIDE, height: SIDE, scaleFactor: 2});
	image.setTemplateImage(true);
	return image;
}

export type EgressTray = {
	/** Shows the item for the status, or takes it away where browsing from this computer is off. */
	update: (status: DesktopEgressStatus) => void;
};

export function createEgressTray(actions: TrayActions): EgressTray {
	let tray: Tray | null = null;
	const images = {online: draw(true), waiting: draw(false)};

	return {
		update: (status) => {
			if (!status.enabled) {
				tray?.destroy();
				tray = null;
				return;
			}
			tray ??= new Tray(images.waiting);
			const label = LABELS[status.state];
			tray.setImage(status.state === 'online' ? images.online : images.waiting);
			tray.setToolTip(`Personal Agent Proxy: ${label}`);
			tray.setContextMenu(
				Menu.buildFromTemplate([
					{label, enabled: false},
					{label: `This computer: ${status.device.name}`, enabled: false},
					{type: 'separator'},
					{
						label: 'Browse from this computer',
						enabled: status.state === 'online' || status.state === 'connecting',
						click: actions.claim,
					},
					{label: 'Turn off browsing from this computer', click: actions.turnOff},
					{type: 'separator'},
					{label: 'Open Personal Agent Proxy', click: actions.open},
					{label: 'Quit Personal Agent Proxy', click: actions.quit},
				]),
			);
		},
	};
}
