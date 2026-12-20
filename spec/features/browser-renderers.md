# Custom browser renderers

## Purpose

Allow owner-installed JavaScript to present selected received messages in a custom view. For example, a DMARC
renderer reads a ZIP attachment containing XML and presents a report table instead of the ordinary message body.
The mechanism is generic; MyMail does not interpret DMARC reports itself.

This feature transforms presentation only. It does not rewrite original messages or perform unattended automation.

## Registration and configuration

The administrator installs renderer code and dependencies through local server configuration, separately from filter
editing. All dependencies are supplied locally; execution must not fetch remote code.

Renderers are registered with a new `-renderers DIR` flag. Each subdirectory of `DIR` is one registration, containing
a `manifest.json` and the JavaScript files it names:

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

- **`id`:** the stable identifier; matches `^[a-z0-9][a-z0-9-]{0,63}$` and is unique within `DIR`. Filter and
  selection requests with any other value get 400.
- **`name`:** the display name shown in the UI.
- **`revision`:** an opaque string chosen by the administrator, matching `^[A-Za-z0-9._-]{1,64}$`, except that the
  two strings `.` and `..` are rejected: as a path segment of the frame URL they are dot-segments, which URL
  resolution removes, so the frame would be unreachable. Every other string of dots (`...`, for example) is valid. It
  does not affect stored selections; existing messages always run the currently installed revision. It versions the
  frame's URL and, in future, forms part of a cache key.
- **`protocol`:** a positive integer declaring the protocol version the renderer implements. The host currently
  supports only `1`; other positive versions are accepted at startup but are unavailable and never executed.
- **`permissions`:** the input permissions (see "Rendering lifecycle and interface"). `raw` is the only one, default
  `false`.
- **`scripts`:** relative paths of classic scripts inside the subdirectory, run in order in one global scope. Paths
  must not escape the subdirectory. Syntax that is only valid in an ECMAScript module — an `import` or `export`
  declaration, `import.meta` or top-level `await` — is rejected at startup, as decided by the JavaScript parser
  (esbuild), not by a text search, so the same words in strings, templates, regular expressions and comments are
  fine. A dynamic `import()` is classic-script syntax and is accepted, but the frame's CSP blocks every module load,
  so it always rejects at run time.

The registry is read and validated once, at server startup; changing it requires a restart. A registry that fails to
parse or validate (unknown fields, a duplicate `id`, a missing script, a bad pattern) stops startup with an error,
following the strict pattern of the htpasswd file. Only server mode accepts `-renderers`; every other mode
(including `-lda`, `-demo-server` and `-demo-bundle`) rejects it. Delivery stores identifiers only and never reads
the registry.

A renderer is *available* when it is registered and declares a protocol version the host supports. Otherwise it is
*unavailable*. There is no separate enable/disable switch; removing a registration is how a renderer is disabled.

Execution limits are fixed by the host (see "Isolation and limits"); registrations cannot change them.

The authenticated UI can list registered renderers and select one in a filter. It cannot install code, edit executable
source or grant additional capabilities. API-token and MCP access must not implicitly gain code-installation rights.
Registration details and protocol schemas must be documented as part of implementation.

## Filter and message semantics

Add a filter action `use_renderer`, displayed as “Use custom renderer”, referencing a registered renderer identifier
in a new `renderer_id` field (required for that action and null otherwise, like `folder_id` for `move`).
Existing matching criteria, position ordering and stop semantics remain unchanged.

A filter still has exactly one action, so routing a message and selecting a renderer for it takes two filters. In
the filter editor, choosing “Use custom renderer” unchecks `stop` by default (the API and database default stays
`true`), because a stopping renderer rule would prevent a later `move` rule from running. REQUIREMENTS.md gets this
worked example: a renderer filter “From domain `example.com`, use custom renderer DMARC report, stop off” placed
before “From domain `example.com`, move to DMARC”.

