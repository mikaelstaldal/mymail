# Custom server processors

Status: planned. The independent [browser renderer](../browser-renderers.md) feature is implemented; it is not a
prerequisite for executing processors, but its conventions (catalog validation, filter action rules, bulk endpoints) are
reused below. On implementation this document moves to `spec/server-processors.md`, beside the renderer specification,
and its relative links are updated with it.

## Purpose and trust model

Run owner-installed code automatically on selected received messages. For example, the first-party [DMARC
processor](processors/dmarc.md) imports DMARC aggregate reports into a separate report database. MyMail's execution
framework remains independent of any particular message format: interpreting a format is processor code, whether
first-party or third-party, and a processor may be written in any language.

Installed code is administrator-trusted; all message headers, bodies, attachment names and bytes are hostile input.
Parser vulnerabilities must not give the processor access to the mailbox database or MyMail's credentials.

## Registration

Administrators install processors into the runner's processor registry, separately from filter editing. As for [browser
renderers](../browser-renderers.md#installation), the registry is a directory with one real subdirectory per
registration, named after its identifier and holding a `processor.json` definition plus the code it runs:

```text
/opt/mymail-runner/processors/
  dmarc/
    processor.json
    mymail-processor-dmarc
  example-python/
    processor.json
    main.py
```

A definition specifies identifier, display name, revision, protocol version, command (a fixed argument array), input
permissions, execution limits, the names of its authorized output destinations and retry policy. The command's first
element is either a path relative to the registration directory (resolved against that directory, never searched for
on `PATH`), or an absolute path to an interpreter or runtime that the deployment provides (for example
`["/usr/bin/python3", "main.py"]`). Nothing in the definition depends on the language the processor is written in. Pin
executable code and dependencies to the revision: code inside the registration directory is covered by the revision,
and an interpreter or library outside it must be pinned by the deployment (vendoring dependencies into the directory is
preferred). Changing code without changing its revision is not supported. An (identifier, revision) pair is immutable
once published. Because the registry holds one directory per identifier, an identifier has at most one revision that is
not marked removed: its *current revision*.

Everything deployment-specific lives in the runner's configuration file, not in `processor.json`, so a definition can be
copied into the registry unchanged: the registry directory, the filesystem path bound to each (identifier, destination
name), and the identifiers the administrator has disabled.

The exact schemas are documented with the implementation, like the renderer manifest, and are required deliverables of
it: `processor.json` (including the individual input permissions, such as bodies, attachments and raw), the runner
configuration file, the per-attempt input `manifest.json` with its generated file names, `result.json`, artifact naming
and content limits, log limits, and the MyMail↔runner protocol (see "Runner").

The UI selects registered names and inspects execution status. It cannot upload code, edit executable paths, construct
shell commands or broaden permissions. Do not implicitly expose installation through API tokens or MCP.

The runner executes arguments directly, without a shell. Never interpolate message data into commands, environment
variable names or filesystem paths. Begin with a minimal explicit environment and no inherited credentials.

## Filter and delivery semantics

Add `run_processor`, displayed as “Run processor”, referencing a registered processor. Preserve existing filter
matching, ordering and stop semantics. The action leaves folder and read state unchanged.

- Multiple matching rules for the same processor create one job per received message.
- Different processors create independent jobs; execution order is not guaranteed.
- A matching drop reached before a stop boundary prevents all processing jobs for that delivery, wherever it occurs in
  filter order (drop ends evaluation immediately and stores nothing).
- Imports do not trigger processors. Reprocessing existing mail is explicit.
- A browser renderer selection and processor jobs may coexist independently.

Evaluate filters during delivery, then insert the message, attachments and jobs in the same SQLite transaction. Filters
may still be loaded and evaluated before the transaction, as today; the processor identifiers they name are resolved
against the catalog inside it. Acknowledge successful delivery only after commit. The duplicate-delivery path must not
enqueue duplicate jobs: insert jobs only when the message insert actually added a row, and read the catalog entries and
capacity counters inside the same transaction. Capacity limits never reject delivery (see "Capacity and operations").
Socket delivery may wake the server's worker in-process; direct `-lda` delivery is a separate process and is picked up
by polling. Never execute custom code inside the delivery transaction or require it to finish before acknowledging
mail.

Snapshot the bound catalog entry (identifier, revision, protocol version, input permissions, limits and retry policy)
into each job. The bound revision is the identifier's current revision at enqueue or, when every revision of the
identifier is marked removed, its most recently published one. A disabled, removed or otherwise unavailable revision
blocks execution visibly; never silently substitute a different revision. A dangling filter registration must remain
visible and must not silently lose a matching processing request: record blocked work with the delivery. Only an
identifier absent from the catalog altogether (possible only through manual SQL or a restored database, since catalog
rows are never deleted) creates unbound blocked work.

## Durable execution

Persist jobs with stable identifiers, message/input references, processor revision, state, attempt count, next attempt,
lease owner/expiry, fencing token, cancellation-requested flag, timestamps and bounded result/error information.
Persist attempt history, including binding changes, separately where needed for diagnosis. Jobs belong to one server
process: "multiple workers" means concurrent worker goroutines within the single server per data directory, and the
lease owner is a per-start UUID. Model these states and transitions:

| From | Event | To |
|------|-------|----|
| (enqueue) | bound revision available | pending |
| (enqueue) | revision unbound, disabled, removed or otherwise unavailable | blocked (reason `unavailable`) |
| (enqueue) | pending-job or retained-input limit reached | blocked (reason `overflow`) |
| pending | claim finds permitted input over the job's input cap | failed (reason `input_too_large`), without executing |
| pending | claimed by a worker | running |
| pending, retry-waiting | sync disables or removes the bound revision | blocked (reason `unavailable`) |
| running | result succeeded / skipped | succeeded / skipped |
| running | temporary failure, crash or timeout, attempts and age remaining | retry-waiting |
| running | permanent failure, invalid result, or retry budget exhausted | failed (reason `permanent`, `invalid_result` or `exhausted`) |
| running | runner rejects the bound (identifier, revision) | blocked (reason `unavailable`) |
| running | runner unreachable before the attempt starts | pending (claim released, no attempt counted) |
| running, cancellation requested | attempt ends succeeded / skipped | succeeded / skipped |
| running, cancellation requested | attempt ends any other way, or runner confirms cancellation | cancelled |
| retry-waiting | next attempt time reached | pending |
| retry-waiting | manual retry | pending (next attempt now, attempt count and retry age reset) |
| blocked (`unavailable`) | bound revision becomes available (sync) | pending |
| blocked (`unavailable`) | explicit binding, or bulk rebind to the current revision | pending (binding recorded in history) |
| blocked (`overflow`) | manual retry, if capacity now allows | pending |
| pending, retry-waiting, blocked | cancel, or permanent message deletion | cancelled |
| running | cancel, or permanent message deletion | running, cancellation requested |
| failed, cancelled | manual retry, bound revision available, capacity allows | pending (same job ID, attempt count and retry age reset) |
| failed, cancelled | manual retry, bound revision unavailable | blocked (reason `unavailable`) |
| failed, skipped, succeeded, cancelled | dismiss | removed from default views, kept until retention |

`skipped` is a successful outcome meaning "not applicable to this message". A cancelled job records reason `user` or
`message_deleted`. Cancellation requested is a persisted flag on a running job, not a separate state: an attempt that
nevertheless ends succeeded or skipped records that outcome, because its side effects happened; any other ending makes
the job cancelled, never retry-waiting. Manual retry keeps the job ID so destinations can still deduplicate; it is
refused with 409 when the message input no longer exists, or when capacity does not allow it. Cancel on a terminal job
means dismiss.

Moving pending and retry-waiting jobs to blocked when their revision is disabled or removed keeps "never silently
substitute" intact across upgrades: installing revision R2 of an identifier removes R1, and R1's outstanding jobs wait
visibly. The bulk rebind (see "HTTP interface") moves all of an identifier's `unavailable` blocked jobs to its current
revision in one explicit, recorded step; a single blocked job, including unbound work, can be bound to a chosen
installed revision.

A background worker claims eligible jobs atomically using short database transactions. Execute outside transactions.
After claiming, and outside the claim transaction, the worker reads the job's input (from the message rows, or from the
retained copy if the message has since been deleted) and sends it with the submission. Use expiring leases, heartbeats
and monotonically changing fencing tokens. Accept completion only from the current claim. Recover abandoned jobs after
restart or lease expiry, coordinating with the runner as described in "Runner". Standalone LDA delivery can enqueue
work while the server is stopped; processing resumes when the worker starts.

