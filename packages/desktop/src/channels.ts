// The channels between the main process (updates.ts, notifications.ts, egress/) and the page (preload.ts).

// Main to page: the version of the update downloaded. Page to main: asks for it.
export const UPDATE_READY_CHANNEL = 'updates:ready';
// Main to page: where the update stands, as it changes. Page to main: asks for it.
export const UPDATE_STATUS_CHANNEL = 'updates:status';
// Page to main: look for an update now, rather than at the next check.
export const UPDATE_CHECK_CHANNEL = 'updates:check';
// Page to main: restart into the downloaded update.
export const RESTART_CHANNEL = 'updates:restart';
// Page to main: show a notification of what an agent said, with the page of the app it is on.
export const NOTIFY_CHANNEL = 'notifications:show';
// Main to page: the page of the app to open, from a notification clicked.
export const OPEN_PATH_CHANNEL = 'notifications:open';
// Page to main: how many chats ended with an answer unread, for the app's badge.
export const BADGE_CHANNEL = 'badge:set';
// Page to main: begin a Claude sign-in, opening Claude's page in the browser.
export const CLAUDE_SIGN_IN_START_CHANNEL = 'claude-sign-in:start';
// Page to main: the code pasted from Claude, traded for the token the page connects.
export const CLAUDE_SIGN_IN_FINISH_CHANNEL = 'claude-sign-in:finish';
// Main to page: where browsing from this computer stands, as it changes. Page to main: asks for it.
export const EGRESS_STATUS_CHANNEL = 'egress:status';
// Page to main: turn browsing from this computer on or off.
export const EGRESS_SET_ENABLED_CHANNEL = 'egress:set-enabled';
// Page to main: browsers started from now on go out through this computer.
export const EGRESS_CLAIM_CHANNEL = 'egress:claim';