- Matching selects a renderer without changing folder, read state or message contents.
- The last matching renderer action wins. A stopping rule prevents all subsequent rules from running.
- A later drop discards the message and its renderer selection.
- Persist the selected identifier atomically with message insertion: it is a column written by the same `INSERT`
  as the message. Duplicate delivery creates no new selection (duplicates return before insertion today).
  Delivery through `-lda` and through the LDA socket share one code path and behave identically.
- Imports do not apply filters and therefore do not automatically select a renderer.
- Editing a filter does not retroactively change stored selections.
- Creating or updating a `use_renderer` filter validates that the identifier is registered (400 otherwise). If a
  registration later disappears, delivery still stores the identifier (it has no registry access), and the filter
  list shows the filter with a warning indicator, as for a `move` filter whose folder was deleted. Saving it again
  requires choosing a registered renderer or another action.
- Allow explicit renderer selection or clearing on existing messages and explicit reapplication of renderer rules.
  Explicit selection of an unregistered identifier is rejected with 400.
  Reapplication accepts an explicit selection of stored message IDs and recomputes the selection from scratch,
  clearing it if no renderer matches. Evaluate every rule for matching and stop boundaries, but apply only renderer
  actions. Do not discard stored mail or execute move, trash, mark-read or future server-processor actions.
  - A matching drop ends evaluation, whatever its `stop` flag, and clears the selection, as at delivery, where a
    dropped message ends evaluation and has no selection. The message itself is kept.
  - Matching uses the same inputs as delivery: the From, To/Cc and Subject parsed from the stored raw message, so
    that a message with repeated or malformed From headers matches in reapplication exactly as it did at delivery.
    Reapplication parses only the header, with the same code delivery uses for those fields; it does not parse
    MIME bodies or sanitize HTML, since it runs under the database writer lock for up to 1000 messages.
- A missing or unavailable renderer never causes message loss. Preserve the identifier and offer the original view.
- **Eligibility:** setting a non-null selection or reapplying rules requires stored raw content (`raw IS NOT NULL`)
  and a message outside Drafts (3) and Scheduled (5). Reject ineligible messages with 400, all-or-nothing for bulk
  reapplication. Clearing a selection is allowed on any existing message, regardless of eligibility. Selections
  survive moves, including to Trash and Junk; only eligible messages execute a renderer. Replies and forwards
  never inherit a selection. A sent copy delivered back through the LDA is filtered like any other delivery.
- Renderer output is never indexed for search, quoted in replies or forwards, or printed in place of the message.

A message can independently have a renderer selection and server-processing jobs when that later feature exists.

### API

Changes to `openapi.yaml` (and the regenerated `internal/api` and `web/ts/api/types.ts`):

- `GET /renderers` — list registrations: `id`, `name`, `revision`, `protocol`, `permissions` (including the effective
  `raw` boolean), `available`.
- `Filter` / `FilterRequest` — new action value `use_renderer` and nullable `renderer_id`.
- `MessageDetail` — nullable `renderer_id` and boolean `renderer_eligible`, computed from raw presence and folder.
- `PUT /messages/{id}/renderer` with `{"renderer_id": string | null}` — set or clear the selection.
- `POST /messages/reapply-renderers` with `{"ids": [...]}` — the existing bulk rules apply: at most 1000 IDs,
  all-or-nothing, 404 if any ID is missing.

API tokens already get 403 on every route outside their allowlist, so none of the new operations is reachable with a
token; a test pins this. The read-only `renderer_id` field on `MessageDetail` is visible to token readers of an
allowed message (and passes through `mymail-mcp` unchanged); it is a field, not an operation, and the shared MCP
contract needs no change.

### Storage

A schema migration adds nullable `filters.renderer_id` and `messages.renderer_id` (TEXT, no foreign key, because the
registry is not in the database). `spec/schema.sql` is regenerated in the same commit.

## Rendering lifecycle and interface

Run JavaScript on demand when the user opens the custom view, never during delivery. No durable execution queue is
needed. Existing messages use the currently installed revision of their selected renderer.