Provide at-least-once execution, not exactly-once external effects. Pass a stable job ID across attempts so destinations
can deduplicate. A processor can finish an external write and crash before recording success; leases cannot eliminate
that ambiguity. Explicit reprocessing creates a new job ID. Domain-level deduplication is also required when distinct
messages contain the same report.

Classify results as succeeded, skipped, permanent failure or temporary failure. Crashes and timeouts are recorded as
distinct attempt outcomes and count as temporary failures within the attempt cap. Retry temporary failures with
exponential backoff and jitter, a maximum attempt count and maximum retry age. Exhausted jobs remain visible for manual
retry or cancellation.

## Input and result protocol

The execution interface is language-neutral: a processor is a process that reads files and writes files, so it can be a
compiled binary or a script. Protocol version 1 provides, through a fixed minimal environment whose variable names come
from the protocol and the definition, never from message data:

- `MYMAIL_INPUT_DIR`: a read-only directory holding `manifest.json` and the permitted input under generated names;
- `MYMAIL_OUTPUT_DIR`: an empty writable directory for `result.json` and an `artifacts/` subdirectory;
- `MYMAIL_SCRATCH_DIR`: private bounded scratch space, discarded after the attempt;
- one `MYMAIL_DEST_<NAME>` path per authorized destination, `<NAME>` being the destination's name in the definition and
  the path the one the runner configuration binds to it.

