import {mkdtempSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {describe, expect, test} from 'bun:test';

import {deviceName, loadSettings, saveSettings} from './device';

describe('loadSettings', () => {
	test('makes a computer id, with browsing from it off, where there is nothing kept, and keeps it', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'egress-'));
		const made = loadSettings(dir);
		expect(made.enabled).toBe(false);
		expect(made.deviceId).toMatch(/^[0-9a-f-]{36}$/);
		expect(loadSettings(dir)).toEqual(made);
		expect(statSync(path.join(dir, 'egress.json')).mode & 0o777).toBe(0o600);
	});

	test('reads back what was saved', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'egress-'));
		const settings = {deviceId: '7d4c1f0a-8a3e-4b8e-9b0c-2f1e3d4c5b6a', enabled: true};
		saveSettings(dir, settings);
		expect(loadSettings(dir)).toEqual(settings);
	});

	test('starts again, off, from a file it can’t read', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'egress-'));
		writeFileSync(path.join(dir, 'egress.json'), '{"enabled": true');
		expect(loadSettings(dir).enabled).toBe(false);
		expect(JSON.parse(readFileSync(path.join(dir, 'egress.json'), 'utf8')).enabled).toBe(false);
	});
});

describe('deviceName', () => {
	test.each([
		['Danas-MacBook-Pro.local', 'Danas MacBook Pro'],
		['Danas-MacBook-Pro.local.', 'Danas MacBook Pro'],
		['workstation', 'workstation'],
		['Dana’s-Mac', 'Danas Mac'],
		['', 'This computer'],
		['a'.repeat(100), 'a'.repeat(64)],
	])('%s is %s', (hostname, name) => {
		expect(deviceName(hostname)).toBe(name);
	});
});
