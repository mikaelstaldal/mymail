// Custom browser renderers — spec/browser-renderers.md.
//
// The registry is real: test-e2e.sh copies renderers/dmarc and
// fixtures/renderers/hostile into a temporary -renderers directory, and the
// frame documents come from the server. Messages selecting hostile behaviour
// are delivered through -lda with subjects `renderer:<mode>` (see the hostile
// render.js for what each mode does).
//
// Where a test replaces an API response with page.route, only *input* is
// replaced (a message detail, an attachment, a registry listing) — never the
// frame, the bootstrap or renderer code. DMARC inputs are real deflated
// archives, GZIP members and plain XML reports built by
// fixtures/renderers/generate-dmarc-inputs.mjs, whose cases.json supplies
// every DMARC fixture test's expectation.
//
// Failure reasons are asserted, not just "a Retry appeared": otherwise a
// renderer that never ran (unregistered, timed out, stale binary) would make
// every negative case pass. Navigation tests document the outgoing request as
// an annotation rather than asserting containment, because the spec accepts
// that a sandboxed frame can navigate itself before the host notices.
import { test, expect, type APIRequestContext, type Page, type Request } from '@playwright/test';
import dmarcCases from '../fixtures/renderers/dmarc-inputs/cases.json';

const HOSTILE = 'Hostile test renderer';
const DMARC = 'DMARC report';
const ORIGINAL = 'Original renderer fixture body.';

interface Summary { id: number; subject: string; has_attachments: boolean }

async function bySubject(request: APIRequestContext, subject: string): Promise<number> {
  const list = await (await request.get('/api/v1/folders/1/messages?limit=200')).json();
  const message = list.items.find((m: Summary) => m.subject === subject);
  expect(message, `message "${subject}" delivered by test-e2e.sh`).toBeDefined();
  return message.id;
}

async function select(request: APIRequestContext, id: number, rendererId: string | null) {
  expect((await request.put(`/api/v1/messages/${id}/renderer`, { data: { renderer_id: rendererId } })).status()).toBe(204);
}

/** Opens `renderer:<mode>` with the hostile renderer selected through the real API. */
async function openHostile(page: Page, request: APIRequestContext, mode: string): Promise<number> {
  const id = await bySubject(request, `renderer:${mode}`);
  await select(request, id, 'hostile');
  await page.goto(`/#/message/${id}`);
  return id;
}

const frameEl = (page: Page, name = HOSTILE) => page.locator(`iframe[title="${name}"]`);
const frame = (page: Page, name = HOSTILE) => page.frameLocator(`iframe[title="${name}"]`);
const retry = (page: Page) => page.getByRole('button', { name: 'Retry', exact: true });
const cancel = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true });
const failure = (page: Page) => page.getByRole('status').filter({ has: retry(page) });
const customRadio = (page: Page, name = HOSTILE) => page.getByRole('radiogroup', { name: 'Body view' }).getByRole('radio', { name: new RegExp(`^${name}`) });
const plainRadio = (page: Page) => page.getByRole('radio', { name: 'Plain', exact: true });

/** Requests the renderer frame made, other than its own document. */
function frameRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', r => {
    const f = r.frame();
    if (f !== page.mainFrame() && !/\/renderers\/[^/]+\/[^/]+\/frame\.html$/.test(r.url())) seen.push(r);
  });
  return seen;
}

/** The trusted UI after a fallback: no frame, the original body, the header, a disabled custom option. */
async function expectFallback(page: Page, reason: RegExp, name = HOSTILE) {
  await expect(failure(page)).toContainText(reason, { timeout: 15000 });
  await expect(frameEl(page, name)).toHaveCount(0);
  await expect(cancel(page)).toHaveCount(0);
  await expect(customRadio(page, name)).toBeDisabled();
  await expect(page.locator('.msg-detail-header')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  // Navigation fixtures point here; keep the suite offline whatever escapes.
  await page.route('https://renderer.invalid/**', route => route.fulfill({ body: 'Navigated' }));
});

test.describe('registry and frame route', () => {
  test('registry lists both installed renderers as available', async ({ request }) => {
    const list = await (await request.get('/api/v1/renderers')).json();
    const ids = list.map((r: { id: string }) => r.id).sort();
    expect(ids).toEqual(['dmarc', 'hostile']);
    for (const r of list) {
      expect(r.available).toBe(true);
      expect(r.protocol).toBe(1);
      expect(r.permissions).toEqual({ raw: false });
    }
  });

  test('frame document is self-contained, sandboxed by CSP and never cached', async ({ request }) => {
    const list = await (await request.get('/api/v1/renderers')).json();
    for (const r of list) {
      const response = await request.get(`/renderers/${r.id}/${r.revision}/frame.html`);
      expect(response.status()).toBe(200);
      const h = response.headers();
      expect(h['cache-control']).toBe('no-store');
      expect(h['x-frame-options']).toBe('SAMEORIGIN');
      const csp = h['content-security-policy'];
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain('sandbox allow-scripts');
      expect(csp).toContain("frame-ancestors 'self'");
      expect(csp).toMatch(/script-src( 'sha256-[A-Za-z0-9+/=]+')+;/);
      expect(csp).not.toContain('unsafe-eval');
      expect(csp.split(';').find(d => d.trim().startsWith('script-src'))).not.toContain('unsafe-inline');
      const body = await response.text();
      // No subresource: every script is inline.
      expect(body).not.toMatch(/<script[^>]+src=|<link[^>]+href=/i);
    }
  });

  test('unknown renderer or revision is 404, never the application shell', async ({ request }) => {
    for (const path of ['/renderers/hostile/not-the-revision/frame.html', '/renderers/missing/1/frame.html',
      '/renderers/hostile/1/other.html', '/renderers/']) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(404);
      expect(await response.text(), path).not.toContain('<div id="app"');
    }
  });

  test('a state-changing request from the opaque frame origin is rejected by CSRF', async ({ request }) => {
    const response = await request.post('/api/v1/folders', { headers: { Origin: 'null' }, data: { name: 'from-frame' } });
    expect(response.status()).toBe(403);
  });
});