`result.json` is authoritative only when the process exits with status 0. Exiting non-zero is a crash (temporary).
Exiting 0 without a valid `result.json` is a permanent failure with reason `invalid_result`, since a deterministic bug
would otherwise burn every attempt. Standard output and standard error are captured as bounded logs, never parsed as
results.

Define a versioned input manifest with job ID, attempt details, selected message metadata and attachment descriptors.
Message metadata reuses the browser renderer `Metadata` shape without `warnings`: phishing warnings are computed at
read time from contacts and identities, which delivery does not do. `sender_authentication`, stored at delivery, is
included. A revision declaring an unknown protocol version is unavailable, so its jobs are blocked. Supply only
explicitly permitted bodies, attachments and optional raw RFC 5322 input. Use generated attachment paths; original names
remain metadata. Present a read-only input snapshot and private bounded scratch space.

The result holds a bounded structured status (`succeeded`, `skipped`, `permanent_failure` or `temporary_failure`),
summary and optional artifacts. Validate every result. Logs, summaries and artifacts remain untrusted when displayed or
downloaded. No arbitrary HTML enters the application DOM: summaries and logs are shown as plain text only, and artifacts
are served under the same rules as attachments (REQUIREMENTS.md § "Attachment Download Security":
`Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment` with a
sanitized filename, `Content-Length`) and never rendered inline.

Initially, processors do not directly modify messages or receive mailbox API credentials. Any later capability such as
marking read after success requires a narrowly defined, host-validated result operation.

Protect input availability independently of ordinary message deletion. Cancel pending, retry-waiting and blocked jobs on
permanent deletion; retain private input for running jobs until they terminate, then clean it up. Cancellation of a
running job is best effort and cannot undo external side effects. Document retention for terminal jobs, artifacts and
attempts.

## Execution isolation

Start with ordinary native executables/scripts under OS-enforced isolation, launched through a dedicated runner with
minimal authority. Deployment must document a supported sandbox mechanism; the feature is opt-in and unavailable when
its required isolation cannot be established. Never silently fall back to an unrestricted child process.

Deny access to the mailbox database, home directory, server credentials and delivery socket. Mount code and input
read-only, use a private scratch directory, drop privileges and capabilities, and deny network access by default.
Explicit per-processor destinations may grant a dedicated writable directory/database or narrowly restricted service
access. Do not give the general mail server broad execution or sandbox-management privileges.

Enforce wall time, CPU, memory, process count, file descriptors, scratch bytes and output limits. Terminate the entire
process tree on timeout or cancellation. A timeout alone or a separate process under MyMail's user is insufficient.

