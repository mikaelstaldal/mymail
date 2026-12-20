// Covers util/renderer.ts — the host half of the browser-renderer protocol
// (spec/features/browser-renderers.md): input acquisition and its exact byte
// accounting, the 30 s acquisition deadline, the protocol state machine with
// its stale/duplicate/oversize rules, the execution deadline, navigation
// teardown, the diagnostics budget, and the view-control, selector and filter
// editor decisions.
//
// It was factored out of BrowserRenderer.tsx so that everything except the
// real <iframe> runs here: startInvocation takes a FrameHost, and the fake
// one below plays the frame's bootstrap over a real node MessageChannel.
//
// Not asserted here: sandboxing, CSP, opaque origins, what a hostile renderer
// can reach, and real navigation — those need a browser and are e2e's
// (e2e/tests/browser-renderers.spec.ts). Component rendering is not tested.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireRendererInput, customStatus, DiagnosticsBudget, effectiveView, formForAction, frameUrl, INPUT_LIMIT,
  inputEnvelope, interpretFrameMessage, LOG_MAX_BYTES, LOG_MAX_ENTRIES, MESSAGE_LIMIT, originalView, reapplyBlocked,
  rendererFilterError, rendererFilterNote, selectorOptions, showSelector, startInvocation, truncateUtf8, utf8Size,
  viewOptions,
} from '../static/util/renderer.js';

const renderer = {id: 'dmarc', name: 'DMARC report', revision: 'r1', protocol: 1, available: true, permissions: {raw: false}};
const message = {id: 1, body_text: '', body_html: null, attachments: [{id: 7, filename: 'a', content_type: 'text/plain', size: 0}]};
const signal = () => new AbortController().signal;
const noPreflight = {preflight: false};

/** A Response whose body has no Content-Length, delivered in chunks. */
function streamed(...chunks) {
  return new Response(new ReadableStream({
    start(controller) { for (const c of chunks) controller.enqueue(c); controller.close(); },
  }));
}

/** A fetch that never answers until aborted, the way a real fetch honours its signal. */
const hanging = (_path, {signal}) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), {once: true});
});

// ── Input acquisition ──

test('counts actual attachment bytes when there is no Content-Length', async () => {
  const half = new Uint8Array(INPUT_LIMIT / 2);
  const fetch = async () => streamed(half, half, new Uint8Array(1));
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch}), /exceeds 16 MiB/);
});

test('does not trust a small Content-Length: the bytes read are what count', async () => {
  const fetch = async () => {
    const response = streamed(new Uint8Array(INPUT_LIMIT), new Uint8Array(1));
    return new Proxy(response, {get: (t, k) => k === 'headers' ? new Headers({'Content-Length': '1'}) : t[k]});
  };
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch}), /exceeds 16 MiB/);
});

test('rejects a declared Content-Length over budget without reading it', async () => {
  let cancelled = false;
  const fetch = async () => new Response(new ReadableStream({pull() { return new Promise(() => {}); }, cancel() { cancelled = true; }}),
    {headers: {'Content-Length': String(INPUT_LIMIT + 1)}});
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch}), /exceeds 16 MiB/);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(cancelled, true);
});

test('accepts exactly 16 MiB, counting metadata and descriptors as JSON and bodies as UTF-8', async () => {
  const msg = {...message, subject: 'Rapport é', body_text: 'héllo', body_html: '<p>ü</p>'};
  const {remaining} = inputEnvelope(msg);
  const metadata = {id: 1, message_id: null, subject: 'Rapport é', from_addr: null, to_addr: null, cc_addr: null,
    date: null, warnings: null, sender_authentication: null};
  const expected = INPUT_LIMIT - utf8Size(JSON.stringify(metadata)) - utf8Size(JSON.stringify(msg.attachments))
    - utf8Size('héllo') - utf8Size('<p>ü</p>');
  assert.equal(remaining, expected);
  const exact = async () => streamed(new Uint8Array(remaining - 1), new Uint8Array(1));
  const input = await acquireRendererInput(msg, renderer, signal(), {...noPreflight, fetch: exact});
  assert.equal(input.attachments[0].data.byteLength, remaining);
  const over = async () => streamed(new Uint8Array(remaining), new Uint8Array(1));
  await assert.rejects(acquireRendererInput(msg, renderer, signal(), {...noPreflight, fetch: over}), /exceeds/);
});

