# Custom browser renderers

Owner-installed JavaScript presents selected received messages in a custom view. For example, the
[DMARC renderer](renderers/dmarc.md) reads an attached plain XML, GZIP or ZIP report and displays a table. The host
supplies a
generic presentation mechanism and does not interpret reports itself; that is renderer code, whether first-party or
third-party. Rendering never rewrites original messages or performs unattended automation.

## Installation

Only install code you trust and have reviewed, including its parsers and dependencies. Message input is hostile. All
dependencies must be local. The UI, API tokens and MCP cannot install scripts or grant permissions.

Create a registry directory containing one real subdirectory per registration, for example:

```text
/opt/mymail/renderers/
  dmarc/
    manifest.json
    zip.js
    gzip.js
    xml.js
    render.js
```

An illustrative manifest is a JSON object (its revision is not a release reference):

```json
{
  "id": "dmarc",
  "name": "DMARC report",
  "revision": "2026-12-20.1",
  "protocol": 1,
  "permissions": { "raw": false },
  "scripts": ["zip.js", "gzip.js", "xml.js", "render.js"]
}
```

`id` must match `^[a-z0-9][a-z0-9-]{0,63}$` and be unique in the registry. `name` must be nonempty, at most 256 bytes,
without control characters. `revision` matches
`^[A-Za-z0-9._-]{1,64}$` and is neither `.` nor `..`: those two are URL dot-segments, which would make
`/renderers/{id}/{revision}/frame.html` resolve elsewhere. Any other dot string, such as `...`, is valid. `protocol` is
a positive integer; only 1 is executable. Other positive versions register as unavailable. `permissions.raw` defaults to
false; it is the only permission. `scripts` is a nonempty ordered list of relative paths to UTF-8 classic JavaScript
files sharing one global scope. Module-only syntax (`import`/`export` declarations, `import.meta`, top-level `await`)
stops startup; esbuild's parser decides, so those words in literals or comments are not affected. Dynamic `import()` is
valid classic syntax and is accepted, but the CSP blocks the load it requests. Do not fetch dependencies. Duplicate JSON
keys, unknown fields (including permission fields), null values and trailing data are errors. Script paths are resolved
through symlinks and must
identify regular files within the registration directory. Registry-root symlinks are rejected; ordinary files there are
ignored. A registration's scripts may total at most 32 MiB.

Start the normal server with `-renderers /opt/mymail/renderers` in addition to its usual arguments. Every other
operating mode rejects this flag, including LDA and browser demo modes. Omitting it gives an empty registry. The server
validates and snapshots all executable bytes at startup; any invalid registration stops startup. Protect this directory
against writes by untrusted users. Restart after installing, changing or removing code. Use a new revision for each
release. Existing selections retain their identifier and use the installed revision; removing code preserves mail and
selections, showing the original view instead. There is no separate enable switch. Retry in an already-open message
refreshes the registry and input after a restart.

This repository's [first-party renderers](#first-party-renderers) install the same way: copy a renderer's entire
directory from `renderers/` into the registry.

## Filters, messages and storage

Filters support action `use_renderer`, displayed as “Use custom renderer”, with a non-null registered `renderer_id`.
Other actions require `renderer_id` absent or null. Existing matching criteria, position ordering and stop semantics
apply. A filter still has one action: selecting a renderer and moving mail requires two filters. Choosing this action in
the editor defaults Stop to off; the API and database default remains true. For example, place “From domain
`example.com`, use custom renderer DMARC report, stop off” before “From domain `example.com`, move to DMARC”.

Matching selects a renderer without changing the folder, read state or contents. The last matching renderer wins; a
stopping rule prevents subsequent rules, and a later drop discards the message and selection. Both direct LDA and socket
delivery write the identifier in the same message INSERT, without reading the registry or executing code. Duplicate
deliveries create no new selection. Imports do not apply filters, and filter edits are not retroactive.

Filter creation and updates reject unregistered identifiers with 400. If a registration disappears, delivery still
stores its identifier and the filter list warns, as for a move filter whose folder was deleted. Saving the filter again
requires a registered renderer or another action. Missing or unavailable code never causes message loss.

Reapplication recomputes each selected message's renderer from scratch using a consistent filter snapshot. It evaluates
all rules for matching and stop boundaries but applies only renderer actions: no move, trash, mark-read or other server
action runs. No match clears the selection. A matching drop always ends evaluation and clears it, regardless of Stop,
while keeping the stored message. Matching uses From, To/Cc and Subject from stored raw headers, with the same parsing
code as delivery, including repeated or malformed From handling. MIME decoding and HTML sanitization are unnecessary and
are skipped while the database writer lock is held.