A processor that parses archives/XML must also enforce expanded-byte, nesting and record limits and disable external
resource resolution. OS resource bounds complement these parser limits rather than replace them.

## Runner

This repository ships the reference runner, `mymail-runner`, built from `cmd/runner` by `build.sh` like the other
`cmd/` binaries, and specifies the protocol between it and MyMail here, as the renderer specification does for its
frame protocol. It reads its configuration file (see "Registration") and the registry it names.

The reference deployment runs it as an administrator-provisioned systemd service under a dedicated account, with
filesystem isolation and cgroup resource limits. That service owns the narrowly scoped authority to launch sandboxed
attempts. At start it verifies that the required isolation can be established and refuses to accept work otherwise.
Validate this deployment before enabling the feature. Alternative runners must satisfy the same isolation checks and
fail closed; the runner integration tests (see "Verification") are written so they can be pointed at one.

MyMail connects to a private UNIX socket and the runner authenticates it by peer credentials: it accepts only the UID
configured as MyMail's, and MyMail accepts only the runner's configured UID. MyMail cannot submit arbitrary unit
properties, paths or commands, only registered identifiers and bounded input. Protocol version 1 defines at least these
messages, each a length-prefixed frame whose exact encoding is a required deliverable:

- **Hello**, both directions: protocol version, and from the runner whether isolation is available. A version mismatch
  or unavailable isolation makes execution unavailable; MyMail keeps enqueueing and claims nothing.
- **Submit** (MyMail → runner): identifier, revision, job ID, attempt ID, fencing token, and the input, streamed in
  bounded chunks rather than buffered whole, given the 512 MiB memory target. The runner rejects an unknown or disabled
  (identifier, revision) and the job becomes blocked.
- **Cancel** (MyMail → runner): attempt ID; best effort.
- **Status** (MyMail → runner): attempt ID; the runner reports running, finished (with the result) or unknown.
- **Result** (runner → MyMail): job ID, attempt ID and fencing token, the attempt outcome (result, crash with exit
  status, timeout, or cancelled), bounded captured stdout/stderr and artifacts, also streamed in chunks. MyMail accepts
  it only for the current claim.

If the socket is unreachable, MyMail claims nothing; a submission that fails because the connection is lost before the
runner acknowledges it releases the claim without counting an attempt. Because the runner survives a MyMail restart,
recovery first asks the runner, by Status or Cancel, about each attempt MyMail still holds as running, and reclaims the
job only after the runner confirms the attempt is gone or its lease has expired.

## Capacity and operations

The feature is enabled by a server-mode flag naming the runner's socket (for example `-processor-runner SOCKET`,
rejected in other modes); without it no job is claimed. Disabling a revision through the sync step, or omitting the
flag, prevents new claims; running attempts are allowed to finish. Default to one concurrent execution with bounded
polling and prompt wakeup after enqueue. Multiple workers must still claim work safely. Bound pending-job count,
retained input bytes, logs, artifacts and historical retention.

The pending-job limit counts pending, retry-waiting and running jobs; blocked and terminal jobs do not count, so an
uninstalled processor cannot push every later job into overflow. The retained-input limit counts the bytes of input
copies retained for running jobs of deleted messages. Capacity never rejects mail. When enqueuing at delivery would
exceed either limit, the message is still stored and the job is recorded as blocked with reason `overflow`; the user
can retry or reprocess it later. Reprocessing at the limit likewise creates `overflow` blocked jobs. Manual retry is
capacity-checked in its own transaction and refused with 409 at the limit. Never acknowledge mail while silently losing
required work: the overflow is visible in failed/blocked counts. Only a genuine transient storage error rejects delivery
temporarily (exit status 75, `transient_error`). Existing queued jobs remain inspectable when processing is disabled.

Limits reuse existing values where they apply. A job's permitted input (only the bodies, attachments and raw it is
permitted, counted in actual bytes) is capped at 16 MiB, as for renderers, or at 64 MiB, the LDA message limit, when
the revision is permitted raw input. Over the cap the job fails with reason `input_too_large` before anything is
submitted. Summaries and per-attempt diagnostics are capped at 64 KiB. Retry policy (attempt count, backoff, maximum
age) is set per revision and capped by global maximums. The exact numbers, lease and heartbeat durations, artifact
limits and retention periods are documented with the implementation. Artifacts and captured logs are stored as bounded
BLOBs in the mailbox SQLite database and removed by retention.