test('rejects bodies that alone exceed the limit before any download', async () => {
  let fetched = false;
  const fetch = async () => { fetched = true; return new Response(''); };
  const msg = {...message, body_text: 'x'.repeat(INPUT_LIMIT)};
  await assert.rejects(acquireRendererInput(msg, renderer, signal(), {fetch}), /exceeds/);
  assert.equal(fetched, false);
});

test('raw counts against the same budget as attachments', async () => {
  const raw = {...renderer, permissions: {raw: true}};
  const {remaining} = inputEnvelope(message);
  const fetch = async path => path.endsWith('/raw') ? streamed(new Uint8Array(2)) : streamed(new Uint8Array(remaining - 1));
  await assert.rejects(acquireRendererInput(message, raw, signal(), {...noPreflight, fetch}), /exceeds/);
});

test('transfers all attachment bytes; raw only with the permission', async () => {
  const paths = [];
  const fetch = async (path, init) => { paths.push(`${init.method ?? 'GET'} ${path}`); return new Response(new Uint8Array([1, 2, 3])); };
  const input = await acquireRendererInput(message, renderer, signal(), {fetch});
  assert.deepEqual([...new Uint8Array(input.attachments[0].data)], [1, 2, 3]);
  assert.deepEqual(Object.keys(input.attachments[0]).sort(), ['content_type', 'data', 'filename', 'id', 'size']);
  assert.equal('raw' in input, false);
  assert.deepEqual(paths, ['HEAD renderers/dmarc/r1/frame.html', 'GET api/v1/attachments/7']);
  paths.length = 0;
  const withRaw = await acquireRendererInput(message, {...renderer, permissions: {raw: true}}, signal(), {...noPreflight, fetch});
  assert.equal(withRaw.raw.byteLength, 3);
  assert.deepEqual(paths, ['GET api/v1/attachments/7', 'GET api/v1/messages/1/raw']);
});

test('supplies exactly the contract metadata, not other MessageDetail fields', async () => {
  const msg = {...message, attachments: [], subject: 's', folder_id: 1, renderer_id: 'dmarc', raw_size: 9};
  const input = await acquireRendererInput(msg, renderer, signal(), noPreflight);
  assert.deepEqual(Object.keys(input.metadata),
    ['id', 'message_id', 'subject', 'from_addr', 'to_addr', 'cc_addr', 'date', 'warnings', 'sender_authentication']);
  assert.deepEqual(Object.keys(input), ['metadata', 'body_text', 'body_html', 'attachments']);
});

test('a missing frame (stale revision after a restart) fails before downloading', async () => {
  const paths = [];
  const fetch = async (path) => { paths.push(path); return new Response('', {status: 404}); };
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {fetch}), /code not found/);
  assert.deepEqual(paths, ['renderers/dmarc/r1/frame.html']);
});

test('frame URL is versioned by revision and encoded', () => {
  assert.equal(frameUrl({...renderer, revision: '2026-12-20.1'}), 'renderers/dmarc/2026-12-20.1/frame.html');
});

test('acquisition has a wall-clock deadline that aborts the outstanding download', async () => {
  let aborted = false;
  const fetch = (path, init) => { init.signal.addEventListener('abort', () => { aborted = true; }); return hanging(path, init); };
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch, deadlineMs: 20}),
    /not received within/);
  assert.equal(aborted, true);
});

test('the deadline also covers a stalled response body', async () => {
  let cancelled = false;
  const fetch = async () => new Response(new ReadableStream({pull() { return new Promise(() => {}); }, cancel() { cancelled = true; }}));
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch, deadlineMs: 20}),
    /not received within/);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(cancelled, true);
});