Non-null selection and reapplication require stored raw content (`raw IS NOT NULL`) outside Drafts (3) and Scheduled
(5). Clearing is allowed for every existing message. Selections survive moves, including Trash and Junk, but only
eligible messages execute code. Replies and forwards do not inherit selections; sent copies delivered through LDA are
filtered normally. Output is never indexed, quoted in replies/forwards, or printed instead of the original message. A
selection is independent of any future server-processing jobs.

Nullable TEXT columns `filters.renderer_id` and `messages.renderer_id` have no foreign key because registrations are
local configuration. The canonical DDL is [schema.sql](schema.sql).

## Authenticated HTTP interface

All paths below are relative to `/api/v1` and require full authenticated UI authority. API tokens and MCP gain no
renderer operations or installation rights. Token readers of an allowed message can see its read-only `renderer_id`,
which MCP passes through unchanged; exposing operations later requires explicit authorization and shared-contract
review.

| Operation | Contract |
|---|---|
| `GET /renderers` | Array of `{id, name, revision, protocol, permissions: {raw: boolean}, available: boolean}` |
| `PUT /messages/{id}/renderer` | `{ "renderer_id": string or null }`; set or clear explicitly; success 204, no body |
| `POST /messages/reapply-renderers` | `{ "ids": [integer, ...] }`; reevaluate rules; success 204, no body |

`Filter` and `FilterRequest` expose the action and nullable identifier; `MessageDetail` exposes nullable `renderer_id`
and boolean `renderer_eligible`. The HTTP source of truth is [openapi.yaml](../openapi.yaml). Invalid identifiers,
unregistered explicit selections and ineligible requests return 400; missing messages return 404. Reapplication accepts
1–1000 submitted IDs, counting duplicates toward the cap but evaluating each message once. Validation, raw-header
parsing and updates are atomic. A header that cannot be parsed fails the entire request with 400; missing or
concurrently deleted messages return 404 without partial updates. The server checks eligibility including races and
selections spanning folders.

## Protocol 1 schemas

These are structured-clone objects, not JSON strings. Every listed field is required unless explicitly optional; no
additional envelope fields or message types are defined. `invocation` is the parent's fresh random string for one
execution. Buffers are transferred, not encoded as base64.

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

`MessageWarning` and `SenderAuthentication` are exactly the named schemas in [openapi.yaml](../openapi.yaml), including
their optional warning details and enums; no other MessageDetail fields are supplied. Bodies have the MessageDetail
string types; defensive accounting treats a null body as zero bytes. Attachment IDs are stable database IDs; filenames
are metadata, never filesystem paths. Every attachment's actual bytes are included. Raw is omitted without permission,
rather than supplied as null.

A registration defines `window.renderMessage(input, root, context)`. It may return a value or Promise; the value is
ignored. The bootstrap creates an empty root and calls this function exactly once after receiving input. Define this
entry point at script load without starting message processing. Populate only the supplied empty root; use
`context.log(level, text)` for plain-text diagnostics. Escape or sanitize message-derived HTML. There is no returned
HTML, resize command, mailbox command or additional-input request.

Execution starts only when the custom view opens, never during delivery. The parent acquires and validates all input
before creating the frame. It downloads attachments from `/attachments/{id}` and optional raw from `/messages/{id}/raw`
through the authenticated API; the frame makes no API requests. After the initial frame load, the parent sends Init to
that exact `contentWindow` with target origin `"*"`, transferring port2 of a fresh MessageChannel. The bootstrap accepts
only the first Init from `event.source === window.parent` and uses only its transferred port. The parent listens only on
port1 and ignores stale invocation IDs. Opaque origins alone do not authenticate senders.

Exactly one Ready advances waiting-ready to rendering; the parent sends InputMessage once and transfers all buffers.
Exactly one Complete advances rendering to interactive. Errors during rendering or interaction cause fallback. Logs are
valid only during rendering and interaction. Invalid current-invocation types, fields, versions, lifecycle transitions
or oversized messages terminate the invocation. Teardown closes the port and removes the frame; terminal traffic cannot
revive it. Synchronous errors, Promise rejections and uncaught runtime errors use Failure.

Completion ends only the initial deadline: interaction may continue until teardown and must respect output limits.
Renderer DOM stays inside its frame; output is never inserted into application DOM or interpreted as mailbox actions.
There is no result cache or durable execution queue. A future cache must include input, configuration and revision in
its key and invalidate on changes.

## Fixed limits

MiB and KiB mean powers of 1024. Exactly 16 MiB input is permitted.

