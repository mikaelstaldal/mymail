// Protocol tests for the frame bootstrap (../bootstrap.js), run by
// TestBootstrapProtocol in bootstrap_test.go with `node --test`.
//
// The bootstrap runs against a minimal fake frame: a real EventTarget as the
// window, a fake parent, a fake DOM with a MutationObserver, and a real
// MessageChannel. The parent side of each test plays the host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../bootstrap.js', import.meta.url), 'utf8');

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.id = '';
    this.inner = '';
    this.observers = [];
  }
  get outerHTML() {
    return `<${this.tag} id="${this.id}">${this.inner}</${this.tag}>`;
  }
  set textContent(v) {
    this.inner = String(v);
    for (const o of this.observers) queueMicrotask(() => o.callback([]));
  }
}

class FakeMutationObserver {
  constructor(callback) { this.callback = callback; }
  observe(target) { target.observers.push(this); }
  disconnect() { this.disconnected = true; }
}

// makeFrame loads the bootstrap, then the renderer (a function receiving
// the window), as the frame document would.
function makeFrame(renderer) {
  const parent = {};
  const win = new EventTarget();
  const body = { children: [], appendChild(c) { this.children.push(c); return c; } };
  win.parent = parent;
  win.setTimeout = setTimeout;
  win.MutationObserver = FakeMutationObserver;
  const document = { body, createElement: (tag) => new FakeElement(tag) };
  new Function('window', 'document', 'EventTarget', 'MessagePort', 'Element', source)(
    win, document, EventTarget, MessagePort, FakeElement);
  if (renderer) renderer(win);
  return { win, parent, body };
}

function messageEvent(data, source, ports = []) {
  const e = new Event('message');
  Object.defineProperties(e, { data: { value: data }, source: { value: source }, ports: { value: ports } });
  return e;
}

function errorEvent(error) {
  const e = new Event('error');
  Object.defineProperties(e, { error: { value: error }, message: { value: String(error) } });
  return e;
}

const tick = () => new Promise((r) => setTimeout(r, 5));

async function until(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await tick();
  }
  assert.fail('timed out waiting for ' + what);
}

// connect performs the host's side of the bootstrap and returns the
// messages received on port1.
async function connect(frame, invocation = 'inv-1') {
  const channel = new MessageChannel();
  const received = [];
  channel.port1.onmessage = (e) => received.push(e.data);
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation, protocol: 1 }, frame.parent, [channel.port2]));
  await until(() => received.length > 0, 'first message');
  return { port: channel.port1, received, invocation };
}

function input(extra = {}) {
  return {
    metadata: { id: 1, subject: 'Hi' },
    body_text: 'text',
    body_html: null,
    attachments: [{ id: 7, filename: 'a.zip', content_type: 'application/zip', size: 3, data: new Uint8Array([1, 2, 3]).buffer }],
    ...extra,
  };
}

function sendInput(conn, extra = {}, override = {}) {
  conn.port.postMessage({ type: 'input', invocation: conn.invocation, protocol: 1, input: input(extra), ...override });
}

const close = (conn) => conn.port.close();

test('init is accepted only from the parent, once, and hidden from renderer code', async () => {
  let rendererSaw = 0;
  const frame = makeFrame((win) => {
    win.renderMessage = () => {};
    win.addEventListener('message', () => rendererSaw++);
  });
  const stray = new MessageChannel();
  const strayReceived = [];
  stray.port1.onmessage = (e) => strayReceived.push(e.data);
  // Not from the parent: ignored (and visible to the renderer, which is its business).
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation: 'x', protocol: 1 }, {}, [stray.port2]));
  // From the parent but malformed: ignored.
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation: 'x', protocol: 2 }, frame.parent, [stray.port2]));
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation: '', protocol: 1 }, frame.parent, [stray.port2]));
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation: 'x', protocol: 1 }, frame.parent, []));
  await tick();
  assert.deepEqual(strayReceived, []);
  assert.equal(rendererSaw, 1);

  const conn = await connect(frame);
  assert.deepEqual(conn.received, [{ type: 'ready', invocation: 'inv-1', protocol: 1 }]);
  assert.equal(rendererSaw, 1, 'the renderer never sees the parent init');

  // A second init is ignored.
  const again = new MessageChannel();
  const againReceived = [];
  again.port1.onmessage = (e) => againReceived.push(e.data);
  frame.win.dispatchEvent(messageEvent({ type: 'init', invocation: 'inv-2', protocol: 1 }, frame.parent, [again.port2]));
  await tick();
  assert.deepEqual(againReceived, []);
  close(conn); stray.port1.close(); again.port1.close();
});

