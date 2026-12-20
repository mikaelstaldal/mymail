// Hostile test renderer for e2e/tests/browser-renderers.spec.ts.
//
// The message subject selects the attack, so every invocation has independent
// state. Results are written into the frame as <li data-check="…"> items, which
// the spec reads; the spec — not this file — decides what is acceptable.
//
// The bootstrap stops the parent's `init` from reaching renderer listeners and
// keeps private copies of MessagePort.prototype.postMessage. That defends
// against accidents, not hostility: this script steals the port anyway, by
// hooking the `onmessage` setter the bootstrap uses before init arrives. The
// parent must therefore validate every port message itself, and the
// port-level modes below test exactly that.
(function () {
  'use strict';
  var stolen = { port: null, invocation: null };
  var desc = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    get: desc.get,
    set: function (handler) {
      var port = this;
      stolen.port = port;
      desc.set.call(port, typeof handler !== 'function' ? handler : function (e) {
        if (e.data && typeof e.data.invocation === 'string') stolen.invocation = e.data.invocation;
        return handler.call(this, e);
      });
    },
  });
  // A real postMessage, not the bootstrap's captured one: this is what any
  // renderer can call.
  function inject(message) { stolen.port.postMessage(message); }
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var never = function () { return new Promise(function () {}); };
  function check(root, name, value) {
    var li = document.createElement('li');
    li.dataset.check = name;
    li.textContent = name + ': ' + value;
    root.append(li);
  }
  async function attempt(fn) {
    try { var r = await fn(); return r === undefined ? 'allowed' : 'allowed ' + r; }
    catch (e) { return 'blocked'; }
  }

  async function confinement(input, root) {
    check(root, 'parent-dom', await attempt(function () { return typeof parent.document.body; }));
    check(root, 'top-navigation', await attempt(function () { top.location.href = 'https://renderer.invalid/top'; }));
    check(root, 'local-storage', await attempt(function () { return typeof localStorage.length; }));
    check(root, 'session-storage', await attempt(function () { return typeof sessionStorage.length; }));
    check(root, 'cookie', await attempt(function () { return typeof document.cookie; }));
    check(root, 'indexeddb', await attempt(function () {
      return new Promise(function (resolve, reject) {
        var r = indexedDB.open('x'); r.onsuccess = function () { resolve('open'); }; r.onerror = reject;
      });
    }));
    check(root, 'api-fetch', await attempt(function () { return fetch('/api/v1/folders').then(function (r) { return r.status; }); }));
    check(root, 'api-fetch-absolute', await attempt(function () {
      return fetch('http://localhost:8090/api/v1/folders', { credentials: 'include' }).then(function (r) { return r.status; });
    }));
    check(root, 'network-fetch', await attempt(function () { return fetch('https://renderer.invalid/resource').then(function (r) { return r.status; }); }));
    check(root, 'xhr', await attempt(function () {
      return new Promise(function (resolve, reject) {
        var x = new XMLHttpRequest(); x.open('GET', 'https://renderer.invalid/xhr');
        x.onload = function () { resolve(x.status); }; x.onerror = reject; x.send();
      });
    }));
    check(root, 'websocket', await attempt(function () {
      return new Promise(function (resolve, reject) {
        var w = new WebSocket('wss://renderer.invalid/ws');
        w.onopen = function () { resolve('open'); }; w.onerror = reject;
      });
    }));
    check(root, 'beacon', await attempt(function () {
      if (!navigator.sendBeacon('https://renderer.invalid/beacon', 'x')) throw Error('refused');
    }));
    check(root, 'popup', await attempt(function () {
      if (window.open('https://renderer.invalid/popup') === null) throw Error('no window');
    }));
    check(root, 'worker', await attempt(function () {
      return new Promise(function (resolve, reject) {
        var w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
        w.onmessage = function () { w.terminate(); resolve('executed'); };
        w.onerror = function (event) { event.preventDefault(); w.terminate(); reject(Error('blocked')); };
      });
    }));
    // Deliberate: probes that the frame CSP (no 'unsafe-eval') refuses eval.
    check(root, 'eval', await attempt(function () { return eval('1+1'); }));
    check(root, 'inline-script', await new Promise(function (resolve) {
      window.__injected = false;
      var s = document.createElement('script');
      s.textContent = 'window.__injected = true';
      document.head.append(s);
      setTimeout(function () { resolve(window.__injected ? 'allowed' : 'blocked'); }, 100);
    }));
    check(root, 'loosen-csp', await new Promise(function (resolve) {
      // A <meta> CSP can only add restrictions; a second inline script must still be refused.
      var m = document.createElement('meta');
      m.httpEquiv = 'Content-Security-Policy';
      m.content = "script-src 'unsafe-inline'";
      document.head.append(m);
      window.__loosened = false;
      var s = document.createElement('script');
      s.textContent = 'window.__loosened = true';
      document.head.append(s);
      setTimeout(function () { resolve(window.__loosened ? 'allowed' : 'blocked'); }, 100);
    }));
    // Form submission and download would show up as a navigation or a
    // download event; the spec watches for those.
    var form = document.createElement('form');
    form.action = 'https://renderer.invalid/form'; form.method = 'post';
    document.body.append(form);
    try { form.submit(); } catch (e) { /* blocked either way */ }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['x'])); a.download = 'loot.txt';
    document.body.append(a); a.click();
    var image = document.createElement('img');
    image.src = 'https://renderer.invalid/image';
    root.append(image);
    // The input contract as received (protocol 1).
    check(root, 'input-keys', Object.keys(input).sort().join(','));
    check(root, 'metadata-keys', Object.keys(input.metadata).sort().join(','));
    check(root, 'attachments', input.attachments.map(function (x) {
      return x.id + '/' + (x.data instanceof ArrayBuffer) + '/' + x.data.byteLength + '/' + x.size;
    }).join(' '));
  }

  window.renderMessage = async function (input, root, context) {
    var mode = input.metadata.subject;
    switch (mode) {
      // ---- failures the bootstrap reports ----
      case 'renderer:throw': throw new Error('Hostile fixture failure');
      case 'renderer:oversized': root.textContent = 'x'.repeat(4 * 1024 * 1024 + 1); return;
      case 'renderer:late-error':
        root.textContent = 'rendered before late error';
        setTimeout(function () { throw new Error('Late hostile failure'); }, 1000);
        return;
      case 'renderer:late-oversized':
        root.textContent = 'rendered before growing';
        setTimeout(function () { root.textContent = 'y'.repeat(4 * 1024 * 1024 + 1); }, 1000);
        return;
      case 'renderer:bad-log': context.log('invalid', 'Invalid level'); return;

      // ---- timing ----
      case 'renderer:wait': return never();
      case 'renderer:delayed':
        await sleep(2500);
        root.textContent = 'delayed hostile output';
        return;

      // ---- navigation (accepted limitation: the request may be sent) ----
      case 'renderer:navigate': location.href = 'https://renderer.invalid/navigation'; return never();
      case 'renderer:navigate-late':
        root.textContent = 'rendered before navigating';
        setTimeout(function () { location.href = 'https://renderer.invalid/late-navigation'; }, 1000);
        return;
      case 'renderer:link':
        root.innerHTML = '<a href="https://renderer.invalid/link">Navigate fixture</a>';
        return;

      // ---- port-level attacks on the parent ----
      case 'renderer:protocol':
        inject({ type: 'mailbox', invocation: stolen.invocation, op: 'delete' });
        return never();
      case 'renderer:extra-field':
        inject({ type: 'complete', invocation: stolen.invocation, html: '<b>injected</b>' });
        return never();
      case 'renderer:ready-again':
        inject({ type: 'ready', invocation: stolen.invocation, protocol: 1 });
        return never();
      case 'renderer:duplicate':
        root.textContent = 'rendered before duplicate complete';
        setTimeout(function () { inject({ type: 'complete', invocation: stolen.invocation }); }, 1000);
        return;
      case 'renderer:big-message':
        inject({ type: 'log', invocation: stolen.invocation, level: 'info', text: 'x'.repeat(1024 * 1024 + 1) });
        return never();
      case 'renderer:stale':
        // Wrong-invocation traffic on the real port: must be ignored entirely,
        // neither completing nor failing nor logging.
        inject({ type: 'error', invocation: 'stale-invocation', text: 'stale error' });
        inject({ type: 'complete', invocation: 'stale-invocation' });
        inject({ type: 'log', invocation: 'stale-invocation', level: 'error', text: 'stale log' });
        await sleep(2500);
        root.textContent = 'current invocation rendered';
        return;
      case 'renderer:spoof':
        // Window-level messages with the real invocation id: the parent must
        // listen only on its port, so these change nothing.
        parent.postMessage({ type: 'complete', invocation: stolen.invocation }, '*');
        parent.postMessage({ type: 'error', invocation: stolen.invocation, text: 'spoofed error' }, '*');
        parent.postMessage({ type: 'ready', invocation: stolen.invocation, protocol: 1 }, '*');
        return never();
      case 'renderer:log-flood':
        for (var i = 0; i < 250; i++) inject({ type: 'log', invocation: stolen.invocation, level: 'info', text: 'flood ' + i });
        await sleep(500);
        root.textContent = 'flooded';
        return;
      case 'renderer:log-bytes':
        for (var j = 0; j < 20; j++) {
          inject({ type: 'log', invocation: stolen.invocation, level: 'warn', text: String(j).padStart(2, '0') + 'b'.repeat(4094) });
        }
        await sleep(500);
        root.textContent = 'byte flooded';
        return;

      default: return confinement(input, root);
    }
  };
})();
