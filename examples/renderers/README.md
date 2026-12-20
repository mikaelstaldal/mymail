# Browser renderer registry

This directory is a renderer registry: start the server with `-renderers examples/renderers` to install the
renderers in it. The behaviour is specified in `spec/features/browser-renderers.md`; this file is the
administrator's reference for installing one.

## Registration

Each subdirectory is one registration. It must be a real directory (a symlink at the registry root is rejected), and
it holds a `manifest.json` plus the scripts the manifest names. Ordinary files directly in the registry root, like
this README, are ignored. Anything else that is wrong stops startup with an error naming the registration.

```json
{
  "id": "dmarc",
  "name": "DMARC report",
  "revision": "2026-12-20.1",
  "protocol": 1,
  "permissions": { "raw": false },
  "scripts": ["zip.js", "xml.js", "render.js"]
}
```

| Member | Required | Rule |
|---|---|---|
| `id` | yes | `^[a-z0-9][a-z0-9-]{0,63}$`, unique in the registry |
| `name` | yes | nonempty, at most 256 bytes, no control characters |
| `revision` | yes | `^[A-Za-z0-9._-]{1,64}$`, but not `.` or `..`; change it whenever the code changes |
| `protocol` | yes | positive integer; only `1` is run, other versions are listed as unavailable |
| `permissions` | no | object; its only member is `raw` (boolean, default `false`) |
| `scripts` | yes | nonempty list of relative paths to UTF-8 classic scripts, run in order in one global scope |

The manifest is parsed strictly: unknown members, duplicate keys, `null` values and trailing data are errors. Script
paths, after resolving symlinks, must stay inside the registration directory and name regular files. Each script
must parse as a classic script: module-only syntax (see below) is an error. A revision of `.` or `..` is an error
because it is a URL dot-segment that would make the frame URL unreachable; other dot strings such as `...` are
fine. A registration's scripts may total at most 32 MiB.

The registry is read once, at startup, and served from memory until the process exits: editing a file has no effect
until a restart, and a restart with an unchanged `revision` serves the new code under the old URL (frames are sent
with `Cache-Control: no-store`, so no browser keeps the old one).

## How the code is delivered

Each available registration is served as one document at `/renderers/{id}/{revision}/frame.html`, behind the same
full-access authentication as the web UI (API tokens get 403). It contains the host's bootstrap and then every
script, each inlined in its own `<script>` element, with this CSP (one hash per script):

```
default-src 'none'; script-src 'sha256-…' …; style-src 'unsafe-inline'; img-src data: blob:; worker-src 'none';
base-uri 'none'; form-action 'none'; sandbox allow-scripts; frame-ancestors 'self'
```

There is no `'unsafe-eval'`: `eval`, `new Function` and string timers fail. Scripts cannot load anything (no
subresources, no network APIs, no workers); images can only be `data:` or `blob:` URLs.

To inline a script safely, the server parses and reprints it with [esbuild](https://esbuild.github.io/) (no
bundling, minification or syntax lowering), which removes comments and escapes `</script` and `<!--` so that no
source can end its element early. Two things are observable: `Function.prototype.toString` returns the reprinted
source, and a regular expression literal containing `</script` or `<!--` has `\x3C` in its `source` (it matches
exactly the same strings). Renderer scripts are classic scripts, so a script using an `import` or `export` declaration,
`import.meta` or top-level `await` stops startup. That is esbuild's parser deciding, not a text search, so the
same words in strings, templates, regular expressions or comments are fine. A dynamic `import()` is accepted, but
the CSP blocks every load it could make.

## Protocol version 1

A renderer defines `window.renderMessage(input, root, context)` and does no work when its scripts load. The host
calls it exactly once, with:

- `input.metadata` — `id`, `message_id`, `subject`, `from_addr`, `to_addr`, `cc_addr`, `date`, `warnings` and
  `sender_authentication`, as in `MessageDetail`;
- `input.body_text`, `input.body_html` — the stored bodies (string or `null`);
- `input.attachments` — `[{id, filename, content_type, size, data: ArrayBuffer}]`; `filename` is metadata only;
- `input.raw` — the raw RFC 5322 message as an `ArrayBuffer`, only with `"raw": true`;
- `root` — an empty `<div id="renderer-root">` to render into;
- `context.log(level, text)` — `level` is `"info"`, `"warn"` or `"error"`.

It may return a Promise. Resolving completes the initial rendering; throwing or rejecting, at any time, including
from event handlers after completion, makes the host discard the frame and show the original message with the
error in a diagnostics disclosure.

| Limit | Value |
|---|---|
| Total input (metadata, descriptors, bodies, attachments, raw) | 16 MiB; above it the renderer is not started |
| Time from frame creation until `renderMessage` resolves | 10 s |
| Output: UTF-8 size of `root.outerHTML`, checked at completion and after mutations | 4 MiB |
| Logs | 200 entries or 64 KiB, whichever is first; later entries are dropped |
| One diagnostic string (error or log text) | 16 KiB, truncated |

The messages between the host and the bootstrap, for reference (renderers do not send them themselves):
`init {invocation, protocol}` (window `postMessage`, transferring a port) → `ready {invocation, protocol: 1}` →
`input {invocation, protocol: 1, input}` → `log {invocation, level, text}`* → `complete {invocation}`, or
`error {invocation, text}` at any point.

### What a renderer must do

- Treat the input as hostile: bound its own parsing (sizes, counts, depth) and yield to the event loop during long
  work. The frame usually shares a thread with MyMail; a long synchronous loop freezes the whole UI, and the host
  cannot pre-empt it.
- Insert message-derived values with `textContent` (or escape them); never build HTML from them.
- Never navigate and never create external links. A navigation tears the frame down, but its request has already
  left the browser: the sandbox does not contain it. A navigation while the scripts are still loading is not even
detected: the replacement document gets the input instead. These limits do not make hostile renderer code safe; renderers
  are owner-installed and trusted.

### Supported browsers

Chromium is the browser verification target for this repository. Firefox and WebKit/Safari are not verified by
the current suite. Opaque-origin sandboxed frames, `MessageChannel` and CSP hashes are required by the host; the
DMARC example also needs `DecompressionStream("deflate-raw")` and `BigInt`. Feature availability alone does not
establish tested support. See [browser support policy](../../spec/browser-renderers.md#isolation-navigation-and-browser-policy).

## The DMARC example

`dmarc/` renders a DMARC aggregate report: the message must have exactly one ZIP attachment (by `.zip` name, ZIP MIME
type, or ZIP signature), holding exactly one `.xml` file, which is shown as one row per record with source IP,
message count, disposition and the policy-evaluated SPF and DKIM results. It uses no third-party code.

- ZIP: at most 16 entries including directories and 8 MiB of actually expanded data in total, enforced while
  inflating; stored and deflate only; encryption, ZIP64, multipart archives, unsafe paths, inconsistent headers or
  data descriptors, overlapping entries, and size or CRC mismatches are rejected.
- XML: UTF-8 only, depth at most 32, at most 10,000 records; no DTDs, entity declarations or processing
  instructions; every record must have exactly one valid `source_ip`, `count`, `disposition`, `spf` and `dkim`.

Any failure shows the original message instead; nothing partial is displayed. Its tests are in `dmarc/test/` and run
with `node --test examples/renderers/dmarc/test/dmarc.test.mjs` (and as part of `go test ./internal/renderers`).