Use a versioned, read-only input contract containing only the selected message's metadata, bodies and attachment
descriptors/bytes. Attachments have stable identifiers; original filenames are metadata, never paths. Raw RFC 5322
input is supplied only when the registration declares `"raw": true`; it is not an automatic part of every invocation.
Everything else in the contract is always supplied. The input contract (protocol version 1):

- **Metadata:** `id`, `message_id`, `subject`, `from_addr`, `to_addr`, `cc_addr`, `date`, `warnings` and
  `sender_authentication`, with the meaning they have in `MessageDetail`.
- **Bodies:** the stored `body_text` and the stored sanitized `body_html`, not the link-rewritten output of
  `/messages/{id}/body`.
- **Attachments:** descriptors with the existing attachment `id` as the stable identifier, plus `filename`,
  `content_type` and `size`; the bytes of every attachment are supplied as `ArrayBuffer`s.
- **Raw:** the bytes of `/messages/{id}/raw`, only with the raw permission.

The parent page obtains attachment bytes and the raw message through the existing authenticated routes
(`/attachments/{id}`, `/messages/{id}/raw`) and transfers them over the message channel; the frame itself makes no
request to MyMail. If the total input would exceed the input limit, the renderer is not started and the original
view is shown with an explanation.

The host supplies input through a narrow, versioned messaging protocol. Renderers cannot request other messages,
obtain mailbox credentials or use the authenticated API. Validate message types, payload sizes and invocation identity;
ignore messages from stale invocations. Use a dedicated message channel with an authenticated bootstrap to the exact
frame; opaque origins alone cannot identify a sender. The bootstrap works as follows:

1. For each invocation the parent generates a random invocation id and creates a `MessageChannel`.
2. After the frame's `load` event, the parent sends
   `{type: "init", invocation, protocol}` with `postMessage` to that frame's `contentWindow`, transferring `port2`.
   The target origin is `"*"` because the frame's origin is opaque.
3. The bootstrap accepts only the first `init` whose `event.source === window.parent`, and from then on talks only
   over the transferred port.
4. The parent accepts traffic only on `port1`, and only messages carrying the current invocation id.
5. Teardown closes the port and removes the frame.

Acquire and validate all input before creating the frame. Input acquisition has a 30-second wall-clock deadline;
on expiry abort downloads and fall back with a retryable explanation. After input acquisition, the 10-second
execution deadline starts at frame creation, covering document loading, handshake and initial rendering. A missing
load or ready message therefore times out. Unknown renderer IDs or revisions on the frame route return 404, never
the application shell. On frame loading failure, fall back; Retry refreshes the registry before acquiring input so
an already-open page can discover a changed revision after a server restart.

### Protocol version 1 execution

Each registration must define `window.renderMessage(input, root, context)`, returning a value or Promise. The host
bootstrap creates an empty root element and calls this function exactly once after receiving input. Renderer scripts
must define this entry point without starting message processing at script load. They manipulate only their frame's
DOM; no HTML result is returned to the parent. The context exposes `log(level, text)` with levels `info`, `warn` and
`error`. The bootstrap forwards these as log messages and catches synchronous exceptions and Promise rejections.

After the bootstrap accepts `init`, it sends `{type: "ready", invocation, protocol: 1}` over its port. The parent
then sends `{type: "input", invocation, protocol: 1, input}` once, transferring attachment and optional raw buffers.
`input` contains `metadata`, `body_text`, `body_html`, `attachments` (each descriptor plus `data: ArrayBuffer`), and
`raw: ArrayBuffer` only with permission. Metadata and nullable fields use their MessageDetail types. When the entry
point resolves, the bootstrap sends `{type: "complete", invocation}`. On failure it sends
`{type: "error", invocation, text}`; logs use `{type: "log", invocation, level, text}`. All messages are objects;
reject invalid types, fields, versions, duplicate lifecycle transitions and oversized messages. No other message types
or mailbox commands exist. Diagnostics are plain strings; their size is measured in UTF-8 bytes.

