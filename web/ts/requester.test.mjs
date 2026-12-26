// node:test coverage for web/ts/util/requester.ts (exercised via its compiled
// output, web/static/util/requester.js). Run via build.sh or directly:
//   node --test web/ts/requester.test.mjs
//
// The requester string is attacker-influenced: its User-Agent half is whatever
// the device-login client sent. ../mysuite/spec/device-login.md requires a split
// at the first " | " only, so a User-Agent cannot forge a different address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { splitRequester, minutesAgo } = await import(
  path.resolve(__dirname, '../static/util/requester.js')
);

test('splits address from User-Agent at the first delimiter only', () => {
  assert.deepEqual(splitRequester('198.51.100.1 | curl/8.0'), { address: '198.51.100.1', userAgent: 'curl/8.0' });
  assert.deepEqual(splitRequester('2001:db8::1 | evil | 127.0.0.1 | x'), { address: '2001:db8::1', userAgent: 'evil | 127.0.0.1 | x' });
});

test('keeps an empty User-Agent and a string without delimiter', () => {
  assert.deepEqual(splitRequester('192.0.2.1 | '), { address: '192.0.2.1', userAgent: '' });
  assert.deepEqual(splitRequester('unknown'), { address: 'unknown', userAgent: '' });
});

test('does not treat markup as anything but text', () => {
  assert.deepEqual(splitRequester('192.0.2.1 | <img src=x onerror=alert(1)>'), { address: '192.0.2.1', userAgent: '<img src=x onerror=alert(1)>' });
});

test('request age is whole minutes and never negative', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  assert.equal(minutesAgo('2026-12-26T11:57:30Z', now), 2);
  assert.equal(minutesAgo('2026-12-26T12:05:00Z', now), 0);
});