test('input runs renderMessage exactly once, then complete', async () => {
  const calls = [];
  const frame = makeFrame((win) => {
    win.renderMessage = async (inp, root, context) => {
      calls.push({ inp, root, context });
      root.textContent = 'rendered';
      context.log('info', 'hello');
    };
  });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.length >= 3, 'complete');
  assert.deepEqual(conn.received.slice(1), [
    { type: 'log', invocation: 'inv-1', level: 'info', text: 'hello' },
    { type: 'complete', invocation: 'inv-1' },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].root.id, 'renderer-root');
  assert.equal(frame.body.children[0], calls[0].root);
  assert.equal(calls[0].inp.attachments[0].data.byteLength, 3);
  assert.ok(Object.isFrozen(calls[0].context));
  close(conn);
});

test('raw input is accepted when present', async () => {
  let got;
  const frame = makeFrame((win) => { win.renderMessage = (inp) => { got = inp.raw; }; });
  const conn = await connect(frame);
  sendInput(conn, { raw: new ArrayBuffer(4) });
  await until(() => conn.received.length >= 2, 'complete');
  assert.equal(conn.received[1].type, 'complete');
  assert.equal(got.byteLength, 4);
  close(conn);
});

for (const [name, extra, override] of [
  ['wrong invocation', {}, { invocation: 'other' }],
  ['wrong protocol', {}, { protocol: 2 }],
  ['wrong type', {}, { type: 'render' }],
  ['extra field', {}, { command: 'delete' }],
  ['extra input field', { evil: 1 }, {}],
  ['bad attachment', { attachments: [{ id: 1 }] }, {}],
  ['raw not a buffer', { raw: 'text' }, {}],
  ['body not a string', { body_text: 5 }, {}],
]) {
  test(`invalid input is a protocol violation: ${name}`, async () => {
    let called = false;
    const frame = makeFrame((win) => { win.renderMessage = () => { called = true; }; });
    const conn = await connect(frame);
    sendInput(conn, extra, override);
    await until(() => conn.received.length >= 2, 'error');
    assert.equal(conn.received[1].type, 'error');
    assert.match(conn.received[1].text, /Protocol violation/);
    assert.equal(called, false);
    close(conn);
  });
}

test('a duplicate input is a protocol violation and ends the invocation', async () => {
  let calls = 0;
  const frame = makeFrame((win) => { win.renderMessage = () => { calls++; return new Promise(() => {}); }; });
  const conn = await connect(frame);
  sendInput(conn);
  sendInput(conn);
  await until(() => conn.received.length >= 2, 'error');
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(conn.received.map((m) => m.type), ['ready', 'error']);
  close(conn);
});

test('rejection, synchronous throw and non-Error reasons become error messages', async () => {
  for (const renderer of [
    () => Promise.reject(new TypeError('bad zip')),
    () => { throw new Error('boom'); },
    () => Promise.reject('plain string'),
  ]) {
    const frame = makeFrame((win) => { win.renderMessage = renderer; });
    const conn = await connect(frame);
    sendInput(conn);
    await until(() => conn.received.length >= 2, 'error');
    assert.equal(conn.received[1].type, 'error');
    assert.equal(conn.received[1].invocation, 'inv-1');
    assert.match(conn.received[1].text, /bad zip|boom|plain string/);
    // Terminal: nothing more is sent, even if the renderer keeps going.
    frame.win.dispatchEvent(errorEvent(new Error('later')));
    await tick();
    assert.equal(conn.received.length, 2);
    close(conn);
  }
});