test('cancellation aborts reads through the invocation signal', async () => {
  const controller = new AbortController();
  const pending = acquireRendererInput(message, renderer, controller.signal, {...noPreflight, fetch: hanging});
  controller.abort(new DOMException('gone', 'AbortError'));
  await assert.rejects(pending, {name: 'AbortError'});
});

test('rejects malformed descriptors before fetching', async () => {
  await assert.rejects(acquireRendererInput({...message, attachments: [{id: '../raw'}]}, renderer, signal()), /Malformed attachment/);
});

test('a failed download fails acquisition', async () => {
  const fetch = async () => new Response('nope', {status: 500});
  await assert.rejects(acquireRendererInput(message, renderer, signal(), {...noPreflight, fetch}), /HTTP 500/);
});

// ── Protocol messages ──

const inv = 'abc';

test('stale invocation messages are ignored in every state', () => {
  for (const state of ['waiting-ready', 'rendering', 'interactive']) {
    assert.deepEqual(interpretFrameMessage(state, inv, {type: 'complete', invocation: 'old'}), {kind: 'ignore'});
    assert.deepEqual(interpretFrameMessage(state, inv, {type: 'anything', invocation: 'old', huge: 'x'}), {kind: 'ignore'});
  }
  assert.deepEqual(interpretFrameMessage('terminal', inv, {type: 'ready', invocation: inv, protocol: 1}), {kind: 'ignore'});
});

test('lifecycle transitions: exactly one ready, then exactly one complete', () => {
  const ready = {type: 'ready', invocation: inv, protocol: 1};
  const complete = {type: 'complete', invocation: inv};
  assert.equal(interpretFrameMessage('waiting-ready', inv, ready).kind, 'ready');
  assert.equal(interpretFrameMessage('rendering', inv, ready).kind, 'violation');
  assert.equal(interpretFrameMessage('interactive', inv, ready).kind, 'violation');
  assert.equal(interpretFrameMessage('waiting-ready', inv, complete).kind, 'violation');
  assert.equal(interpretFrameMessage('rendering', inv, complete).kind, 'complete');
  assert.equal(interpretFrameMessage('interactive', inv, complete).kind, 'violation');
});

test('logs only in rendering and interactive; errors fail in any live state', () => {
  const log = {type: 'log', invocation: inv, level: 'warn', text: 't'};
  assert.equal(interpretFrameMessage('waiting-ready', inv, log).kind, 'violation');
  assert.deepEqual(interpretFrameMessage('rendering', inv, log), {kind: 'log', level: 'warn', text: 't'});
  assert.equal(interpretFrameMessage('interactive', inv, log).kind, 'log');
  for (const state of ['waiting-ready', 'rendering', 'interactive']) {
    assert.deepEqual(interpretFrameMessage(state, inv, {type: 'error', invocation: inv, text: 'boom'}), {kind: 'error', text: 'boom'});
  }
});

test('rejects invalid types, fields, levels, versions and transferred ports', () => {
  const bad = [
    'ready', null, [], {type: 'ready', protocol: 1},
    {type: 'ready', invocation: inv, protocol: 2},
    {type: 'ready', invocation: inv},
    {type: 'ready', invocation: inv, protocol: 1, extra: true},
    {type: 'input', invocation: inv, protocol: 1, input: {}},
    {type: 'fetch', invocation: inv},
    {type: 'log', invocation: inv, level: 'debug', text: 't'},
    {type: 'log', invocation: inv, level: 'info', text: 3},
    {type: 'error', invocation: inv},
    {type: 'toString', invocation: inv},
  ];
  for (const data of bad) assert.equal(interpretFrameMessage('rendering', inv, data).kind, 'violation', JSON.stringify(data));
  assert.equal(interpretFrameMessage('rendering', inv, {type: 'complete', invocation: inv}, [{}]).kind, 'violation');
});