The 10-second deadline starts at frame creation, including document loading and bootstrap. Completion ends the
initial-render deadline; interaction and renderer event handlers may continue until teardown. Errors after completion
still trigger fallback. This is cooperative execution: the 4 MiB output budget is the UTF-8 size of the root's
serialized HTML, which renderer code must keep within the limit, including subsequent interactions. It is not a hard
host-enforced memory or DOM quota. No output HTML crosses the channel, so the 1 MiB message limit does not conflict
with this budget. Bootstrap errors and uncaught runtime errors trigger the same failure handling.
The bootstrap checks serialized root size when rendering completes and after DOM mutations (batched per event-loop
turn); exceeding the budget sends an error and triggers fallback. This cooperative check cannot prevent transient
allocation, main-thread blocking or deliberate interference by renderer code in the same frame.

Lifecycle states are waiting-ready, rendering, interactive and terminal. Exactly one ready message advances
waiting-ready to rendering and causes input transfer; exactly one complete advances rendering to interactive.
Errors in rendering or interactive cause fallback and terminal teardown. Logs are allowed in rendering and
interactive. A current-invocation protocol violation, including a duplicate ready/complete or an oversized message,
causes fallback and teardown. Stale invocation messages are ignored. Terminal invocations have their ports closed;
no later traffic can restore them. Logs over their cumulative budget are dropped without failing the invocation.

Renderers may generate interactive HTML within their isolated presentation area. Returned data, errors and logs are
untrusted. Never insert renderer HTML into the application DOM or interpret output as mailbox operations.
Renderer errors and logs are kept as bounded plain text in a collapsible diagnostics disclosure under the renderer
area. They are never sent to the server and never persisted.

The renderer area has a fixed size: the frame fills the available height of the message pane and scrolls
internally. There is no resize message in the protocol.

Rendering is initially ephemeral. A future cache must include input content, configuration and renderer revision in
its key, and be invalidated when any changes. Changing messages or closing the view terminates the old invocation
and prevents its output from appearing in another message's view.

## Isolation and limits

Execute in a sandboxed frame with an opaque origin, scripts enabled only as required, and no same-origin privilege.
MyMail's ordinary message-body frame remains separate.

The sandbox and CSP restrict parent DOM access, storage access, API reads, network APIs, external subresources,
popups, forms, downloads and top-level navigation. Renderer code must not be able to loosen the initial document's
policy. No network API capability is provided. However, a sandboxed frame can navigate itself, including through
`location` assignments or clicked links, and that navigation can send a network request before the host detects it.
This direct disclosure channel is an accepted limitation for owner-installed code, in addition to covert channels;
this design does not safely contain hostile renderer code. Renderers must never navigate or create external links.
After the initial frame load, any further load triggers teardown and fallback, without sending another init or input.
This detection does not prevent the navigation request. Navigation *before* the initial load completes (a renderer
script that assigns `location` while loading) is not detected at all: the host cannot tell which document fired the
first `load` event, so the replacement document receives init, the message port and the input, as the renderer's own
document would have. This, too, is accepted as part of not containing hostile renderer code; it adds no capability
that renderer code does not already have, since that code could send the input itself by navigating after receiving
it. Document this limitation and supported browsers. Renderers
must escape or sanitize message-derived HTML. All frame messages remain untrusted even after bootstrap.

**Code delivery.** At startup the server builds one bootstrap document per registration, with the host's bootstrap
script and all of the renderer's `scripts` inlined, and serves it at `/renderers/{id}/{revision}/frame.html`. The
initial document therefore needs no subresource requests. Its CSP is
`default-src 'none'; script-src 'sha256-…'; style-src 'unsafe-inline'; img-src data: blob:; sandbox allow-scripts;
frame-ancestors 'self'`, with a hash for each inline script. `worker-src` is `'none'`: renderers cannot start
workers.