| Resource | Limit |
|---|---|
| Input acquisition | 30 seconds wall clock; abort outstanding reads on timeout/cancel/overflow |
| Total input | 16 MiB |
| Frame creation through initial completion, including load and handshake | 10 seconds |
| Serialized root HTML, including later interactions | 4 MiB, cooperative check |
| One diagnostic string | 16 KiB UTF-8; longer error or log text is truncated |
| Logs | 200 entries or 64 KiB UTF-8, whichever comes first; drop later logs |
| One protocol message | 1 MiB; InputMessage is exempt and subject to total input limit |

Input accounting adds UTF-8 body lengths, actual attachment/raw bytes and UTF-8 JSON lengths of metadata and attachment
descriptors. Do not count ArrayBuffers as empty JSON objects or trust declared sizes/Content-Length. Bound response
reads by the remaining budget. Diagnostics are measured in UTF-8 bytes. No output HTML crosses the channel. The
bootstrap checks serialized root HTML on completion and after batched DOM mutations; this cannot prevent transient
allocation or deliberate interference by code sharing its frame.

## Isolation, navigation and browser policy

The full-access authenticated `/renderers/{id}/{revision}/frame.html` route serves the startup snapshot with
`Cache-Control: no-store`, `X-Frame-Options: SAMEORIGIN` and CSP. Unknown IDs/revisions return 404, never the app shell.
This route is outside `/api/v1`; tokens cannot access it. State-changing API requests with `Origin: null` are rejected
by CSRF validation. Responses override the server’s default `X-Frame-Options: DENY`. The frame has
`sandbox="allow-scripts"`, an opaque origin and no same-origin privilege. Its document inlines all code: the bootstrap
and each renderer script, in order, each in its own `<script>` element. To embed a script, the server parses and
reprints it with esbuild (dropping comments) and escapes the remaining `</script` and `<!--` sequences so that no source
can end or alter its element; anything still unsafe is a startup error. The reprinting is observable:
`Function.prototype.toString` returns the reprinted source, and a regular expression literal containing `</script` or
`<!--` has `\x3C` in its `source` while matching exactly the same strings. The CSP restricts default sources to none,
script execution to exactly those inline scripts by their SHA-256 hashes (no `'unsafe-eval'` and no `'unsafe-inline'`
scripts), styles to inline, images to data/blob, workers to none, base URI and form actions to none, and ancestors to
self. Renderer code must not loosen policy.

Sandbox/CSP restrict parent access, storage, network APIs, external resources, forms, downloads, popups and top-level
navigation. They do **not** prevent the frame navigating itself: location assignments and clicked links can send a
request, disclosing input, before a subsequent load triggers teardown and fallback, without another Init or input.
Detection does not undo that request. A navigation started before the frame's initial load completes is not detected:
the first load event the parent sees may be the replacement document's, which then receives Init, the port and the
input. This is accepted as part of not containing hostile renderer code, which could disclose the input by navigating
after receiving it anyway. Never navigate or create external links. This feature does not safely contain arbitrary
hostile code.

All renderer code runs on the frame's main thread. It may share the application's thread; a synchronous loop can freeze
the whole UI and delay timers and cancellation. Removal and timeouts are best effort, not preemption or hard CPU/memory
quotas. Keep parsing bounded and yield regularly. Workers are unavailable. Trusted warnings, sender identity, controls
and attachment downloads remain outside the fixed-height, internally scrolling frame.