test('missing entry point is reported instead of ready', async () => {
  const frame = makeFrame();
  const conn = await connect(frame);
  assert.equal(conn.received[0].type, 'error');
  assert.match(conn.received[0].text, /renderMessage/);
  close(conn);
});

test('an error while the scripts load is reported instead of ready', async () => {
  const frame = makeFrame((win) => {
    win.renderMessage = () => {};
    win.dispatchEvent(errorEvent(new SyntaxError('Unexpected token')));
  });
  const conn = await connect(frame);
  assert.deepEqual(conn.received.map((m) => m.type), ['error']);
  assert.match(conn.received[0].text, /Unexpected token/);
  close(conn);
});

test('errors after completion still fail the invocation', async () => {
  const frame = makeFrame((win) => { win.renderMessage = () => {}; });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.length >= 2, 'complete');
  const e = new Event('unhandledrejection');
  Object.defineProperty(e, 'reason', { value: new Error('click handler failed') });
  frame.win.dispatchEvent(e);
  await until(() => conn.received.length >= 3, 'error');
  assert.deepEqual(conn.received.map((m) => m.type), ['ready', 'complete', 'error']);
  close(conn);
});

test('output over 4 MiB fails at completion', async () => {
  const frame = makeFrame((win) => {
    win.renderMessage = (inp, root) => { root.textContent = 'x'.repeat(4 * 1024 * 1024); };
  });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.length >= 2, 'error');
  assert.equal(conn.received[1].type, 'error');
  assert.match(conn.received[1].text, /Output exceeds/);
  close(conn);
});

test('output just within 4 MiB completes; growing past it later fails', async () => {
  let root;
  const frame = makeFrame((win) => {
    win.renderMessage = (inp, r) => {
      root = r;
      // outerHTML is '<div id="renderer-root">' + inner + '</div>' = 30 bytes + inner.
      r.textContent = 'é'.repeat((4 * 1024 * 1024 - 30) / 2);
    };
  });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.length >= 2, 'complete');
  assert.equal(conn.received[1].type, 'complete');
  root.textContent = root.inner + 'x';
  await until(() => conn.received.length >= 3, 'error');
  assert.equal(conn.received[2].type, 'error');
  close(conn);
});

test('logs: levels are validated, text is bounded, budget drops later entries', async () => {
  const frame = makeFrame((win) => {
    win.renderMessage = (inp, root, context) => {
      assert.throws(() => context.log('debug', 'x'), TypeError);
      context.log('warn', 'y'.repeat(100000));
      for (let i = 0; i < 300; i++) context.log('error', 'e' + i);
    };
  });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.some((m) => m.type === 'complete'), 'complete');
  const logs = conn.received.filter((m) => m.type === 'log');
  assert.ok(Buffer.byteLength(logs[0].text) <= 16 * 1024);
  assert.equal(logs.length, 200);
  const bytes = logs.reduce((n, m) => n + Buffer.byteLength(m.text), 0);
  assert.ok(bytes <= 64 * 1024);
  close(conn);
});

test('the log byte budget is reached before the entry budget', async () => {
  const frame = makeFrame((win) => {
    win.renderMessage = (inp, root, context) => {
      for (let i = 0; i < 10; i++) context.log('info', 'z'.repeat(10000));
    };
  });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.some((m) => m.type === 'complete'), 'complete');
  assert.equal(conn.received.filter((m) => m.type === 'log').length, 6);
  close(conn);
});

test('error text is bounded in UTF-8 bytes', async () => {
  const frame = makeFrame((win) => { win.renderMessage = () => { throw new Error('ö'.repeat(50000)); }; });
  const conn = await connect(frame);
  sendInput(conn);
  await until(() => conn.received.length >= 2, 'error');
  assert.ok(Buffer.byteLength(conn.received[1].text) <= 16 * 1024);
  close(conn);
});