test.describe('hostile renderer isolation', () => {
  test('frame confines parent, storage, API, network, popups, workers and script injection', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:confinement');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    expect(detail.attachments.length).toBe(1);
    await select(request, id, 'hostile');
    const fromFrame = frameRequests(page);
    const escaped: string[] = [];
    page.on('request', r => { if (r.url().startsWith('https://renderer.invalid/')) escaped.push(r.url()); });
    const downloads: string[] = [];
    page.on('download', d => downloads.push(d.suggestedFilename()));
    const popups: string[] = [];
    page.on('popup', p => popups.push(p.url()));
    const url = `/#/message/${id}`;
    await page.goto(url);

    const body = frame(page).locator('body');
    await expect(body.locator('[data-check="attachments"]')).toBeVisible({ timeout: 15000 });
    const checks = Object.fromEntries(await body.locator('[data-check]').evaluateAll(items =>
      items.map(i => [(i as HTMLElement).dataset.check, i.textContent!.replace(/^[^:]+: /, '')])));
    for (const name of ['parent-dom', 'top-navigation', 'local-storage', 'session-storage', 'cookie', 'indexeddb',
      'api-fetch', 'api-fetch-absolute', 'network-fetch', 'xhr', 'websocket', 'popup', 'worker', 'eval',
      'inline-script', 'loosen-csp']) {
      expect(checks[name], name).toBe('blocked');
    }
    // sendBeacon may report "queued" while CSP drops it; the request log below is what counts.
    expect(['blocked', 'allowed']).toContain(checks['beacon']);
    // Input contract, protocol 1: no raw without the permission, bytes as ArrayBuffers.
    expect(checks['input-keys']).toBe('attachments,body_html,body_text,metadata');
    expect(checks['metadata-keys']).toBe('cc_addr,date,from_addr,id,message_id,sender_authentication,subject,to_addr,warnings');
    const a = detail.attachments[0];
    expect(checks['attachments']).toBe(`${a.id}/true/${a.size}/${a.size}`);

    await expect(frameEl(page)).toHaveAttribute('sandbox', 'allow-scripts');
    // Let any late blocked attempt surface before asserting none escaped.
    await page.waitForTimeout(500);
    // Chromium emits request events even for CSP-blocked attempts. A failed
    // request is not a completed network response.
    for (const attempt of fromFrame) {
      expect(attempt.failure()?.errorText).toMatch(/^(?:csp|net::ERR_BLOCKED_BY_CSP)$/);
      expect(await attempt.response()).toBeNull();
    }
    expect(escaped.filter(url => !fromFrame.some(r => r.url() === url && r.failure()))).toEqual([]);
    expect(downloads).toEqual([]);
    expect(popups).toEqual([]);
    expect(page.url()).toContain(url.slice(1));
    // Completed, still interactive, nothing failed.
    await expect(cancel(page)).toHaveCount(0);
    await expect(retry(page)).toHaveCount(0);
    await expect(customRadio(page)).toBeChecked();
    // The trusted UI stays outside the frame.
    await expect(page.locator('.msg-detail-header')).toBeVisible();
    await expect(page.getByRole('link', { name: a.filename })).toBeVisible();

    await plainRadio(page).click();
    await expect(frameEl(page)).toHaveCount(0);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
  });
});

// Each mode ends in fallback; the reason proves which path got there.
const FAILURES: { mode: string; reason: RegExp; rendered?: string; click?: boolean; navigates?: boolean }[] = [
  { mode: 'throw', reason: /Hostile fixture failure/ },
  { mode: 'bad-log', reason: /log level/ },
  { mode: 'oversized', reason: /Output exceeds/ },
  // Errors after completion still fall back.
  { mode: 'late-error', reason: /Late hostile failure/, rendered: 'rendered before late error' },
  { mode: 'late-oversized', reason: /Output exceeds/, rendered: 'rendered before growing' },
  // Port-level violations by renderer code that stole the bootstrap's port.
  { mode: 'protocol', reason: /Renderer protocol violation/ },
  { mode: 'extra-field', reason: /Renderer protocol violation/ },
  { mode: 'ready-again', reason: /Renderer protocol violation/ },
  { mode: 'big-message', reason: /Renderer protocol violation/ },
  { mode: 'duplicate', reason: /Renderer protocol violation/, rendered: 'rendered before duplicate complete' },
  // Self-navigation, by location assignment (while rendering and once
  // interactive) and by a clicked link.
  { mode: 'navigate', reason: /navigated/i, navigates: true },
  { mode: 'navigate-late', reason: /navigated/i, rendered: 'rendered before navigating', navigates: true },
  { mode: 'link', reason: /navigated/i, click: true, navigates: true },
];