The iframe carries `sandbox="allow-scripts"` and nothing else. The bootstrap route lives outside `/api/v1`, behind
full-access authentication like the static UI, so API tokens cannot reach it. It overrides the server's default
security headers the way `/messages/{id}/body` does: `X-Frame-Options: SAMEORIGIN` instead of `DENY`, plus the CSP
above. A request from the frame would carry `Origin: null`, which the CSRF middleware rejects for state-changing
requests; a test pins this.

**Execution model.** All renderer code runs on the frame's main thread. Timeout and cancellation remove the frame
and close its port. This is best effort: a frame often shares a thread with MyMail's own page, so a synchronous loop
in a renderer can freeze the whole UI until it ends, and the host cannot pre-empt it. Browser CPU and memory isolation
has practical limits; this feature must not claim hard OS-level resource quotas or safe execution of arbitrary
hostile code. Code is owner-installed, but message input is hostile, so renderers must keep their own processing
bounded and yield regularly.

**Limits.** Fixed by the host, not per registration:

| Limit | Value |
|---|---|
| Total input (metadata, descriptors, bodies, attachments, raw) | 16 MiB |
| Execution time, from frame creation until completion | 10 s |
| Output HTML (cooperative renderer budget) | 4 MiB |
| Logs | 200 entries or 64 KiB, whichever is reached first; later entries are dropped |
| One protocol message | 1 MiB (the input transfer excepted) |

Format-specific parsers must impose their own limits. A DMARC example must bound ZIP entry count, actual expanded
bytes, XML depth and report records, reject unsafe paths, and disable external entity/resource resolution. Archive
metadata alone is insufficient to enforce decompression limits.

**DMARC example.** The repository ships an installable example in `examples/renderers/dmarc/`, which the end-to-end
tests also use. It parses the ZIP container and the XML itself (inflating with `DecompressionStream`), with no new
third-party code. It accepts exactly one ZIP attachment containing exactly one XML report file; other non-ZIP
attachments may be ignored, but multiple ZIP attachments or multiple report files fail with an explanation. Limit
archives to 16 entries (including directories), 8 MiB actual expanded bytes across all entries, XML depth 32 and
10,000 report records. Bound decompression as bytes are produced, regardless of declared sizes. Accept only stored
and deflate compression; reject encryption, ZIP64, multipart archives, unsafe paths, malformed headers, size or CRC
mismatches and unsupported methods. Do not extract files to disk.

Parse a bounded UTF-8 XML subset in JavaScript, without DOMParser or third-party code: allow the XML declaration,
elements, quoted attributes, comments, CDATA and predefined/numeric character references; reject DTDs, entity
declarations, other processing instructions, invalid nesting and invalid references. Require a `feedback` root and
valid DMARC record fields; ignore unknown elements subject to the same depth and byte limits. Display one row per
record with source IP, message count, disposition, and policy-evaluated SPF/DKIM results. Missing or invalid required
fields cause fallback rather than silently showing a partial report. Render all report values as text.

A ZIP candidate has a case-insensitive `.zip` filename suffix, MIME type `application/zip` or
`application/x-zip-compressed`, or a ZIP local-header signature at byte zero. Count candidates before parsing;
a candidate with malformed ZIP data fails rather than being ignored. Parse the central directory and cross-check
local headers and expanded data; accept data descriptors (flag bit 3) and validate their values against the central
directory. Reject conflicting or overlapping entry ranges. Accept a UTF-8 BOM, but reject any XML declaration naming
an encoding other than UTF-8. Every non-directory entry must be the single XML report; directory entries carry no
expanded data. The XML filename must end in `.xml`, case-insensitively.

Required record paths under `feedback/record` are `row/source_ip`, `row/count`,
`row/policy_evaluated/disposition`, `row/policy_evaluated/spf` and `row/policy_evaluated/dkim`.
Require exactly one of each, allowing surrounding whitespace in scalar text. Source IP must be a valid IPv4 or IPv6
literal; count is a decimal integer from 0 through 9007199254740991; disposition is `none`, `quarantine` or `reject`;
SPF and DKIM are each `pass` or `fail`. Require at least one record; metadata and published-policy sections are
optional and not displayed. Any exceeded parser limit, including record count, fails the entire rendering; do not
truncate or display partial results.