MyMail's own logs never include message bodies, attachment bytes or secrets by default. Captured processor stdout and
stderr may echo hostile message content; store it bounded, treat it as untrusted and display it as plain text only.
Browser demo mode never executes server processors (see "Browser demo").

## HTTP interface

All paths below are relative to `/api/v1` and require full authenticated UI authority. None is in the API-token
allowlist or exposed through MCP: per-message processing status therefore has its own route rather than being a
`MessageDetail` field, which token readers can see. API tokens and MCP gain no operations implicitly; later exposure
needs explicit authorization design and review of the shared MCP contract.

| Operation | Contract |
|---|---|
| `GET /processors` | `{execution: {available: boolean, reason: "not_configured" or "runner_unavailable" or "isolation_unavailable" or "protocol_mismatch" or null}, processors: [{id, name, revision, protocol, permissions, enabled: boolean, removed: boolean}]}`, one entry per identifier's current revision, or its last revision when all are removed |
| `GET /processor-jobs` | Optional `state`, `processor_id` and `message_id` query filters, and `include_dismissed`. `{jobs: [...], counts: {failed: integer, blocked: integer}}`; not paginated, bounded by retention and by a documented maximum, most recent first |
| `GET /processor-jobs/{id}` | The job with its attempt history (outcomes, summaries, binding changes, artifact descriptors) |
| `GET /processor-jobs/{id}/attempts/{attempt}/log` | Captured output, `text/plain; charset=utf-8`, served like an attachment download |
| `GET /processor-jobs/{id}/artifacts/{artifact}` | Artifact download, under the attachment download rules above |
| `GET /messages/{id}/processor-jobs` | The message's non-dismissed jobs, same item shape as the job list |
| `POST /processor-jobs/{id}/retry` | Success 204; 409 when the input is gone, capacity does not allow it, or the state permits no retry |
| `POST /processor-jobs/{id}/cancel` | Success 204; dismisses a terminal job |
| `POST /processor-jobs/{id}/dismiss` | Success 204; 409 for a non-terminal job |
| `POST /processor-jobs/{id}/bind` | `{revision: string}`, for a blocked `unavailable` job, including unbound work; the revision must be catalogued and not removed; success 204 |
| `POST /processors/{id}/rebind-blocked` | Bind every `unavailable` blocked job of the identifier to its current revision; `{count: integer}`; 409 when the identifier has no current revision |
| `POST /messages/reprocess` | `{ids: [integer, ...], processor_id: string}`; success 201 `{job_ids: [integer, ...]}` |

`Filter` and `FilterRequest` gain a nullable `processor_id`, and `FilterAction` gains `run_processor`. Invalid
identifiers and requests return 400, missing jobs or messages 404, and state conflicts 409. The HTTP source of truth is
[openapi.yaml](../../openapi.yaml).

Explicit reprocessing accepts a selection of existing message IDs and a registered processor chosen by the user, without
reapplying filters. It binds the processor's current revision and creates new jobs with new IDs; if that revision is
disabled the jobs are created blocked (`unavailable`), as at delivery, and if the processor has no current revision the
request fails with 400. As for renderers, eligible messages have stored raw source outside Drafts and Scheduled; a
request takes 1–1000 IDs, is all-or-nothing, and returns 404 if any ID is missing and 400 if any is ineligible.
Reprocessing is allowed even when a non-terminal job already exists for the same message and processor.

Filter validation mirrors `use_renderer`: `run_processor` requires a catalogued `processor_id` (one with a current
revision, enabled or not), every other action requires it absent, and the filter editor defaults Stop to off for
`run_processor` (API and database defaults stay true) so that a later filter can still move the message.

## User experience

- **Settings → Processors** lists the catalog with each revision's availability, and a banner when execution is
  unavailable, naming the reason. Below it, the job list with state and processor filters, each job's attempt history,
  summaries and logs (plain text), artifact downloads, and retry, cancel, dismiss and bind controls, plus "Rebind
  blocked jobs" per processor. Add it to REQUIREMENTS.md § Settings Navigation.