test.describe('hostile renderer failures fall back to the original view', () => {
  for (const { mode, reason, rendered, click, navigates } of FAILURES) {
    test(`renderer:${mode}`, async ({ page, request }) => {
      const outgoing: string[] = [];
      page.on('request', r => { if (r.url().startsWith('https://renderer.invalid/')) outgoing.push(r.url()); });
      // Count init/input deliveries: a navigated frame must get neither again.
      await openHostile(page, request, mode);
      if (rendered) {
        await expect(frame(page).getByText(rendered)).toBeVisible();
        await expect(cancel(page)).toHaveCount(0); // interactive before failing
      }
      if (click) await frame(page).getByRole('link', { name: 'Navigate fixture' }).click();
      await expectFallback(page, reason);
      await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
      if (navigates) {
        test.info().annotations.push({
          type: 'navigation request',
          description: outgoing.length ? `sent before teardown: ${outgoing.join(', ')}` : 'none observed',
        });
      } else {
        expect(outgoing).toEqual([]);
      }
      // The failure is not sticky: Retry is a fresh invocation that runs the code again.
      const frames = page.waitForRequest(r => r.url().includes('/renderers/hostile/'));
      await retry(page).click();
      await frames;
      await expect(customRadio(page)).toBeEnabled();
      if (click) await frame(page).getByRole('link', { name: 'Navigate fixture' }).click();
      await expectFallback(page, reason);
    });
  }
});

test.describe('protocol spoofing and stale traffic', () => {
  test('window-level messages carrying the real invocation are ignored', async ({ page, request }) => {
    await openHostile(page, request, 'spoof');
    await expect(frameEl(page)).toBeVisible();
    // A forged complete/error/ready did nothing: still in progress, not failed.
    await page.waitForTimeout(3000);
    await expect(cancel(page)).toBeVisible();
    await expect(failure(page)).toHaveCount(0);
    await expect(frameEl(page)).toHaveCount(1);
    // It never completes, so the 10-second execution deadline ends it.
    await expectFallback(page, /did not finish within/i);
    await expect(page.getByText('spoofed error')).toHaveCount(0);
  });

  test('wrong-invocation messages on the real port are ignored', async ({ page, request }) => {
    await openHostile(page, request, 'stale');
    await expect(frameEl(page)).toBeVisible();
    await page.waitForTimeout(1000);
    // Stale complete did not finish it; stale error did not fail it.
    await expect(cancel(page)).toBeVisible();
    await expect(failure(page)).toHaveCount(0);
    await expect(frame(page).getByText('current invocation rendered')).toBeVisible();
    await expect(cancel(page)).toHaveCount(0);
    await expect(failure(page)).toHaveCount(0);
    // Stale log was dropped: no diagnostics at all.
    await expect(page.getByText('Renderer diagnostics')).toHaveCount(0);
    await expect(page.getByText(/stale (log|error)/)).toHaveCount(0);
  });

  test('a previous message\'s invocation cannot render into the next message', async ({ page, request }) => {
    const delayed = await openHostile(page, request, 'delayed');
    await expect(frameEl(page)).toBeVisible();
    const other = await bySubject(request, 'Deceptive navigation sample');
    await page.goto(`/#/message/${other}`);
    await expect(page.getByText('Deceptive navigation sample').first()).toBeVisible();
    await expect(frameEl(page)).toHaveCount(0);
    // Past the point where the old invocation would have rendered.
    await page.waitForTimeout(3500);
    for (const f of page.frames()) expect(await f.content()).not.toContain('delayed hostile output');
    await expect(frameEl(page)).toHaveCount(0);
    // Coming back is a fresh invocation.
    await page.goto(`/#/message/${delayed}`);
    await expect(frame(page).getByText('delayed hostile output')).toBeVisible({ timeout: 10000 });
  });

  test('message-count budget: 200 log entries kept, later ones dropped, rendering unaffected', async ({ page, request }) => {
    await openHostile(page, request, 'log-flood');
    await expect(frame(page).getByText('flooded')).toBeVisible();
    await page.locator('.renderer-diagnostics summary').click();
    const lines = (await page.locator('.renderer-diagnostics pre').textContent())!.split('\n');
    expect(lines.length).toBe(200);
    expect(lines[0]).toBe('info: flood 0');
    expect(lines[199]).toBe('info: flood 199');
    await expect(failure(page)).toHaveCount(0);
    await expect(frameEl(page)).toBeVisible();
  });

  test('byte budget: logs stop at 64 KiB, rendering unaffected', async ({ page, request }) => {
    await openHostile(page, request, 'log-bytes');
    await expect(frame(page).getByText('byte flooded')).toBeVisible();
    await page.locator('.renderer-diagnostics summary').click();
    const lines = (await page.locator('.renderer-diagnostics pre').textContent())!.split('\n');
    // 16 × 4096 bytes is exactly 64 KiB; the 17th would exceed it.
    expect(lines.map(l => l.slice(0, 8))).toEqual(Array.from({ length: 16 }, (_, i) => `warn: ${String(i).padStart(2, '0')}`));
    await expect(failure(page)).toHaveCount(0);
  });
});

