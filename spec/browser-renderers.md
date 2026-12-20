# Browser renderer administration and protocol

This document specifies the administration and protocol contract for
[custom browser renderers](features/browser-renderers.md). Implementation and browser verification are in progress;
this document does not certify a completed browser test run.

## Installation

Only install code you trust and have reviewed, including its parsers and dependencies. Message input is hostile.
All dependencies must be local. The UI, API tokens and MCP cannot install scripts or grant permissions.

Create a registry directory containing one real subdirectory per registration, for example:

```text
/opt/mymail/renderers/
  dmarc/
    manifest.json
    render.js
```

A manifest is a JSON object:

```json
{
  "id": "dmarc",
  "name": "DMARC report",
  "revision": "2026-12-20.1",
  "protocol": 1,
  "permissions": { "raw": false },
  "scripts": ["render.js"]
}
```

`id` must match `^[a-z0-9][a-z0-9-]{0,63}$` and be unique in the registry. `name` must be nonempty.
`revision` matches `^[A-Za-z0-9._-]{1,64}$` and is neither `.` nor `..`: those two are URL dot-segments, which
would make `/renderers/{id}/{revision}/frame.html` resolve elsewhere. Any other dot string, such as `...`, is valid.
`protocol` is a positive integer; only 1 is executable.
Other positive versions register as unavailable. `permissions.raw` defaults to false; it is the only permission.
`scripts` is a nonempty ordered list of relative paths to UTF-8 classic JavaScript files sharing one global scope.
Module-only syntax (`import`/`export` declarations, `import.meta`, top-level `await`) stops startup; esbuild's parser
decides, so those words in literals or comments are not affected. Dynamic `import()` is valid classic syntax and is
accepted, but the CSP blocks the load it requests. Do not fetch dependencies. Duplicate JSON keys and unknown fields,
including permission fields, are errors. Script paths are resolved through symlinks and must identify regular files
within the registration directory. Registry-root symlinks are rejected; ordinary files there are ignored.

Start the normal server with `-renderers /opt/mymail/renderers` in addition to its usual arguments. Every other
operating mode rejects this flag, including LDA and browser demo modes. Omitting it gives an empty registry.
The server validates and snapshots all executable bytes at startup; any invalid registration stops startup.
Protect this directory against writes by untrusted users. Restart after installing, changing or removing code.
Use a new revision for each release. Existing selections retain their identifier and use the installed revision;
removing code preserves mail and selections, showing the original view instead. There is no separate enable switch.
Retry in an already-open message refreshes the registry and input after a restart.

The installable DMARC example belongs in `examples/renderers/dmarc/`; copy its entire registration directory into
the registry when available. It requires raw-deflate `DecompressionStream`. Its parser contract accepts one ZIP
attachment with one XML report, limits archives to 16 entries, actual expanded data to 8 MiB, XML depth to 32 and
records to 10,000. It rejects unsafe paths, encryption, ZIP64, multipart archives, unsupported compression, invalid
sizes/CRC, overlapping entries, DTDs and external entities. It renders values as text and fails rather than truncates.

## Selection and authenticated HTTP interface

All API paths below are relative to `/api/v1` and require full authenticated UI authority. API tokens have no new
operations. Existing allowed message readers may see the read-only selection field.

| Operation | Contract |
|---|---|
| `GET /renderers` | Array of `{id, name, revision, protocol, permissions: {raw: boolean}, available: boolean}` |
| `PUT /messages/{id}/renderer` | `{ "renderer_id": string or null }`; success 204, no body |
| `POST /messages/reapply-renderers` | `{ "ids": [integer, ...] }`; success 204, no body |

Filters add action `use_renderer` with a non-null registered `renderer_id`; other actions require it absent or null.
Message details expose nullable `renderer_id` and boolean `renderer_eligible`. Selecting a non-null identifier or
reapplying requires stored raw content outside Drafts and Scheduled. Clearing is allowed for any existing message.
Unknown selection identifiers and invalid requests return 400; missing messages return 404. Reapplication accepts
1–1000 submitted IDs, counting duplicates toward the cap but evaluating each message once. Validation, raw header
parsing and updates are atomic; a raw message whose header does not parse fails the request with 400, and a
missing or concurrently deleted message leaves all selections unchanged. Reapplication uses original raw headers and
a consistent filter snapshot, applies only renderer actions, and clears on no match or matching drop without deleting
mail. Stop boundaries still apply.

## Protocol 1 schemas

These are structured-clone objects, not JSON strings. Every listed field is required unless explicitly optional;
no additional envelope fields or message types are defined. `invocation` is the parent's fresh random string for
one execution. Buffers are transferred, not encoded as base64.

```ts
type Metadata = {
  id: number;
  message_id: string | null; // no angle brackets
  subject: string;
  from_addr: string;
  to_addr: string;
  cc_addr: string;
  date: string; // RFC 3339
  warnings: MessageWarning[];
  sender_authentication: SenderAuthentication;
};
type Input = {
  metadata: Metadata;
  body_text: string;
  body_html: string; // stored sanitized HTML, not link-rewritten body-route output
  attachments: {
    id: number; filename: string; content_type: string; size: number;
    data: ArrayBuffer;
  }[];
  raw?: ArrayBuffer; // present only with permissions.raw
};
type Init = {type: 'init'; invocation: string; protocol: 1};
type InputMessage = {type: 'input'; invocation: string; protocol: 1; input: Input};
type Ready = {type: 'ready'; invocation: string; protocol: 1};
type Complete = {type: 'complete'; invocation: string};
type Failure = {type: 'error'; invocation: string; text: string};
type Log = {type: 'log'; invocation: string; level: 'info' | 'warn' | 'error'; text: string};
```