## User experience

Show the selected custom view by default when available. MyMail's sender identity, authentication/security warnings
and message controls, including the view control below, remain outside the renderer area. The renderer cannot
replace or hide this trusted application UI.

The custom view is a third mode of the body view control. Today that control is a binary HTML/Plain switch shown only
when a message has both bodies; it becomes a segmented control (a radio group) offering one option per available mode:
HTML when `body_html` is nonempty, Plain when `body_text` is nonempty or both bodies are empty (showing an empty body,
as the message view does today), and the custom view when the message has a renderer selection. There is therefore
always at least one original option. The control is shown whenever it offers at least two options. The custom option
is labelled with the renderer's `name` (for example “DMARC report”), not a generic “Custom”, so that the HTML and
Plain options read as the message itself; an unregistered identifier is used as the label. When the renderer cannot
run — unregistered, unavailable, or the message has `renderer_eligible: false` — the custom option is shown disabled
and marked unavailable, and the message opens in the original view. The *original view* is whichever of the HTML and
Plain modes applies: the stored preference when both exist, otherwise the one that does. Choosing HTML or Plain is the
always-accessible way back to the original.

The stored HTML/Plain preference (`preferredBodyView`) keeps its meaning and is updated only by choosing HTML or Plain.
The custom mode is never stored as a preference: it is the default for each message with an available selection,
and opening another message starts from its own default.

The external-images bar belongs to the HTML mode and is shown only there. The warning banner and the attachment list
stay outside the renderer frame, so attachments remain downloadable in every mode. In a thread, only the message open
in the main view runs its renderer; expanded messages in the thread strip show the original, so at most one
invocation runs at a time.

On missing code, unsupported protocol, oversized or malformed input, timeout or runtime failure, show a short
explanation and the original view. The custom option of the view control then stays visible but disabled, with the
explanation and Retry beside it, so the failure does not look like a missing renderer selection; it stays disabled
until Retry or until the message is opened again. Cancel is offered only while an invocation is in progress (acquiring
input or rendering), not after a failure. Neither control blocks ordinary reading or attachment downloads. Do not
expose message contents or attachment bytes in ordinary operational logs.

The message view offers a renderer selector (including “None”) for explicit selection. The folder view's existing
multi-select gains a “Reapply renderer rules” bulk action.

## Verification and completion

Test filter ordering, stop/drop interactions, persistence, duplicate delivery, import exclusion and explicit selection.
Test that reapplication cannot run unrelated actions. Cover missing registrations and revision changes, including
that a changed revision makes an existing message run the new code.

Browser tests must exercise hostile renderer attempts at parent/API access, network/resource loading and navigation,
protocol spoofing, stale results, cancellation, malformed attachments and fallback. Explicitly test self-navigation
via both location assignment and links, documenting the possible outgoing request and checking teardown rather than
asserting network containment for navigation. Verify security warnings and the
original view remain accessible. Include the DMARC example with decompression and XML limit cases. `test-e2e.sh`
starts the server with `-renderers` pointing at a temporary registry assembled by copying the DMARC example and
the hostile fixture from `e2e/fixtures/renderers/hostile/`. Remove the temporary registry on teardown. Registration
directories themselves must be real directories, not symlinks; symlink entries at the registry root are rejected.

Implementation must update REQUIREMENTS.md, ARCHITECTURE.md and the OpenAPI contract where applicable, regenerate
API code, and document registration, protocol schemas, concrete limits and supported browsers. This document records
planned behavior rather than changing the current functional requirements before implementation. In particular,
REQUIREMENTS.md § Out of Scope lists “Inline attachment preview (only download is provided)”; implementation must
narrow that entry to built-in previews, since a renderer may present attachment content.

## Integration boundaries