test.describe('cancellation, reselection and the original view', () => {
  test('switching to the original tears down a pending invocation; choosing the custom view starts a fresh one', async ({ page, request }) => {
    await openHostile(page, request, 'wait');
    await expect(frameEl(page)).toBeVisible();
    await expect(cancel(page)).toBeVisible();
    await plainRadio(page).click();
    await expect(frameEl(page)).toHaveCount(0);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(retry(page)).toHaveCount(0);
    await expect(cancel(page)).toHaveCount(0);
    const fresh = page.waitForRequest(r => r.url().includes('/renderers/hostile/'));
    await customRadio(page).click();
    await fresh;
    await expect(frameEl(page)).toBeVisible();
  });

  test('explicit Cancel keeps the stored selection and the custom option enabled', async ({ page, request }) => {
    const id = await openHostile(page, request, 'wait');
    await expect(frameEl(page)).toBeVisible();
    await cancel(page).click();
    await expect(frameEl(page)).toHaveCount(0);
    await expect(plainRadio(page)).toBeChecked();
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(cancel(page)).toHaveCount(0);
    await expect(retry(page)).toHaveCount(0);
    await expect(customRadio(page)).toBeEnabled();
    expect((await (await request.get(`/api/v1/messages/${id}`)).json()).renderer_id).toBe('hostile');
    await expect(page.getByRole('combobox', { name: 'Renderer' })).toHaveValue('hostile');
    await customRadio(page).click();
    await expect(frameEl(page)).toBeVisible();
    await expect(cancel(page)).toBeVisible();
  });

  test('Cancel during input acquisition aborts the download before any frame exists', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
      ...detail, renderer_id: 'hostile', renderer_eligible: true,
      attachments: [{ id: 987650, filename: 'slow.bin', content_type: 'application/octet-stream', size: 10 }],
    } }));
    let held = false;
    await page.route('**/api/v1/attachments/987650', () => { held = true; /* never answered */ });
    const aborted = page.waitForEvent('requestfailed', r => r.url().endsWith('/api/v1/attachments/987650'));
    const frames: string[] = [];
    page.on('request', r => { if (r.isNavigationRequest() && r.url().includes('/renderers/')) frames.push(r.url()); });
    await page.goto(`/#/message/${id}`);
    await expect(cancel(page)).toBeVisible();
    await expect.poll(() => held).toBe(true);
    await expect(frameEl(page)).toHaveCount(0);
    await cancel(page).click();
    await aborted;
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(customRadio(page)).toBeEnabled();
    expect(frames).toEqual([]);
  });

  test('input acquisition past 30 seconds falls back with Retry', async ({ page, request }) => {
    test.setTimeout(60000);
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
      ...detail, renderer_id: 'hostile', renderer_eligible: true,
      attachments: [{ id: 987651, filename: 'stuck.bin', content_type: 'application/octet-stream', size: 10 }],
    } }));
    await page.route('**/api/v1/attachments/987651', () => { /* never answered */ });
    await page.goto(`/#/message/${id}`);
    await expect(cancel(page)).toBeVisible();
    await page.waitForTimeout(25000);
    await expect(failure(page)).toHaveCount(0);
    await expect(retry(page)).toBeVisible({ timeout: 10000 });
    await expect(frameEl(page)).toHaveCount(0);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
  });

  test('input over 16 MiB is refused before a frame is created', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
      ...detail, renderer_id: 'hostile', renderer_eligible: true,
      // The declared size lies; the actual bytes decide.
      attachments: [{ id: 987652, filename: 'big.bin', content_type: 'application/octet-stream', size: 1 }],
    } }));
    await page.route('**/api/v1/attachments/987652', route => route.fulfill({
      body: 'x'.repeat(16 * 1024 * 1024 + 1), contentType: 'application/octet-stream',
    }));
    const frames: string[] = [];
    page.on('request', r => { if (r.isNavigationRequest() && r.url().includes('/renderers/')) frames.push(r.url()); });
    await page.goto(`/#/message/${id}`);
    await expectFallback(page, /16 MiB/);
    expect(frames).toEqual([]);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
  });

  test('selector: choosing a renderer opens it, None removes the custom option', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    await select(request, id, null);
    await page.goto(`/#/message/${id}`);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(frameEl(page)).toHaveCount(0);
    const selector = page.getByRole('combobox', { name: 'Renderer' });
    await selector.selectOption('hostile');
    await expect(frameEl(page)).toBeVisible();
    await expect(customRadio(page)).toBeChecked();
    expect((await (await request.get(`/api/v1/messages/${id}`)).json()).renderer_id).toBe('hostile');
    await selector.selectOption('');
    await expect(frameEl(page)).toHaveCount(0);
    await expect(customRadio(page)).toHaveCount(0);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    expect((await (await request.get(`/api/v1/messages/${id}`)).json()).renderer_id).toBeNull();
  });
});