test('a message over 1 MiB is a violation; one at the limit is not', () => {
  const overhead = utf8Size(JSON.stringify({type: 'log', invocation: inv, level: 'info', text: ''}));
  const at = {type: 'log', invocation: inv, level: 'info', text: 'x'.repeat(MESSAGE_LIMIT - overhead)};
  assert.equal(interpretFrameMessage('rendering', inv, at).kind, 'log');
  assert.equal(interpretFrameMessage('rendering', inv, {...at, text: at.text + 'x'}).kind, 'violation');
});

// ── Diagnostics budget ──

test('diagnostics stop at 200 entries', () => {
  const budget = new DiagnosticsBudget();
  for (let i = 0; i < LOG_MAX_ENTRIES; i++) assert.equal(budget.accept('x'), true);
  assert.equal(budget.accept('x'), false);
});

test('diagnostics stop at 64 KiB of UTF-8, and drop every later entry', () => {
  const budget = new DiagnosticsBudget();
  assert.equal(budget.accept('é'.repeat(LOG_MAX_BYTES / 2 - 1)), true);
  assert.equal(budget.accept('abc'), false); // 2 + 3 bytes > remaining 2
  assert.equal(budget.accept('a'), false); // would fit, but the budget was reached
});

test('truncateUtf8 cuts on a code point boundary within the byte limit', () => {
  assert.equal(truncateUtf8('short', 10), 'short');
  const cut = truncateUtf8('😀😀😀😀', 10);
  assert.ok(utf8Size(cut) <= 10);
  assert.equal(cut, '😀…');
});

// ── Invocations over a real MessageChannel ──

/**
 * A fake frame. script(port, init) plays the bootstrap once init arrives;
 * loads lists the load events to fire after mount.
 */
function fakeHost({script = () => {}, loads = 1, onMount} = {}) {
  const host = {mounted: 0, removed: 0, src: null, init: null};
  host.mount = (src, _title, onLoad) => {
    host.mounted++;
    host.src = src;
    onMount?.();
    for (let i = 0; i < loads; i++) setTimeout(onLoad, 5 * (i + 1));
    return {
      post(message, transfer) {
        host.init = message;
        const port = transfer[0];
        script(port, message);
      },
      remove() { host.removed++; },
    };
  };
  return host;
}

function run(host, options = {}, msg = message, r = renderer) {
  const events = [];
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const invocation = startInvocation(msg, r, host, {
    onDiagnostic: (level, text) => events.push(['log', level, text]),
    onComplete: () => { events.push(['complete']); if (options.untilComplete) resolveDone(); },
    onFailure: text => { events.push(['failure', text]); resolveDone(); },
  }, {invocationId: inv, preflight: false, fetch: async () => new Response(new Uint8Array([9])), ...options});
  return {invocation, events, done};
}

const bootstrap = (onInput = (port, data) => port.postMessage({type: 'complete', invocation: data.invocation})) => (port, init) => {
  port.onmessage = ({data}) => onInput(port, data);
  port.postMessage({type: 'ready', invocation: init.invocation, protocol: 1});
};

test('happy path: init after load, input transferred once, complete reaches interactive', async () => {
  let received;
  const host = fakeHost({script: bootstrap((port, data) => {
    received = data;
    port.postMessage({type: 'log', invocation: inv, level: 'info', text: 'rendered'});
    port.postMessage({type: 'complete', invocation: inv});
  })});
  const {invocation, events, done} = run(host, {untilComplete: true});
  await done;
  assert.deepEqual(host.init, {type: 'init', invocation: inv, protocol: 1});
  assert.equal(host.src, 'renderers/dmarc/r1/frame.html');
  assert.equal(received.type, 'input');
  assert.equal(received.protocol, 1);
  assert.deepEqual([...new Uint8Array(received.input.attachments[0].data)], [9]);
  assert.deepEqual(events, [['log', 'info', 'rendered'], ['complete']]);
  assert.equal(invocation.state, 'interactive');
  invocation.cancel();
  assert.equal(invocation.state, 'terminal');
  assert.equal(host.removed, 1);
});