Delivery stores identifiers without loading executable code or requiring registry access. Filter editing validates
registrations on the server.

**Browser demo mode has no renderers.** `-demo-server` and `-demo-bundle` reject `-renderers`, and no renderer is
bundled. The demo still mirrors the server with an empty registry: `GET /renderers` returns an empty list, a
`use_renderer` filter is rejected as unregistered, and the demo's `FILTER_ACTIONS` and store
(`web/ts/demo/api.ts`) know the new action and fields. A message that somehow carries a `renderer_id` shows the
original view with the “unavailable renderer” explanation. The demo dataset contains no selections. List the absence
of renderers as an accepted divergence in REQUIREMENTS.md § Demo Mode. The demo implements both mutation routes:
non-null explicit selection is rejected as unregistered; clearing returns 204 for any existing message. Reapplication
uses the same eligibility, parsing, bulk validation and atomicity rules, applying only renderer actions against its
stored filters. With no such filters it clears selections; imported unavailable renderer actions, if present, still
store their identifier just as server reapplication does. Missing messages and invalid requests use server errors.

Selection changes require full authenticated UI authority initially. API tokens and MCP gain no new operations
implicitly; any later exposure requires explicit authorization design and review of the shared MCP contract.

## Implementation clarifications

Registration names must be nonempty strings, and `scripts` must be a nonempty ordered list of UTF-8 JavaScript
files. Reject duplicate JSON keys and unknown manifest or permission fields. Ignore ordinary files directly in the
registry root; each directory must contain a valid manifest. Resolve script paths and symlinks before checking
containment, and accept only regular files whose resolved paths stay inside their registration directory.
Read all executable bytes at startup and serve that immutable snapshot until restart. Frame responses use
`Cache-Control: no-store`, including when an administrator reuses a revision across restarts. Inline script embedding
must preserve script semantics even for source containing `</script>`; naive insertion into HTML is forbidden.
Include an embedding regression test.

Input accounting uses UTF-8 byte lengths for bodies (null counts as zero), plus actual attachment and optional raw
byte lengths. Metadata and descriptors travel in the same input envelope and count toward the 16 MiB limit using
the UTF-8 length of their JSON representation. Exactly 16 MiB is allowed. Reject overflow before starting execution.
Bound actual response reads against the remaining budget rather than trusting Content-Length or attachment sizes;
cancel outstanding downloads on overflow, cancellation or message changes. Cover exact-boundary and missing-length
responses in tests.

Reapplication evaluates one consistent snapshot of the filters. Validate and parse all selected messages before
committing any changes, and update selections in one transaction that detects concurrently deleted messages.
A stored raw message whose header cannot be parsed fails the entire request with 400 and leaves every selection
unchanged. (Only the header is parsed; see "Filter and message semantics".)
Concurrent deletion yields 404 with no partial changes. Both selection mutation endpoints return 204 without a body.
Reapplication rejects an empty ID list with 400, matching existing bulk API routes. Duplicate IDs identify the same
message once; the 1000-ID cap applies to the submitted list before deduplication. Actions other than `use_renderer`
require `renderer_id` to be absent or null; `use_renderer` requires a non-null registered identifier.

Selecting a renderer immediately opens its custom view; selecting None removes the custom option from the view control
and returns to the original view. Retry creates a fresh invocation with freshly acquired input and re-enables the
custom option. Cancel, during an invocation in progress, selects the original view in the view control without
clearing the stored selection; the custom option stays enabled, and choosing it starts a fresh invocation. The
selector preserves an unavailable selected identifier as an unavailable option rather than displaying None. Choosing
HTML or Plain tears down the custom invocation; choosing the custom option again starts a fresh one.

For messages with `renderer_eligible: false`, disable non-null selection options while preserving an existing
selection as an unavailable option; None remains enabled for clearing. Disable the reapply action when any selected
message is known to be ineligible, including in Drafts and Scheduled. The server always validates eligibility,
including races and selections spanning folders; a rejection leaves the UI selection unchanged and explains why.