`MessageWarning` and `SenderAuthentication` are exactly the named schemas in
[openapi.yaml](../openapi.yaml), including their optional warning details and enums; no other MessageDetail fields
are supplied. Bodies have the MessageDetail string types; defensive accounting treats a null body as zero bytes.
Attachment IDs are stable database IDs; filenames are metadata, never filesystem paths. Every attachment's actual
bytes are included. Raw is omitted without permission, rather than supplied as null.

A registration defines `window.renderMessage(input, root, context)`. It may return a value or Promise; the value is
ignored. Define this entry point at script load without starting message processing. Populate only the supplied
empty root; use `context.log(level, text)` for plain-text diagnostics. Escape or sanitize message-derived HTML.
There is no returned HTML, resize command, mailbox command or additional-input request.

The parent acquires and validates input before creating the frame. It downloads attachments and optional raw via
existing authenticated routes; the frame makes no API requests. After the initial frame load, the parent sends
Init to that exact `contentWindow` with target origin `"*"`, transferring port2 of a fresh MessageChannel.
The bootstrap accepts only the first Init from `event.source === window.parent` and uses only its transferred port.
The parent listens only on port1 and ignores stale invocation IDs. Opaque origins alone do not authenticate senders.

Exactly one Ready advances waiting-ready to rendering; the parent sends InputMessage once and transfers all buffers.
Exactly one Complete advances rendering to interactive. Errors during rendering or interaction cause fallback.
Logs are valid only during rendering and interaction. Invalid current-invocation types, fields, versions, lifecycle
transitions or oversized messages terminate the invocation. Teardown closes the port and removes the frame;
terminal traffic cannot revive it. Synchronous errors, Promise rejections and uncaught runtime errors use Failure.

Completion ends only the initial deadline: interaction may continue until teardown and must respect output limits.
Changing messages, choosing HTML/Plain or cancelling tears down the invocation. Cancel preserves the selection;
choosing custom again or Retry starts fresh. Failures show the original with an explanation and Retry. Diagnostics
are bounded plain text in a disclosure, never persisted or sent to the server.

## Fixed limits

MiB and KiB mean powers of 1024. Exactly 16 MiB input is permitted.

| Resource | Limit |
|---|---|
| Input acquisition | 30 seconds wall clock; abort outstanding reads on timeout/cancel/overflow |
| Total input | 16 MiB |
| Frame creation through initial completion, including load and handshake | 10 seconds |
| Serialized root HTML, including later interactions | 4 MiB, cooperative check |
| Logs | 200 entries or 64 KiB UTF-8, whichever comes first; drop later logs |
| One protocol message | 1 MiB; InputMessage is exempt and subject to total input limit |

Input accounting adds UTF-8 body lengths, actual attachment/raw bytes and UTF-8 JSON lengths of metadata and
attachment descriptors. Do not count ArrayBuffers as empty JSON objects or trust declared sizes/Content-Length.
Bound response reads by the remaining budget. Diagnostics are measured in UTF-8 bytes. No output HTML crosses the
channel. The bootstrap checks serialized root HTML on completion and after batched DOM mutations; this cannot
prevent transient allocation or deliberate interference by code sharing its frame.

## Isolation, navigation and browser policy

The authenticated `/renderers/{id}/{revision}/frame.html` route serves the startup snapshot with
`Cache-Control: no-store`, `X-Frame-Options: SAMEORIGIN` and CSP. Unknown IDs/revisions return 404, never the app shell.
The frame has `sandbox="allow-scripts"`, an opaque origin and no same-origin privilege. Its document inlines all code:
the bootstrap and each renderer script, in order, each in its own `<script>` element. To embed a script, the server
parses and reprints it with esbuild (dropping comments) and escapes the remaining `</script` and `<!--` sequences so
that no source can end or alter its element; anything still unsafe is a startup error. The CSP restricts default
sources to none, script execution to exactly those inline scripts by their SHA-256 hashes (no `'unsafe-eval'` and no
`'unsafe-inline'` scripts), styles to inline, images to data/blob, workers to none, base URI and form actions to
none, and ancestors to self. Renderer code must not loosen policy.

Sandbox/CSP restrict parent access, storage, network APIs, external resources, forms, downloads, popups and top-level
navigation. They do **not** prevent the frame navigating itself: location assignments and clicked links can send a
request, disclosing input, before a subsequent load triggers teardown. Detection does not undo that request.
A navigation started before the frame's initial load completes is not detected: the first load event the parent
sees may be the replacement document's, which then receives Init, the port and the input. This is accepted as part
of not containing hostile renderer code, which could disclose the input by navigating after receiving it anyway.
Never navigate or create external links. This feature does not safely contain arbitrary hostile code.

All renderer code runs on the frame's main thread. It may share the application's thread; a synchronous loop can
freeze the whole UI and delay timers and cancellation. Removal and timeouts are best effort, not preemption or
hard CPU/memory quotas. Keep parsing bounded and yield regularly. Workers are unavailable. Trusted warnings,
sender identity, controls and attachment downloads remain outside the fixed-height, internally scrolling frame.

The repository's Playwright configuration targets Chromium only. Chromium is the browser verification target;
configuration alone is not evidence that renderer tests have passed. No Firefox, WebKit/Safari, mobile browser,
version range or cross-browser security guarantee is claimed here. Validate renderer and hostile-fixture tests on
the intended browser before deployment. Required facilities include sandboxed iframes, CSP, MessageChannel,
transferable ArrayBuffers, TextEncoder and MutationObserver; the DMARC example additionally requires
`DecompressionStream('deflate-raw')`. Feature availability alone does not establish tested browser support.