test('the frame is not created until input is acquired', async () => {
  const host = fakeHost();
  const {invocation} = run(host, {fetch: hanging});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(host.mounted, 0);
  assert.equal(invocation.state, 'acquiring');
  invocation.cancel();
});

test('acquisition timeout falls back without creating a frame', async () => {
  const host = fakeHost();
  const {events, done} = run(host, {fetch: hanging, deadlineMs: 20});
  await done;
  assert.match(events[0][1], /not received within/);
  assert.equal(host.mounted, 0);
});

test('a missing load or ready times out from frame creation', async () => {
  const host = fakeHost({loads: 0});
  const {events, done, invocation} = run(host, {executionDeadlineMs: 30});
  await done;
  assert.match(events[0][1], /did not finish within/);
  assert.equal(invocation.state, 'terminal');
  assert.equal(host.removed, 1);
});

test('a silent renderer after ready times out too', async () => {
  const host = fakeHost({script: bootstrap(() => {})});
  const {events, done} = run(host, {executionDeadlineMs: 50});
  await done;
  assert.match(events.at(-1)[1], /did not finish/);
});

test('a second load (navigation) tears down without sending init again', async () => {
  let inits = 0;
  const host = fakeHost({loads: 2, script: () => { inits++; }});
  const {events, done} = run(host);
  await done;
  assert.equal(inits, 1);
  assert.match(events[0][1], /navigated away/);
  assert.equal(host.removed, 1);
});

test('navigation after completion still falls back', async () => {
  const host = fakeHost({loads: 2, script: bootstrap()});
  const {events, done} = run(host);
  await done;
  assert.deepEqual(events.map(e => e[0]), ['complete', 'failure']);
  assert.match(events[1][1], /navigated away/);
});

test('duplicate ready is a violation and input is sent only once', async () => {
  let inputs = 0;
  const host = fakeHost({script: (port, init) => {
    port.onmessage = () => { inputs++; port.postMessage({type: 'ready', invocation: init.invocation, protocol: 1}); };
    port.postMessage({type: 'ready', invocation: init.invocation, protocol: 1});
  }});
  const {events, done} = run(host);
  await done;
  assert.equal(inputs, 1);
  assert.match(events[0][1], /duplicate ready/);
});

test('a duplicate complete is a violation', async () => {
  const host = fakeHost({script: bootstrap((port) => {
    port.postMessage({type: 'complete', invocation: inv});
    port.postMessage({type: 'complete', invocation: inv});
  })});
  const {events, done} = run(host);
  await done;
  assert.deepEqual(events.map(e => e[0]), ['complete', 'failure']);
});

test('stale messages on the port do not advance or fail the invocation', async () => {
  const host = fakeHost({script: (port, init) => {
    port.onmessage = () => {
      port.postMessage({type: 'complete', invocation: 'spoofed'});
      port.postMessage({type: 'error', invocation: 'spoofed', text: 'x'});
      port.postMessage({type: 'complete', invocation: init.invocation});
    };
    port.postMessage({type: 'ready', invocation: 'spoofed', protocol: 1});
    port.postMessage({type: 'ready', invocation: init.invocation, protocol: 1});
  }});
  const {events, done, invocation} = run(host, {untilComplete: true});
  await done;
  assert.deepEqual(events, [['complete']]);
  invocation.cancel();
});

test('an error after completion still triggers fallback, with its text in diagnostics', async () => {
  const host = fakeHost({script: bootstrap((port) => {
    port.postMessage({type: 'complete', invocation: inv});
    port.postMessage({type: 'error', invocation: inv, text: 'click handler failed'});
  })});
  const {events, done, invocation} = run(host);
  await done;
  assert.deepEqual(events, [['complete'], ['log', 'error', 'click handler failed'], ['failure', 'Renderer failed: click handler failed']]);
  assert.equal(invocation.state, 'terminal');
});

