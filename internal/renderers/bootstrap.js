// MyMail renderer frame bootstrap — protocol version 1.
//
// Inlined by the server as the first script of every renderer frame
// (internal/renderers), before the renderer's own scripts. It is the frame
// half of the protocol in spec/features/browser-renderers.md; the parent half
// lives in the web UI. Everything the frame sends is untrusted by the parent
// regardless of what this script does, because renderer code runs in the same
// realm and can interfere with it. This script defends against accidents and
// keeps the protocol honest, not against hostile renderer code.
//
// Lifecycle (frame side):
//   waiting-init  → first valid {type:"init"} from window.parent: send ready
//   waiting-input → exactly one {type:"input"} on the port: call renderMessage
//   rendering     → renderMessage resolves within budget: send complete
//   interactive   → renderer event handlers may keep running
//   terminal      → after any error or protocol violation; port closed
(function () {
  'use strict';

  var PROTOCOL = 1;
  var OUTPUT_LIMIT = 4 * 1024 * 1024; // cooperative budget, UTF-8 bytes of root.outerHTML
  var LOG_MAX_ENTRIES = 200;
  var LOG_MAX_BYTES = 64 * 1024;
  var TEXT_LIMIT = 16 * 1024; // one diagnostic string, UTF-8 bytes
  var LEVELS = { info: true, warn: true, error: true };

  // Capture what the protocol relies on before renderer scripts run, so a
  // renderer that accidentally overwrites a global cannot break the protocol.
  var win = window;
  var parentWindow = win.parent;
  var doc = document;
  var addListener = EventTarget.prototype.addEventListener;
  var portPost = MessagePort.prototype.postMessage;
  var portClose = MessagePort.prototype.close;
  var outerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'outerHTML').get;
  var schedule = win.setTimeout.bind(win);
  var Observer = win.MutationObserver;
  var isArray = Array.isArray;
  var getPrototypeOf = Object.getPrototypeOf;
  var objectProto = Object.prototype;
  var ArrayBufferCtor = ArrayBuffer;
  var freeze = Object.freeze;
  var keysOf = Object.keys;
  var toStr = String;

  var state = 'waiting-init';
  var port = null;
  var invocation = null;
  var root = null;
  var observer = null;
  var checkScheduled = false;
  var loadError = null;
  var logEntries = 0;
  var logBytes = 0;

  // utf8Length returns the UTF-8 length of s, or limit + 1 as soon as it is
  // known to exceed limit.
  function utf8Length(s, limit) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) {
        n += 1;
      } else if (c < 0x800) {
        n += 2;
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length &&
        s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
        n += 4;
        i++;
      } else {
        n += 3; // includes lone surrogates, encoded as U+FFFD
      }
      if (n > limit) {
        return limit + 1;
      }
    }
    return n;
  }

  // truncate cuts s to at most limit UTF-8 bytes, on a code point boundary.
  function truncate(s, limit) {
    if (utf8Length(s, limit) <= limit) {
      return s;
    }
    var n = 0;
    var suffix = '…';
    limit -= 3;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      var pair = c >= 0xd800 && c <= 0xdbff && i + 1 < s.length &&
        s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff;
      var w = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3;
      if (n + w > limit) {
        return s.slice(0, i) + suffix;
      }
      n += w;
      if (pair) {
        i++;
      }
    }
    return s;
  }

  function describe(reason) {
    try {
      if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        var name = typeof reason.name === 'string' ? reason.name : 'Error';
        return truncate(name + ': ' + reason.message, TEXT_LIMIT);
      }
      return truncate(toStr(reason), TEXT_LIMIT);
    } catch (e) {
      return 'Unknown error';
    }
  }

  function send(message) {
    try {
      portPost.call(port, message);
    } catch (e) {
      // The port is gone; the parent's deadline handles it.
    }
  }

  function terminate() {
    state = 'terminal';
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (port) {
      port.onmessage = null;
      try {
        portClose.call(port);
      } catch (e) {
        // ignore
      }
    }
  }

  function fail(reason) {
    if (state === 'waiting-init') {
      if (loadError === null) {
        loadError = describe(reason);
      }
      return;
    }
    if (state === 'terminal') {
      return;
    }
    send({ type: 'error', invocation: invocation, text: describe(reason) });
    terminate();
  }

  function outputWithinBudget() {
    if (!root) {
      return true;
    }
    var html;
    try {
      html = outerHTML.call(root);
    } catch (e) {
      fail(e);
      return false;
    }
    if (utf8Length(html, OUTPUT_LIMIT) > OUTPUT_LIMIT) {
      fail(new Error('Output exceeds the ' + OUTPUT_LIMIT + '-byte budget'));
      return false;
    }
    return true;
  }

  function scheduledCheck() {
    checkScheduled = false;
    if (state === 'rendering' || state === 'interactive') {
      outputWithinBudget();
    }
  }

  function onMutation() {
    // Batch per event-loop turn: many mutations, one serialization.
    if (!checkScheduled) {
      checkScheduled = true;
      schedule(scheduledCheck, 0);
    }
  }

  function log(level, text) {
    if (typeof level !== 'string' || !LEVELS.hasOwnProperty(level)) {
      throw new TypeError('log level must be "info", "warn" or "error"');
    }
    var value = truncate(toStr(text), TEXT_LIMIT);
    if (state !== 'rendering' && state !== 'interactive') {
      return;
    }
    var size = utf8Length(value, TEXT_LIMIT);
    if (logEntries >= LOG_MAX_ENTRIES || logBytes + size > LOG_MAX_BYTES) {
      logEntries = LOG_MAX_ENTRIES; // budget reached: drop every later entry
      return;
    }
    logEntries++;
    logBytes += size;
    send({ type: 'log', invocation: invocation, level: level, text: value });
  }

  function isPlainObject(v) {
    if (v === null || typeof v !== 'object') {
      return false;
    }
    var proto = getPrototypeOf(v);
    return proto === objectProto || proto === null;
  }

  function hasExactly(obj, required, optional) {
    var keys = keysOf(obj);
    var seen = 0;
    for (var i = 0; i < keys.length; i++) {
      if (required.indexOf(keys[i]) >= 0) {
        seen++;
      } else if (!optional || optional.indexOf(keys[i]) < 0) {
        return false;
      }
    }
    return seen === required.length;
  }

  function nullableString(v) {
    return v === null || typeof v === 'string';
  }

  function validInput(input) {
    if (!isPlainObject(input) ||
      !hasExactly(input, ['metadata', 'body_text', 'body_html', 'attachments'], ['raw'])) {
      return false;
    }
    if (!isPlainObject(input.metadata) || !nullableString(input.body_text) ||
      !nullableString(input.body_html) || !isArray(input.attachments)) {
      return false;
    }
    if ('raw' in input && !(input.raw instanceof ArrayBufferCtor)) {
      return false;
    }
    for (var i = 0; i < input.attachments.length; i++) {
      var a = input.attachments[i];
      if (!isPlainObject(a) || !hasExactly(a, ['id', 'filename', 'content_type', 'size', 'data']) ||
        typeof a.id !== 'number' || typeof a.filename !== 'string' ||
        typeof a.content_type !== 'string' || typeof a.size !== 'number' ||
        !(a.data instanceof ArrayBufferCtor)) {
        return false;
      }
    }
    return true;
  }

  function complete() {
    if (state !== 'rendering' || !outputWithinBudget()) {
      return;
    }
    state = 'interactive';
    send({ type: 'complete', invocation: invocation });
  }

  function start(input) {
    state = 'rendering';
    var render = win.renderMessage;
    if (typeof render !== 'function') {
      fail(new Error('Renderer does not define window.renderMessage'));
      return;
    }
    root = doc.createElement('div');
    root.id = 'renderer-root';
    doc.body.appendChild(root);
    if (Observer) {
      observer = new Observer(onMutation);
      observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    }
    var context = freeze({ log: log });
    var result;
    try {
      result = render.call(win, input, root, context);
    } catch (e) {
      fail(e);
      return;
    }
    Promise.resolve(result).then(complete, fail);
  }

  function onPortMessage(e) {
    if (state !== 'waiting-input') {
      // Only one message ever flows from parent to frame after init.
      fail(new Error('Protocol violation: unexpected message'));
      return;
    }
    var m = e.data;
    if (!isPlainObject(m) || !hasExactly(m, ['type', 'invocation', 'protocol', 'input']) ||
      m.type !== 'input' || m.invocation !== invocation || m.protocol !== PROTOCOL ||
      !validInput(m.input)) {
      fail(new Error('Protocol violation: invalid input message'));
      return;
    }
    start(m.input);
  }

  function validInvocation(v) {
    return typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/.test(v);
  }

  function onWindowMessage(e) {
    if (e.source !== parentWindow) {
      return;
    }
    // The parent only ever speaks to the bootstrap; renderer code does not
    // get to see (or steal the port from) its messages.
    e.stopImmediatePropagation();
    if (state !== 'waiting-init') {
      return;
    }
    var m = e.data;
    if (!isPlainObject(m) || m.type !== 'init' || m.protocol !== PROTOCOL ||
      !validInvocation(m.invocation) || !e.ports || e.ports.length !== 1) {
      return;
    }
    port = e.ports[0];
    invocation = m.invocation;
    state = 'waiting-input';
    port.onmessage = onPortMessage;
    port.onmessageerror = function () {
      fail(new Error('Protocol violation: undeserializable message'));
    };
    if (loadError !== null) {
      fail(loadError);
      return;
    }
    if (typeof win.renderMessage !== 'function') {
      fail(new Error('Renderer does not define window.renderMessage'));
      return;
    }
    send({ type: 'ready', invocation: invocation, protocol: PROTOCOL });
  }

  addListener.call(win, 'message', onWindowMessage, true);
  addListener.call(win, 'error', function (e) {
    // Capturing on window also sees resource load errors from elements (an
    // image the CSP blocked, say); only runtime errors target the window.
    if (e.target !== win) {
      return;
    }
    fail(e.error !== undefined && e.error !== null ? e.error : e.message);
  }, true);
  addListener.call(win, 'unhandledrejection', function (e) {
    fail(e.reason);
  }, true);
})();