- **Failed/blocked count:** a badge in a row of its own between the folder list and the sidebar footer, linking to
  Settings → Processors, and absent (not merely hidden) at zero. The row is a sibling placed before `.sidebar-footer`,
  outside both the folder list's scrolling region (so it stays visible) and the footer element. That keeps it out of
  `../mysuite/spec/sidebar-footer.md`, which governs the footer row, where Settings stays the only control, and the
  footer's (8, 8) window position and its place as a non-scrolling sibling of the scrolling region. Neither may change
  to make room for the badge row; `e2e/tests/sidebar-footer.spec.ts` must pass unchanged with the badge shown.
- **Message view:** a status line listing the message's jobs (processor name, state, summary), linking to the job.
- **Filter editor:** a processor picker for "Run processor", warning about a dangling or removed identifier as it does
  for a missing folder or renderer.
- **Folder multi-select:** "Reprocess with…", choosing a processor, disabled for ineligible selections like "Reapply
  renderer rules".

## Browser demo

The demo's processor catalog is empty, so, as for renderers, it rejects `run_processor` filters (the demo store still
knows the action and the `processor_id` field) and reprocessing with 400, returns empty job lists and a `GET
/processors` reporting execution unavailable, and answers every job-specific route with 404. The UI shows execution as
unavailable, and this accepted divergence is added to REQUIREMENTS.md § Demo Mode.

## First-party processors

This repository maintains processors of its own in `processors/`, one directory per processor, catalogued in a
`processors/README.md` modelled on [`renderers/README.md`](../../renderers/README.md). They are ordinary registrations:
the same `processor.json` schema, execution protocol, limits, sandbox and runner apply, with no host-side special case,
and a third-party registration can do anything they do. If a processor needs something the protocol does not offer, that
is a protocol change available to every registration.

- Each has its own specification of what it does with its input, in `spec/processors/<id>.md` once implemented (this
  draft keeps them in [`processors/`](processors/) next to it), linked from the catalog and from this document.
- First-party processors are written in Go, as `package main` in `processors/<id>/` of the main module, with
  `processors/<id>/processor.json` beside it. They may import the standard library, modules the repository already
  depends on, and a shared protocol helper package in `processors/internal/`; never MyMail's own `internal/` packages,
  which would give them knowledge of the mailbox database. The helper is a convenience, not the contract: the protocol
  is specified here, so third-party processors in other languages implement it directly.
- `build.sh` builds each as `mymail-processor-<id>` into its output directory and runs its tests with `go test ./...`.
  It also writes the processor's installable `processor.json` there, with the revision stamped from the commit being
  built, so every build of different code carries a different revision; a build from a working tree with uncommitted
  changes appends a hash of the processor's sources. The committed `processor.json` carries no real revision. Installing
  one means copying the built `processor.json` and binary into a registration directory of the runner's registry,
  exactly as for a third-party processor. Nothing is installed automatically.
- A test, like `TestFirstPartyRenderers`, loads every first-party definition and requires it to validate and to have
  tests. Go's `internal` rule does not stop `processors/<id>` (same module) importing the root `internal/` packages, so
  a test or a `depguard` lint rule enforces that no package under `processors/` does.
- `renderers/` and `processors/` are independent: a format may have both a renderer and a processor (DMARC does), but
  they share no code, as one runs in the browser and the other in the sandbox. Their specifications should share
  input-selection rules and limits by reference so the two accept the same inputs.

Current first-party processors:

- [DMARC report import](processors/dmarc.md): `processors/dmarc/`.

## Implementation decisions and integration boundaries

The runner owns the full definitions. An explicit administrator synchronization mode (for example `mymail
-sync-processors -data DIR CONFIG`, reading the runner's configuration file and every `processor.json` in the registry
it names) publishes only the non-secret fields (identifier, revision, protocol version, input permissions, destination
names, limits, retry policy) into SQLite. Like renderer registration, sync is all-or-nothing: it runs in one
transaction, and any invalid `processor.json` or configuration, or any change to these fields of an already-published
(identifier, revision), rejects the whole sync with a non-zero exit and no change. It requires a database created by
`-init` and, like the other administrative modes, rejects `-lda-socket`, `-processor-runner` and the demo flags.