test('nothing after terminal has any effect', async () => {
  let port2;
  const host = fakeHost({script: bootstrap((port) => {
    port2 = port;
    port.postMessage({type: 'error', invocation: inv, text: 'first'});
  })});
  const {events, done} = run(host);
  await done;
  port2.postMessage({type: 'complete', invocation: inv});
  await new Promise(r => setTimeout(r, 10));
  assert.equal(events.filter(e => e[0] === 'failure').length, 1);
  assert.equal(events.some(e => e[0] === 'complete'), false);
});

test('logs over budget are dropped without failing the invocation', async () => {
  const host = fakeHost({script: bootstrap((port) => {
    for (let i = 0; i < LOG_MAX_ENTRIES + 5; i++) port.postMessage({type: 'log', invocation: inv, level: 'info', text: String(i)});
    port.postMessage({type: 'complete', invocation: inv});
  })});
  const {events, done, invocation} = run(host, {untilComplete: true});
  await done;
  assert.equal(events.filter(e => e[0] === 'log').length, LOG_MAX_ENTRIES);
  assert.equal(invocation.state, 'interactive');
  invocation.cancel();
});

test('an oversized message from the frame fails the invocation', async () => {
  const host = fakeHost({script: bootstrap((port) => {
    port.postMessage({type: 'log', invocation: inv, level: 'info', text: 'x'.repeat(MESSAGE_LIMIT)});
  })});
  const {events, done} = run(host);
  await done;
  assert.match(events[0][1], /oversized/);
});

test('cancel during rendering tears down silently', async () => {
  let cancelMe;
  const host = fakeHost({script: bootstrap(() => cancelMe())});
  const {events, invocation} = run(host);
  await new Promise(r => { cancelMe = r; });
  invocation.cancel();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(events, []);
  assert.equal(host.removed, 1);
});

test('an unavailable renderer never mounts a frame', async () => {
  const host = fakeHost();
  const {events, done} = run(host, {}, message, {...renderer, protocol: 2});
  await done;
  assert.equal(host.mounted, 0);
  assert.match(events[0][1], /unavailable/);
});

test('failure explanations are bounded', async () => {
  const host = fakeHost({script: bootstrap((port) => port.postMessage({type: 'error', invocation: inv, text: 'e'.repeat(100000)}))});
  const {events, done} = run(host);
  await done;
  assert.ok(utf8Size(events.at(-1)[1]) <= 1024);
});

// ── View control, selector and filter editor ──

const registry = [renderer, {...renderer, id: 'old', name: 'Old', protocol: 2, available: false}];

test('custom status covers selection, eligibility, loading, failure, missing and unavailable', () => {
  assert.equal(customStatus(null, true, registry, null).kind, 'none');
  assert.equal(customStatus('dmarc', false, registry, null).kind, 'ineligible');
  assert.equal(customStatus('dmarc', false, registry, null).retry, false);
  assert.equal(customStatus('dmarc', true, null, null).kind, 'loading');
  assert.deepEqual(customStatus('dmarc', true, registry, 'timed out'), {kind: 'failed', label: 'DMARC report', explanation: 'timed out', retry: true});
  assert.deepEqual(customStatus('gone', true, registry, null).label, 'gone');
  assert.equal(customStatus('gone', true, registry, null).kind, 'unregistered');
  assert.equal(customStatus('old', true, registry, null).kind, 'unavailable');
  assert.equal(customStatus('dmarc', true, registry, null).kind, 'runnable');
});

test('view options: one per available mode, custom labelled by name and disabled when it cannot run', () => {
  const run_ = customStatus('dmarc', true, registry, null);
  assert.deepEqual(viewOptions('<p>', 'x', run_).map(o => o.mode), ['html', 'text', 'custom']);
  assert.deepEqual(viewOptions('<p>', '', run_).map(o => o.mode), ['html', 'custom']);
  assert.deepEqual(viewOptions('', '', run_).map(o => o.mode), ['text', 'custom']);
  assert.deepEqual(viewOptions('', '', customStatus(null, true, registry, null)).map(o => o.mode), ['text']);
  assert.deepEqual(viewOptions('<p>', '', run_).at(-1), {mode: 'custom', label: 'DMARC report', disabled: false});
  assert.deepEqual(viewOptions('<p>', '', customStatus('gone', true, registry, null)).at(-1),
    {mode: 'custom', label: 'gone (unavailable)', disabled: true});
  assert.equal(viewOptions('<p>', '', customStatus('dmarc', true, registry, 'x')).at(-1).disabled, true);
});