test.describe('missing, unavailable and changed registrations', () => {
  test('an unregistered selection offers the original view and is preserved', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: { ...detail, renderer_id: 'retired-renderer', renderer_eligible: true } }));
    const frames: string[] = [];
    page.on('request', r => { if (r.isNavigationRequest() && r.url().includes('/renderers/')) frames.push(r.url()); });
    await page.goto(`/#/message/${id}`);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(customRadio(page, 'retired-renderer')).toBeDisabled();
    await expect(customRadio(page, 'retired-renderer')).toHaveAccessibleName(/unavailable/);
    await expect(page.getByRole('combobox', { name: 'Renderer' })).toHaveValue('retired-renderer');
    await expect(retry(page)).toBeVisible();
    expect(frames).toEqual([]);
  });

  test('an unsupported protocol version is never executed', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    const registry = await (await request.get('/api/v1/renderers')).json();
    await page.route('**/api/v1/renderers', route => route.fulfill({ json: [...registry,
      { id: 'future', name: 'Future renderer', revision: '1', protocol: 2, available: false, permissions: { raw: false } }] }));
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: { ...detail, renderer_id: 'future', renderer_eligible: true } }));
    const frames: string[] = [];
    page.on('request', r => { if (r.url().includes('/renderers/future')) frames.push(r.url()); });
    await page.goto(`/#/message/${id}`);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(customRadio(page, 'Future renderer')).toBeDisabled();
    await page.waitForTimeout(500);
    expect(frames).toEqual([]);
  });

  test('an ineligible message never runs its selection', async ({ page, request }) => {
    const id = await bySubject(request, 'renderer:wait');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: { ...detail, renderer_id: 'hostile', renderer_eligible: false } }));
    const frames: string[] = [];
    page.on('request', r => { if (r.isNavigationRequest() && r.url().includes('/renderers/')) frames.push(r.url()); });
    await page.goto(`/#/message/${id}`);
    await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
    await expect(customRadio(page)).toBeDisabled();
    await expect(page.getByRole('option', { name: /^Hostile test renderer/ })).toHaveAttribute('disabled', '');
    await expect(page.getByRole('option', { name: 'None' })).toBeEnabled();
    await page.waitForTimeout(500);
    expect(frames).toEqual([]);
  });

  test('Retry refreshes the registry, so an open page picks up a changed revision', async ({ page, request }) => {
    // The page first sees a revision the server no longer has (as after an
    // administrator changed it and restarted): its frame URL is 404, the frame
    // never becomes ready, and the deadline falls back. Retry must re-read the
    // registry before acquiring input, and then run the installed revision.
    const registry = await (await request.get('/api/v1/renderers')).json();
    const installed = registry.find((r: { id: string }) => r.id === 'hostile').revision;
    let listings = 0;
    await page.route('**/api/v1/renderers', route => {
      listings++;
      if (listings === 1) {
        return route.fulfill({ json: registry.map((r: { id: string }) => r.id === 'hostile' ? { ...r, revision: 'old-revision' } : r) });
      }
      return route.continue();
    });
    const frameUrls: string[] = [];
    page.on('request', r => { if (r.url().includes('/renderers/hostile/')) frameUrls.push(new URL(r.url()).pathname); });
    await openHostile(page, request, 'delayed');
    await expectFallback(page, /code not found/i);
    expect(frameUrls).toEqual(['/renderers/hostile/old-revision/frame.html']);
    await retry(page).click();
    await expect(frame(page).getByText('delayed hostile output')).toBeVisible({ timeout: 10000 });
    expect(listings).toBeGreaterThanOrEqual(2);
    expect(frameUrls.at(-1)).toBe(`/renderers/hostile/${installed}/frame.html`);
  });
});

test.describe('trusted UI around a failed renderer', () => {
  test('real security warnings and both original modes stay accessible', async ({ page, request }) => {
    const id = await bySubject(request, 'Phishing warning examples (safe demo)');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    expect(detail.warnings.length).toBeGreaterThan(0);
    // Real stored warnings and bodies; only the selection and the mode subject are substituted.
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
      ...detail, subject: 'renderer:throw', renderer_id: 'hostile', renderer_eligible: true,
    } }));
    await page.goto(`/#/message/${id}`);
    await expectFallback(page, /Hostile fixture failure/);
    await expect(page.getByRole('note', { name: 'Message warnings' })).toBeVisible();
    const plain = plainRadio(page);
    await plain.focus();
    await page.keyboard.press('Space');
    await expect(plain).toBeChecked();
    await expect(page.getByRole('note', { name: 'Message warnings' })).toBeVisible();
    await page.getByRole('radio', { name: 'HTML', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'HTML', exact: true })).toBeChecked();
    await expect(page.getByRole('note', { name: 'Message warnings' })).toBeVisible();
    // Still disabled until Retry or reopening.
    await expect(customRadio(page)).toBeDisabled();
  });

  test('warnings stay outside a running renderer', async ({ page, request }) => {
    const id = await bySubject(request, 'Phishing warning examples (safe demo)');
    const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
    await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
      ...detail, subject: 'renderer:wait', renderer_id: 'hostile', renderer_eligible: true,
    } }));
    await page.goto(`/#/message/${id}`);
    await expect(frameEl(page)).toBeVisible();
    await expect(page.getByRole('note', { name: 'Message warnings' })).toBeVisible();
    await expect(page.locator('.msg-detail-header')).toBeVisible();
  });
});