The repository's Playwright configuration targets Chromium only. Chromium is the browser verification target;
configuration alone is not evidence that renderer tests have passed. No Firefox, WebKit/Safari, mobile browser, version
range or cross-browser security guarantee is claimed here. Validate renderer and hostile-fixture tests on the intended
browser before deployment. Required facilities include sandboxed iframes, CSP, MessageChannel, transferable
ArrayBuffers, TextEncoder and MutationObserver; a renderer's own specification lists anything more it requires,
such as [DMARC](renderers/dmarc.md#registration)'s `DecompressionStream('deflate-raw')` and `('gzip')`. Feature
availability alone
does not establish tested browser support.

## First-party renderers

This repository maintains renderers of its own in [`renderers/`](../renderers/), catalogued in its
[README](../renderers/README.md). They are ordinary registrations: the same manifest, protocol, frame, limits and
isolation apply, with no host-side special case, and a third-party registration can do anything they do. Each has its
own specification of what it does with its input:

- [DMARC report](renderers/dmarc.md) — `renderers/dmarc/`, also used by the end-to-end tests.

## User experience

Show the selected custom view by default when available. MyMail's sender identity, authentication/security warnings and
message controls, including the view control below, remain outside the renderer area. The renderer cannot replace or
hide this trusted application UI.

The body view control is a segmented radio group offering one option per available mode: HTML when `body_html` is
nonempty, Plain when `body_text` is nonempty or both bodies are empty (showing an empty body, as the message view does
today), and the custom view when the message has a renderer selection. There is therefore always at least one original
option. The control is shown whenever it offers at least two options. The custom option is labelled with the renderer's
`name` (for example “DMARC report”), not a generic “Custom”, so that the HTML and Plain options read as the message
itself; an unregistered identifier is used as the label. When the renderer cannot run — unregistered, unavailable, or
the message has `renderer_eligible: false` — the custom option is shown disabled and marked unavailable, and the message
opens in the original view. The *original view* is whichever of the HTML and Plain modes applies: the stored preference
when both exist, otherwise the one that does. Choosing HTML or Plain is the always-accessible way back to the original.

The stored HTML/Plain preference (`preferredBodyView`) keeps its meaning and is updated only by choosing HTML or Plain.
The custom mode is never stored as a preference: it is the default for each message with an available selection, and
opening another message starts from its own default.

The external-images bar belongs to the HTML mode and is shown only there. The warning banner and the attachment list
stay outside the renderer frame, so attachments remain downloadable in every mode. In a thread, only the message open in
the main view runs its renderer; expanded messages in the thread strip show the original, so at most one invocation runs
at a time.

On missing code, unsupported protocol, oversized or malformed input, timeout or runtime failure, show a short
explanation and the original view. The custom option of the view control then stays visible but disabled, with the
explanation and Retry beside it, so the failure does not look like a missing renderer selection; it stays disabled until
Retry or until the message is opened again. Cancel is offered only while an invocation is in progress (acquiring input
or rendering), not after a failure. Neither control blocks ordinary reading or attachment downloads. Do not expose
message contents or attachment bytes in ordinary operational logs.

The message view offers a renderer selector including “None”. Selecting a renderer immediately opens its custom view;
None removes the custom option and returns to the original. An unavailable selection remains visible as an unavailable
option. For ineligible messages, non-null choices are disabled and None remains enabled. Rejected updates leave the UI
selection unchanged with an explanation.

Choosing HTML or Plain tears down the invocation; choosing custom again starts fresh. Cancel also switches to the
original without clearing the stored selection and leaves custom enabled for another attempt. Retry refreshes the
registry to discover revision changes after restart, acquires fresh input and creates a new invocation. The acquisition
and execution deadlines include missing load/ready events; any loading failure falls back to the original. Diagnostics
remain bounded plain text in a disclosure under the renderer area, never persisted or sent to the server.

The folder multi-select offers “Reapply renderer rules”, disabled whenever any selected message is known to be
ineligible, including in Drafts and Scheduled.

## Browser demo

`-demo-server` and `-demo-bundle` reject `-renderers`; no renderer is bundled and the dataset has no selections. This is
an accepted divergence in [REQUIREMENTS.md](REQUIREMENTS.md#demo-mode). The demo backend mirrors an empty registry:
listing returns `[]`, renderer filters and non-null explicit selections are rejected as unregistered, and clearing
returns 204 for any existing message. Unavailable stored selections show the original with an explanation.

The demo store knows the renderer action and fields. Reapplication follows the same eligibility, raw-header parsing,
bulk validation and atomicity rules. With no renderer rules it clears selections; imported unavailable renderer actions,
if present, still store their identifier as server reapplication does. Missing and invalid requests use the server's
errors.

## Verification

Go coverage checks registration validation and immutable snapshots, script embedding, frame authentication/headers, CSRF
rejection, mode restrictions, filter ordering and stop/drop behavior, atomic persistence, duplicate delivery, import
exclusion, explicit selection and reapplication without unrelated actions. Maintain header-parsing parity between
delivery and reapplication, and cover registration removal and revision changes.

Frontend and browser tests cover exact input boundaries and missing-length responses, cancellation and deadlines,
protocol spoofing and stale traffic, log/output limits, fallback and trusted-UI accessibility. Hostile fixtures test
parent/API/resource access and self-navigation by both location assignment and links. Navigation tests assert teardown
and document possible outgoing requests rather than claiming containment. Each first-party renderer's specification
states its own tests; see [DMARC](renderers/dmarc.md#verification).

Run `./build.sh && ./test-e2e.sh`. The E2E script builds a temporary registry from `renderers/dmarc/` and
`e2e/fixtures/renderers/hostile/`, starts a fresh server with `-renderers`, and removes the registry on teardown. Keep
the requirements, architecture, schema snapshot and generated API contracts consistent when behavior changes.