test('effective view: custom by default when runnable, otherwise the original', () => {
  const opts = s => viewOptions('<p>', 'x', s);
  const runnable = customStatus('dmarc', true, registry, null);
  const failed = customStatus('dmarc', true, registry, 'boom');
  assert.equal(effectiveView('custom', opts(runnable), runnable, 'text'), 'custom');
  assert.equal(effectiveView('custom', opts(failed), failed, 'text'), 'text');
  assert.equal(effectiveView('html', opts(runnable), runnable, 'text'), 'html');
  const none = customStatus(null, true, registry, null);
  assert.equal(effectiveView('html', viewOptions('', 'x', none), none, 'text'), 'text');
});

test('original view follows the stored preference only when both bodies exist', () => {
  assert.equal(originalView('<p>', 'x', 'text'), 'text');
  assert.equal(originalView('<p>', 'x', null), 'html');
  assert.equal(originalView('<p>', '', 'text'), 'html');
  assert.equal(originalView('', 'x', 'html'), 'text');
  assert.equal(originalView('', '', 'html'), 'text');
});

test('selector keeps None enabled and preserves an unavailable selection', () => {
  assert.deepEqual(selectorOptions('gone', true, registry), [
    {value: '', label: 'None', disabled: false},
    {value: 'gone', label: 'gone (unavailable)', disabled: true},
    {value: 'dmarc', label: 'DMARC report', disabled: false},
    {value: 'old', label: 'Old (unavailable)', disabled: true},
  ]);
  const ineligible = selectorOptions('dmarc', false, registry);
  assert.equal(ineligible[0].disabled, false);
  assert.ok(ineligible.slice(1).every(o => o.disabled));
  assert.equal(ineligible.find(o => o.value === 'dmarc').label, 'DMARC report (unavailable)');
  assert.equal(showSelector(null, []), false);
  assert.equal(showSelector('gone', []), true);
  assert.equal(showSelector(null, registry), true);
});

test('choosing Use custom renderer unchecks Stop and picks a renderer; leaving it restores Stop', () => {
  const form = {action: 'move', renderer_id: null, folder_id: 100, stop: true};
  const toRenderer = formForAction(form, 'use_renderer', 100, registry);
  assert.deepEqual(toRenderer, {action: 'use_renderer', renderer_id: 'dmarc', folder_id: null, stop: false});
  assert.deepEqual(formForAction(toRenderer, 'move', 100, registry), {action: 'move', renderer_id: null, folder_id: 100, stop: true});
  assert.equal(formForAction({...form, stop: false}, 'trash', null, registry).stop, false);
});

test('filter validation and list warning for a missing registration', () => {
  assert.match(rendererFilterError('use_renderer', null, registry), /Select a renderer/);
  assert.match(rendererFilterError('use_renderer', 'gone', registry), /not registered/);
  assert.equal(rendererFilterError('use_renderer', 'dmarc', registry), null);
  assert.equal(rendererFilterError('move', null, registry), null);
  assert.deepEqual(rendererFilterNote('dmarc', registry), {text: ' (DMARC report)', missing: false});
  assert.deepEqual(rendererFilterNote('gone', registry), {text: ' (renderer “gone” not registered)', missing: true});
  assert.equal(rendererFilterNote('gone', null).missing, false);
  assert.equal(rendererFilterNote('old', registry).text, ' (Old, unavailable)');
});

test('reapply is blocked for Drafts and Scheduled selections', () => {
  assert.equal(reapplyBlocked([{folder_id: 1}, {folder_id: 100}]), false);
  assert.equal(reapplyBlocked([{folder_id: 1}, {folder_id: 3}]), true);
  assert.equal(reapplyBlocked([{folder_id: 5}]), true);
});