Availability is separate and mutable: each published revision also has an enabled flag, which the sync sets from the
configuration's list of disabled identifiers, and a revision whose registration is gone from the registry stays in the
catalog marked removed (unavailable), so existing jobs and filters keep a resolvable reference. Within the sync
transaction, pending and retry-waiting jobs whose bound revision becomes disabled or removed move to blocked
(`unavailable`), and blocked `unavailable` jobs whose bound revision becomes enabled and present move to pending. Jobs
blocked with reason `overflow` are never unblocked automatically; manual retry moves them to pending only if the
capacity check, made in the same transaction, now allows it, and otherwise fails with 409. Both server and standalone
LDA read this catalog using only the data directory; executables, destination paths and secrets remain outside SQLite.
Delivery snapshots the catalog entry, not executable bytes. Automatic recovery must never silently change a bound
revision; only the explicit bind and bulk rebind operations do, recording the choice in history.

Disabling execution or lacking a required sandbox prevents claims but does not prevent durable enqueue. Matching
messages still commit with pending or blocked work (blocked `overflow` beyond capacity limits).

At enqueue, freeze the message metadata as a JSON metadata snapshot in the job (the per-attempt `manifest.json` is built
from it plus the attempt details) and reference the stored message and attachment rows rather than copying them. When a
message is permanently deleted, the deletion trigger (below) copies the permitted input of its running jobs into private
job storage (other non-terminal jobs are cancelled), and that copy is deleted when the attempt terminates. Count
retained copies against capacity; a trigger cannot reject a deletion, so retained copies may exceed the retained-input
limit, and the excess is still counted. Moving to Trash does not cancel jobs. Permanent deletion, including emptying
Trash/Junk, cancels pending, retry-waiting and blocked work and requests cancellation of running work; retain its input
until termination. Keep bounded terminal metadata without preventing message deletion. Cancellation is atomic with the
delete: a `BEFORE DELETE ON messages` trigger copies running jobs' input, cancels the other non-terminal jobs and sets
the cancellation-requested flag on running ones, so every permanent-deletion path is covered. It must run before the row
is deleted, because attachments cascade-delete with their message and are gone by the time an `AFTER DELETE` trigger
runs. `processor_jobs.message_id` is nullable with no foreign key, following `blocked_senders.source_message_id`.

## Verification

Test atomic delivery/enqueue rollback, duplicate receipt, filter ordering/drop/stop, revision pinning, blocked jobs,
capacity overflow (mail stored, job blocked) and import exclusion. Exercise concurrent claims, lease expiry, stale
completion, restart recovery, retry exhaustion and ambiguous external success with an idempotent destination. Test that
a sync installing a new revision blocks the old revision's pending and retry-waiting jobs, that bulk rebind and explicit
binding move them and record it, that an over-cap input fails with `input_too_large` without executing, and that exit 0
without a valid result fails permanently. Also test the schema migration and snapshot, demo parity, filter validation of
unknown and dangling processors, job cancellation through every permanent deletion path (single and bulk delete,
emptying Trash/Junk; deleting a user folder only moves its messages to Trash and so cancels nothing), and that the new
routes are excluded from the OpenAPI token allowlist and MCP.

Integration tests of the runner must verify filesystem/network restrictions, missing-sandbox refusal, peer-credential
rejection, resource limits, process-tree termination, bounded output, input retention and cancellation, and recovery of
attempts across a MyMail restart. Exercise the protocol with a first-party Go processor and with a non-Go test processor
(for example a shell script), so nothing comes to depend on the Go helper. Test that `build.sh` stamps a revision that
changes with the code. Each first-party processor's specification states its own tests.

Implementation must update REQUIREMENTS.md, ARCHITECTURE.md, schema snapshot and applicable OpenAPI contracts,
regenerate API code, and document concrete limits, registration/configuration/protocol schemas and deployment
prerequisites. It also adds `processors/` and `cmd/runner` to the directory overview in `AGENTS.md`. ARCHITECTURE.md
statements that become false must be reworded: that deployment needs only one server binary and one database file, that
SQLite is the only server-side store, and that no persistent execution queue exists (that one becomes
renderer-scoped). This document describes future behavior; it does not assert that execution is currently implemented.