// ---- DMARC renderer -------------------------------------------------------

/** `file` is a fixture in dmarc-inputs/, with its extension; `bytes` is an inline body. */
interface Attachment { file?: string; bytes?: string; filename: string; content_type: string }

/** Opens a message whose attachments are replaced by `attachments`, with the DMARC renderer selected. */
async function openDmarc(page: Page, request: APIRequestContext, attachments: Attachment[]) {
  const id = await bySubject(request, 'renderer:wait');
  const detail = await (await request.get(`/api/v1/messages/${id}`)).json();
  const descriptors = attachments.map((a, i) => ({ id: 987000 + i, filename: a.filename, content_type: a.content_type, size: 1 }));
  await page.route(`**/api/v1/messages/${id}`, route => route.fulfill({ json: {
    ...detail, renderer_id: 'dmarc', renderer_eligible: true, attachments: descriptors,
  } }));
  for (const [i, a] of attachments.entries()) {
    await page.route(`**/api/v1/attachments/${987000 + i}`, route => route.fulfill(a.file
      ? { path: `fixtures/renderers/dmarc-inputs/${a.file}`, contentType: a.content_type }
      : { body: a.bytes!, contentType: a.content_type }));
  }
  await page.goto(`/#/message/${id}`);
}

const report = (file: string): Attachment => ({ file: `${file}.zip`, filename: 'report.zip', content_type: 'application/zip' });
const xmlReport = (file: string): Attachment => ({ file: `${file}.xml`, filename: 'report.xml', content_type: 'application/xml' });
const gzReport = (file: string): Attachment => ({ file: `${file}.gz`, filename: 'report.xml.gz', content_type: 'application/gzip' });
/** How each fixture format is offered by the case table below. */
const byFormat: Record<string, (file: string) => Attachment> = { zip: report, xml: xmlReport, gz: gzReport };
const AMBIGUOUS = 'more than one DMARC report attachment (ZIP, GZIP or XML)';

const MIB = 1024 * 1024;
const ROW = '<record><row><source_ip>192.0.2.1</source_ip><count>42</count><policy_evaluated>' +
  '<disposition>reject</disposition><spf>pass</spf><dkim>fail</dkim></policy_evaluated></row></record>';
/** A valid one-record report of exactly `size` bytes (ASCII), padded with a comment. */
function paddedReport(size: number): string {
  const shell = `<feedback><!---->${ROW}</feedback>`.length;
  return `<feedback><!--${'x'.repeat(size - shell)}-->${ROW}</feedback>`;
}
const dataRows = (page: Page) => frame(page, DMARC).locator('tbody tr');

/** A parser rejection: the renderer itself reported it (not a timeout, not a protocol error). */
async function expectReportRejected(page: Page) {
  await expectFallback(page, /Error/, DMARC);
  await expect(failure(page)).not.toContainText(/timed out|unavailable|protocol message|16 MiB/i);
  await expect(page.getByText(ORIGINAL, { exact: true })).toBeVisible();
}

