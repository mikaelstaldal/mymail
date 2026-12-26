// Settings → API Tokens: the owner's recovery view of pending device logins
// (../mysuite/spec/device-login.md, "Authenticated recovery"). It must list
// requests without exposing their codes or offering a shortcut to approve them,
// render client-controlled text as text, and clear only after confirmation.
import { test, expect, type APIRequestContext } from '@playwright/test';

const grantType = 'urn:ietf:params:oauth:grant-type:device_code';
// Distinct from device-approval.spec.ts's 198.51.100.x clients (see test-e2e.sh).
let client = 0;

async function startLogin(request: APIRequestContext, name: string, userAgent: string) {
  const address = `203.0.113.${++client}`;
  const response = await request.post('/api/v1/oauth/device_authorization', {
    form: { client_id: 'mymail-token', name, scope: 'folder:1', lifetime: '2h' },
    headers: { 'X-Forwarded-For': address, 'User-Agent': userAgent },
  });
  expect(response.status()).toBe(200);
  return { address, grant: await response.json() };
}

async function poll(request: APIRequestContext, deviceCode: string) {
  const response = await request.post('/api/v1/oauth/token', { form: { client_id: 'mymail-token', device_code: deviceCode, grant_type: grantType } });
  return (await response.json()).error;
}

const hostileName = '<img src=x onerror="window.__xss=1">Hostile';
const hostileAgent = 'evil/1.0 | 127.0.0.1 | <b>bold</b>';

test('pending requests are listed as plain text without codes, and clearing is confirmed', async ({ page, request }) => {
  const hostile = await startLogin(request, hostileName, hostileAgent);
  const plain = await startLogin(request, 'Plain login', 'plain-agent/2');
  await page.goto('/#/settings/api-tokens');
  const section = page.locator('.device-pending');
  await expect(section.getByRole('heading', { name: 'Pending device requests' })).toBeVisible();
  await expect(section).toContainText('neither proves who started the login');
  const row = section.getByRole('listitem').filter({ hasText: 'Hostile' });
  await expect(row.locator('strong')).toHaveText(hostileName);
  await expect(row).toContainText('mymail-token');
  await expect(row).toContainText('Requested: Inbox, for 2h');
  await expect(row).toContainText('minutes ago');
  // Split at the first delimiter only: the rest is what the client claimed.
  await expect(row.locator('.device-requester')).toHaveText([hostile.address, hostileAgent]);
  await expect(row.locator('img, b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { __xss?: number }).__xss)).toBeUndefined();
  // No code and no shortcut: approval still needs the code from the terminal.
  for (const { grant } of [hostile, plain]) {
    await expect(page.getByText(grant.user_code)).toHaveCount(0);
    await expect(page.getByText(grant.user_code.replace('-', ''))).toHaveCount(0);
  }
  await expect(section.getByRole('button')).toHaveText(['Clear pending requests']);
  await expect(section.getByRole('link')).toHaveCount(0);
  await expect(page.getByLabel('User code', { exact: true })).toHaveValue('');

  await section.getByRole('button', { name: 'Clear pending requests' }).click();
  const confirmation = page.getByRole('alertdialog', { name: 'Clear pending requests' });
  await expect(confirmation).toContainText('must be started again');
  await expect(confirmation).toContainText('retained denials are removed');
  await expect(confirmation).toContainText('API tokens already issued, are kept');
  await confirmation.getByRole('button', { name: 'Keep' }).click();
  await expect(row).toBeVisible();
  expect(await poll(request, hostile.grant.device_code)).toBe('authorization_pending');

  await section.getByRole('button', { name: 'Clear pending requests' }).click();
  await confirmation.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(section.getByRole('status')).toHaveText(/^Cleared [0-9]+ requests?\.$/);
  await expect(section.getByText('No pending device requests.')).toBeVisible();
  for (const { grant } of [hostile, plain]) expect(await poll(request, grant.device_code)).toBe('invalid_grant');
});

test('the consent page renders client-controlled text as text', async ({ page, request }) => {
  const hostile = await startLogin(request, hostileName, hostileAgent);
  await page.addInitScript(() => { window.close = () => {}; });
  await page.goto(hostile.grant.verification_uri_complete);
  const approval = page.locator('.device-approval');
  await expect(approval.getByText(hostileName, { exact: true })).toBeVisible();
  await expect(approval.locator('.device-requester')).toHaveText([hostile.address, hostileAgent]);
  await expect(approval.locator('dd img, dd b')).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { __xss?: number }).__xss)).toBeUndefined();
  await approval.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Denied.');
  expect(await poll(request, hostile.grant.device_code)).toBe('access_denied');
});

test('the pending list refreshes after a decision made in Settings', async ({ page, request }) => {
  const login = await startLogin(request, 'Decided in settings', 'agent/3');
  await page.goto('/#/settings/api-tokens');
  const section = page.locator('.device-pending');
  const row = section.getByRole('listitem').filter({ hasText: 'Decided in settings' });
  await expect(row).toBeVisible();
  // The owner types the code from the terminal; the list never supplies it.
  await page.getByLabel('User code', { exact: true }).fill(login.grant.user_code);
  await page.getByRole('button', { name: 'Review request' }).click();
  await page.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(page.locator('.device-approval').getByRole('status')).toContainText('Denied.');
  await expect(row).toHaveCount(0);
  expect(await poll(request, login.grant.device_code)).toBe('access_denied');
});

test('a failed clear stays visible, and a failed reload drops the stale list', async ({ page, request }) => {
  const login = await startLogin(request, 'Survives a failed clear', 'agent/4');
  await page.goto('/#/settings/api-tokens');
  const section = page.locator('.device-pending');
  const row = section.getByRole('listitem').filter({ hasText: 'Survives a failed clear' });
  await expect(row).toBeVisible();
  const clear = async () => {
    await section.getByRole('button', { name: 'Clear pending requests' }).click();
    await page.getByRole('alertdialog', { name: 'Clear pending requests' }).getByRole('button', { name: 'Clear', exact: true }).click();
  };

  // The clear fails; the list reload that follows succeeds and must not erase the failure.
  let pendingLoads = 0;
  page.on('request', r => { if (r.url().endsWith('/api/v1/oauth/device/pending')) pendingLoads++; });
  await page.route('**/api/v1/oauth/device/clear-pending', route => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'injected clear failure' }),
  }));
  await clear();
  await expect.poll(() => pendingLoads).toBe(1);
  await expect(section.getByText('Loading pending requests…')).toHaveCount(0);
  await expect(section.getByRole('alert')).toHaveText('Could not clear pending requests: injected clear failure');
  await expect(section.getByRole('status')).toHaveCount(0);
  await expect(row).toBeVisible();
  expect(await poll(request, login.grant.device_code)).toBe('authorization_pending');

  // The clear succeeds but the reload fails: the pre-clear list must not stay on screen.
  await page.unroute('**/api/v1/oauth/device/clear-pending');
  await page.route('**/api/v1/oauth/device/pending', route => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'injected list failure' }),
  }));
  await clear();
  await expect(section.getByRole('status')).toHaveText(/^Cleared [0-9]+ requests?\.$/);
  await expect(section.getByRole('alert')).toHaveText('injected list failure');
  await expect(section.getByRole('listitem')).toHaveCount(0);
  await expect(section.getByText('No pending device requests.')).toHaveCount(0);
  expect(await poll(request, login.grant.device_code)).toBe('invalid_grant');
});