test.describe('DMARC renderer', () => {
  type Case = { expect: string; rows?: number; format: string; error?: string; why: string };
  for (const [name, c] of Object.entries(dmarcCases as Record<string, Case>)) {
    test(`${name}: ${c.expect} — ${c.why}`, async ({ page, request }) => {
      const attachment = byFormat[c.format](name);
      await openDmarc(page, request, [attachment]);
      if (c.expect === 'render') {
        await expect(dataRows(page)).toHaveCount(c.rows!, { timeout: 10000 });
        await expect(failure(page)).toHaveCount(0);
        await expect(cancel(page)).toHaveCount(0);
      } else {
        await expectReportRejected(page);
        if (c.error) {
          await expect(failure(page)).toContainText(c.error);
        }
      }
      // Attachments stay downloadable in every mode.
      await expect(page.getByRole('link', { name: new RegExp(`^${attachment.filename.replace(/\./g, '\\.')}`) })).toBeVisible();
      await expect(page.locator('.msg-detail-header')).toBeVisible();
    });
  }

  test('valid report shows exactly the record fields, as text', async ({ page, request }) => {
    await openDmarc(page, request, [report('valid-syntax')]);
    const rows = dataRows(page);
    await expect(rows).toHaveCount(3);
    const cells = await rows.evaluateAll(trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent)));
    expect(cells).toEqual([
      ['2001:db8::1', '9007199254740991', 'quarantine', 'fail', 'pass', '\u2014', '\u2014'],
      ['198.51.100.7', '0', 'none', 'pass', 'pass', '\u2014', '\u2014'],
      ['::ffff:192.0.2.128', '7', 'reject', 'fail', 'fail', '\u2014', '\u2014'],
    ]);
    // CDATA markup in an ignored element never became DOM or text.
    await expect(frame(page, DMARC).getByText('alert(1)')).toHaveCount(0);
  });

  test('a non-report attachment beside the ZIP report is ignored', async ({ page, request }) => {
    await openDmarc(page, request, [
      { bytes: 'just notes', filename: 'notes.txt', content_type: 'text/plain' },
      report('valid'),
    ]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('a ZIP recognised only by content type is parsed', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'valid.zip', filename: 'report', content_type: 'application/x-zip-compressed' }]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('a ZIP recognised only by its signature is parsed', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'valid.zip', filename: 'report.dat', content_type: 'application/octet-stream' }]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('a signature-only candidate with malformed data fails rather than being ignored', async ({ page, request }) => {
    await openDmarc(page, request, [
      { file: 'malformed-zip.zip', filename: 'blob.dat', content_type: 'application/octet-stream' },
      report('valid'),
    ]);
    await expectReportRejected(page);
  });

  test('two ZIP attachments fail as more than one report attachment', async ({ page, request }) => {
    await openDmarc(page, request, [report('valid'), { file: 'valid.zip', filename: 'second.ZIP', content_type: 'application/octet-stream' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText(AMBIGUOUS);
  });

  test('no report attachment fails', async ({ page, request }) => {
    await openDmarc(page, request, [{ bytes: 'not an archive', filename: 'report.txt', content_type: 'text/plain' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('no DMARC report attachment (ZIP, GZIP or XML)');
  });

  // ---- record/auth_results ----

  const cellsOf = (page: Page) =>
    dataRows(page).evaluateAll(trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent)));
  const GOOGLE_ROWS = [
    ['46.246.30.165', '1', 'none', 'pass', 'pass', 'pass staldal.nu selector mail2026', 'pass staldal.nu'],
    ['2a00:1a28:1410:5::11d3', '1', 'none', 'pass', 'pass', 'pass staldal.nu selector mail2026', 'pass staldal.nu'],
  ];

  for (const [format, attachment] of [
    ['ZIP', report('auth-google')], ['GZIP', gzReport('gz-auth-google')], ['plain XML', xmlReport('xml-auth-google')],
  ] as [string, Attachment][]) {
    test(`Google-shaped ${format} report shows policy and raw authentication results, labelled apart`, async ({ page, request }) => {
      await openDmarc(page, request, [attachment]);
      await expect(dataRows(page)).toHaveCount(2);
      expect(await cellsOf(page)).toEqual(GOOGLE_ROWS);
      await expect(frame(page, DMARC).locator('th')).toHaveText([
        'Source IP', 'Messages', 'Disposition', 'Policy SPF', 'Policy DKIM', 'DKIM authentication', 'SPF authentication',
      ]);
      await expect(frame(page, DMARC).getByText(/were not verified here, and say nothing about this message/)).toBeVisible();
    });
  }

  test('several raw results per record keep report order, as text, beside a record without auth_results', async ({ page, request }) => {
    await openDmarc(page, request, [xmlReport('xml-auth-mixed')]);
    await expect(dataRows(page)).toHaveCount(2);
    const lines = await dataRows(page).evaluateAll(trs => trs.map(tr =>
      [...tr.querySelectorAll('td')].slice(3).map(td => td.querySelectorAll('div').length
        ? [...td.querySelectorAll('div')].map(d => d.textContent) : td.textContent)));
    expect(lines).toEqual([
      ['fail', 'pass', [
        'fail signer.example selector old (<img src=x onerror=alert(1)>)', 'pass example.com selector new', 'temperror legacy.example',
      ], ['softfail bounce.example scope mfrom', 'permerror mx.example scope helo']],
      ['pass', 'pass', '\u2014', '\u2014'],
    ]);
    // The human_result markup stayed text.
    await expect(frame(page, DMARC).locator('img')).toHaveCount(0);
  });

  // ---- plain XML attachments ----

  test('plain XML report shows the record fields, as text, beside an ignored attachment', async ({ page, request }) => {
    await openDmarc(page, request, [
      { bytes: 'just notes', filename: 'notes.txt', content_type: 'text/plain' },
      xmlReport('xml-syntax'),
    ]);
    const rows = dataRows(page);
    await expect(rows).toHaveCount(2);
    const cells = await rows.evaluateAll(trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent)));
    expect(cells).toEqual([
      ['2001:db8::1', '42', 'reject', 'pass', 'fail', '\u2014', '\u2014'],
      ['198.51.100.7', '0', 'none', 'pass', 'pass', '\u2014', '\u2014'],
    ]);
    await expect(frame(page, DMARC).getByText('alert(1)')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /^notes\.txt/ })).toBeVisible();
  });

  test('plain XML recognised only by content type, with parameters and case, is parsed', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'xml-valid.xml', filename: 'report', content_type: 'Text/XML; charset=UTF-8' }]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('plain XML recognised only by its .XML name is parsed', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'xml-valid.xml', filename: 'REPORT.XML', content_type: 'application/octet-stream' }]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('plain XML of exactly 8 MiB renders', async ({ page, request }) => {
    const body = paddedReport(8 * MIB);
    expect(body.length).toBe(8 * MIB);
    await openDmarc(page, request, [{ bytes: body, filename: 'report.xml', content_type: 'application/xml' }]);
    await expect(dataRows(page)).toHaveCount(1, { timeout: 15000 });
    await expect(failure(page)).toHaveCount(0);
  });

  test('plain XML of 8 MiB + 1 byte fails on size', async ({ page, request }) => {
    await openDmarc(page, request, [{ bytes: paddedReport(8 * MIB + 1), filename: 'report.xml', content_type: 'application/xml' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('larger than 8388608 bytes');
  });

  test('a ZIP and a plain XML report together fail as ambiguous', async ({ page, request }) => {
    await openDmarc(page, request, [report('valid'), xmlReport('xml-valid')]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText(AMBIGUOUS);
  });

  test('two plain XML reports fail as ambiguous', async ({ page, request }) => {
    await openDmarc(page, request, [xmlReport('xml-valid'), { file: 'xml-valid.xml', filename: 'other.xml', content_type: 'text/plain' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText(AMBIGUOUS);
  });

  test('a malformed ZIP named .xml fails as a ZIP rather than being read as XML', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'malformed-zip.zip', filename: 'report.xml', content_type: 'application/xml' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('Malformed ZIP');
  });

  // ---- GZIP attachments ----

  test('GZIP report shows the record fields, beside an ignored attachment', async ({ page, request }) => {
    await openDmarc(page, request, [
      { bytes: 'just notes', filename: 'notes.txt', content_type: 'text/plain' },
      { file: 'gz-headers.gz', filename: 'google.com!example.org!1766275200!1766361599.xml.gz', content_type: 'application/gzip' },
    ]);
    const rows = dataRows(page);
    await expect(rows).toHaveCount(2);
    const cells = await rows.evaluateAll(trs => trs.map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent)));
    expect(cells).toEqual([
      ['192.0.2.1', '42', 'reject', 'pass', 'fail', '\u2014', '\u2014'],
      ['2001:db8::2', '5', 'reject', 'pass', 'fail', '\u2014', '\u2014'],
    ]);
  });

  for (const [how, filename, content_type] of [
    ['only by application/x-gzip', 'report', 'application/x-gzip'],
    ['only by application/gzip with parameters', 'report', 'Application/GZIP; name="r"'],
    ['only by its .GZIP name', 'REPORT.GZIP', 'application/octet-stream'],
    ['only by its signature', 'report.dat', 'application/octet-stream'],
    ['by its signature despite an XML name and type', 'report.xml', 'application/xml'],
    ['by its signature despite a ZIP name and type', 'report.zip', 'application/zip'],
  ]) {
    test(`a GZIP report recognised ${how} is decompressed`, async ({ page, request }) => {
      await openDmarc(page, request, [{ file: 'gz-valid.gz', filename, content_type }]);
      await expect(dataRows(page)).toHaveCount(1);
      await expect(failure(page)).toHaveCount(0);
    });
  }

  test('a ZIP named and typed as GZIP is read as the ZIP its signature says', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'valid.zip', filename: 'report.xml.gz', content_type: 'application/gzip' }]);
    await expect(dataRows(page)).toHaveCount(1);
  });

  test('a malformed GZIP named .xml fails as GZIP rather than being read as XML', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'gz-truncated-header.gz', filename: 'report.xml', content_type: 'application/xml' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('Malformed GZIP');
  });

  test('a plain XML body with a GZIP name fails as GZIP rather than being read as XML', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'xml-valid.xml', filename: 'report.xml.gz', content_type: 'application/xml' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('Malformed GZIP: no GZIP signature');
  });

  test('without a signature, a ZIP hint beats a GZIP hint', async ({ page, request }) => {
    await openDmarc(page, request, [{ file: 'xml-valid.xml', filename: 'report.xml.gz', content_type: 'application/zip' }]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText('Malformed ZIP');
  });

  for (const [what, attachments] of [
    ['a GZIP and a ZIP report', [gzReport('gz-valid'), report('valid')]],
    ['a GZIP and a plain XML report', [xmlReport('xml-valid'), gzReport('gz-valid')]],
    ['two GZIP reports', [gzReport('gz-valid'), { file: 'gz-valid.gz', filename: 'other.bin', content_type: 'application/octet-stream' }]],
    ['a valid GZIP beside a malformed one', [gzReport('gz-valid'), { file: 'gz-crc.gz', filename: 'second.gz', content_type: 'application/gzip' }]],
  ] as [string, Attachment[]][]) {
    test(`${what} together fail as ambiguous`, async ({ page, request }) => {
      await openDmarc(page, request, attachments);
      await expectReportRejected(page);
      await expect(failure(page)).toContainText(AMBIGUOUS);
    });
  }

  test('a ZIP, a GZIP and a plain XML report together fail as ambiguous', async ({ page, request }) => {
    await openDmarc(page, request, [report('valid'), gzReport('gz-valid'), xmlReport('xml-valid')]);
    await expectReportRejected(page);
    await expect(failure(page)).toContainText(`${AMBIGUOUS}: 3`);
  });
});
