# Custom server processors

Status: planned. The independent [browser renderer](../browser-renderers.md) feature is implemented; it is not a
prerequisite for executing processors, but its conventions (catalog validation, filter action rules, bulk endpoints) are
reused below.

Where the section "Implementation decisions and integration boundaries" is more specific than an earlier section, it
takes precedence.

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
permissions, execution limits, authorized output destinations and retry policy. The command's first element is either a
path relative to the registration directory, or an absolute path to an interpreter or runtime that the deployment
provides (for example `["/usr/bin/python3", "main.py"]`). Nothing in the definition depends on the language the
processor is written in. Pin executable code and dependencies to the revision: code inside the registration directory is
covered by the revision, and an interpreter or library outside it must be pinned by the deployment (vendoring
dependencies into the directory is preferred). Changing code without changing its revision is not supported. An
(identifier, revision) pair is immutable once published. The exact `processor.json` schema is documented with the
implementation, like the renderer manifest.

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

Evaluate filters during delivery, then insert the message, attachments and jobs in the same SQLite transaction.
Acknowledge successful delivery only after commit. The duplicate-delivery path must not enqueue duplicate jobs: insert
jobs only when the message insert actually added a row, and read the catalog entries and capacity counters inside the
same transaction. Capacity limits never reject delivery (see "Capacity and operations"). Socket delivery may wake the
server's worker in-process; direct `-lda` delivery is a separate process and is picked up by polling. Never execute
custom code inside the delivery transaction or require it to finish before acknowledging mail.

Snapshot the processor revision and configuration into each job. A missing, disabled or unavailable revision blocks
execution visibly; never silently substitute a different revision. A dangling filter registration must remain visible
and must not silently lose a matching processing request: record blocked work with the delivery.

## Durable execution

Persist jobs with stable identifiers, message/input references, processor revision, state, attempt count, next attempt,
lease owner/expiry, fencing token, timestamps and bounded result/error information. Persist attempt history separately
where needed for diagnosis. Jobs belong to one server process: "multiple workers" means concurrent worker goroutines
within the single server per data directory, and the lease owner is a per-start UUID. Model these states and
transitions:

| From | Event | To |
|------|-------|----|
| (enqueue) | bound revision available | pending |
| (enqueue) | revision missing, disabled or unavailable | blocked (reason `unavailable`) |
| (enqueue) | pending-job or retained-input limit reached | blocked (reason `overflow`) |
| pending | claimed by a worker | running |
| running | result succeeded / skipped | succeeded / skipped |
| running | temporary failure, crash or timeout, attempts and age remaining | retry-waiting |
| running | permanent failure, or retry budget exhausted | failed (reason: `permanent`, `exhausted`, ...) |
| running | cancellation confirmed by the runner | cancelled |
| retry-waiting | next attempt time reached | pending |
| blocked (`unavailable`) | bound revision becomes available (sync), or explicit binding | pending |
| blocked (`overflow`) | manual retry, if capacity now allows | pending |
| pending, retry-waiting, blocked | cancel, or permanent message deletion | cancelled |
| failed, cancelled | manual retry | pending (same job ID, attempt count reset) |
| failed, skipped, succeeded, cancelled | dismiss | removed from default views, kept until retention |

`skipped` is a successful outcome meaning "not applicable to this message". Manual retry keeps the job ID so
destinations can still deduplicate; it is refused with 409 when the message input no longer exists. Cancel on a terminal
job means dismiss.

A background worker claims eligible jobs atomically using short database transactions. Execute outside transactions. Use
expiring leases, heartbeats and monotonically changing fencing tokens. Accept completion only from the current claim.
Recover abandoned jobs after restart or lease expiry. Standalone LDA delivery can enqueue work while the server is
stopped; processing resumes when the worker starts.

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
- one `MYMAIL_DEST_<NAME>` path per authorized destination, `<NAME>` being the destination's name in the definition.

`result.json` is authoritative only when the process exits with status 0. Exiting non-zero or without a valid result is
a crash. Standard output and standard error are captured as bounded logs, never parsed as results.

Define a versioned input manifest with job ID, attempt details, selected message metadata and attachment descriptors.
Message metadata reuses the browser renderer `Metadata` shape. A revision declaring an unknown protocol version is
unavailable, so its jobs are blocked. Supply only explicitly permitted bodies, attachments and optional raw RFC 5322
input. Use generated attachment paths; original names remain metadata. Present a read-only input snapshot and private
bounded scratch space.

The result holds a bounded structured status (`succeeded`, `skipped`, `permanent_failure` or `temporary_failure`),
summary and optional artifacts. Validate every result. Logs, summaries and artifacts remain untrusted when displayed or
downloaded. No arbitrary HTML enters the application DOM: summaries and logs are shown as plain text only, and artifacts
are served like attachments (`Content-Type: application/octet-stream`, a sanitized `Content-Disposition` filename,
`Content-Length`) and never rendered inline.

Initially, processors do not directly modify messages or receive mailbox API credentials. Any later capability such as
marking read after success requires a narrowly defined, host-validated result operation.

Protect input availability independently of ordinary message deletion. Cancel pending jobs on deletion; retain private
input for running jobs until they terminate, then clean it up. Cancellation of a running job is best effort and cannot
undo external side effects. Document retention for terminal jobs, artifacts and attempts.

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

## Capacity and operations

The feature is enabled by a server-mode flag naming the runner's socket (for example `-processor-runner SOCKET`,
rejected in other modes); without it no job is claimed. Disabling a revision through the sync step, or omitting the
flag, prevents new claims; running attempts are allowed to finish. Default to one concurrent execution with bounded
polling and prompt wakeup after enqueue. Multiple workers must still claim work safely. Bound pending-job count,
retained input bytes, logs, artifacts and historical retention.

Capacity never rejects mail. When enqueuing would exceed the pending-job or retained-input limit, the message is still
stored and the job is recorded as blocked with reason `overflow` and no retained input beyond the message itself; the
user can retry or reprocess it later. Never acknowledge mail while silently losing required work: the overflow is
visible in failed/blocked counts. Only a genuine transient storage error rejects delivery temporarily (exit status 75,
`transient_error`). Existing queued jobs remain inspectable when processing is disabled.

Limits reuse existing values where they apply: 64 MiB raw input (the LDA message limit), 16 MiB actual input bytes per
job (as for renderers), and 64 KiB for summaries and per-attempt diagnostics. Retry policy (attempt count, backoff,
maximum age) is set per revision and capped by global maximums. The exact numbers, lease and heartbeat durations,
artifact limits and retention periods are documented with the implementation. Artifacts and captured logs are stored as
bounded BLOBs in the mailbox SQLite database and removed by retention.

Expose per-message execution status, failed/blocked counts, attempt history, bounded logs, and retry/cancel controls.
MyMail's own logs never include message bodies, attachment bytes or secrets by default. Captured processor stdout and
stderr may echo hostile message content; store it bounded, treat it as untrusted and display it as plain text only.
Browser demo mode never executes server processors and must report that limitation explicitly.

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
  Installing one means copying its `processor.json` and binary into a registration directory of the runner's registry,
  exactly as for a third-party processor. Nothing is installed automatically.
- A test, like `TestFirstPartyRenderers`, loads every first-party definition and requires it to validate and to have
  tests.
- `renderers/` and `processors/` are independent: a format may have both a renderer and a processor (DMARC does), but
  they share no code, as one runs in the browser and the other in the sandbox. Their specifications should share
  input-selection rules and limits by reference so the two accept the same inputs.

Current first-party processors:

- [DMARC report import](processors/dmarc.md): `processors/dmarc/`.

## Verification

Test atomic delivery/enqueue rollback, duplicate receipt, filter ordering/drop/stop, revision pinning, blocked jobs,
capacity overflow (mail stored, job blocked) and import exclusion. Exercise concurrent claims, lease expiry, stale
completion, restart recovery, retry exhaustion and ambiguous external success with an idempotent destination. Also test
the schema migration and snapshot, demo parity, filter validation of unknown and dangling processors, job cancellation
through every permanent deletion path (single and bulk delete, emptying Trash/Junk, draft deletion), and that the new
routes are excluded from the OpenAPI token allowlist and MCP.

Integration tests must verify filesystem/network restrictions, missing-sandbox refusal, resource limits, process-tree
termination, bounded output, input retention and cancellation. Exercise the protocol with a first-party Go processor and
with a non-Go test processor (for example a shell script), so nothing comes to depend on the Go helper. Each first-party
processor's specification states its own tests.

Implementation must update REQUIREMENTS.md, ARCHITECTURE.md, schema snapshot and applicable OpenAPI contracts,
regenerate API code, and document concrete limits, registration/protocol schemas and deployment prerequisites. It also
adds `processors/` to the directory overview in `AGENTS.md`. ARCHITECTURE.md statements that become false must be
reworded: that deployment needs only one server binary and one database file, that SQLite is the only server-side store,
and that no persistent execution queue exists (that one becomes renderer-scoped). This document describes future
behavior; it does not assert that execution is currently implemented.

## Implementation decisions and integration boundaries

The runner owns the full definitions. An explicit administrator synchronization mode (for example `mymail
-sync-processors -data DIR REGISTRY`, reading every `processor.json` in the runner's registry) publishes only the
non-secret fields (identifier, revision, protocol version, input permissions, limits, retry policy) into SQLite. A sync
that changes these fields of an already-published (identifier, revision) is rejected. Availability is separate and
mutable: each published revision also has an administrative enabled flag, set by the sync, and a revision whose
registration is gone from the registry stays in the catalog marked removed (unavailable), so existing jobs and filters
keep a resolvable reference. Within the sync transaction, jobs blocked with reason `unavailable` whose bound revision
becomes enabled move to pending. Jobs blocked with reason `overflow` are never unblocked automatically; manual retry
moves them to pending only if the capacity check, made in the same transaction, now allows it, and otherwise fails with
409. Both server and standalone LDA read this catalog using only the data directory; executables and secrets remain
outside SQLite. Delivery snapshots the catalog entry, not executable bytes. An absent catalog entry creates unbound
blocked work. Explicit administrative retry can bind that job to a chosen installed revision, recording the choice in
history; automatic recovery must never silently change a bound revision.

Disabling execution or lacking a required sandbox prevents claims but does not prevent durable enqueue. Matching
messages still commit with pending or blocked work (blocked `overflow` beyond capacity limits). Installing or enabling
the exact bound revision can unblock jobs; jobs without a bound revision require the explicit choice described above.

The reference deployment uses an administrator-provisioned systemd runner service under a dedicated account, with
filesystem isolation and cgroup resource limits. That service owns the narrowly scoped authority to launch sandboxed
attempts. MyMail submits registered identifiers and bounded input over a versioned protocol on a private UNIX socket,
authenticated by peer credentials; it cannot submit arbitrary unit properties, paths or commands. The runner rejects an
unknown (identifier, revision), and the job becomes blocked. Every submission carries the job ID, an attempt ID and the
fencing token; results, captured output and artifacts return tagged with them and are accepted only for the current
claim. Because the runner survives a MyMail restart, recovery first asks the runner to cancel or report each attempt
MyMail still holds as running, and reclaims the job only after the runner confirms the attempt is gone or its lease has
expired. Validate this deployment before enabling the feature. Alternative runners must satisfy the same isolation
checks and fail closed.

At enqueue, freeze the message metadata as a JSON manifest in the job and reference the stored message and attachment
rows rather than copying them. When a message is permanently deleted, the deletion trigger (below) copies the permitted
input of its running jobs into private job storage (other non-terminal jobs are cancelled), and that copy is deleted
when the attempt terminates. Count retained copies against capacity. Moving to Trash does not cancel jobs. Permanent
deletion, including emptying Trash/Junk, cancels pending, retry-waiting and blocked work and requests cancellation of
running work; retain its input until termination. Keep bounded terminal metadata without preventing message deletion.
Cancellation is atomic with the delete: a `BEFORE DELETE ON messages` trigger copies running jobs' input and cancels or
flags jobs, so every permanent-deletion path is covered. It must run before the row is deleted, because attachments
cascade-delete with their message and are gone by the time an `AFTER DELETE` trigger runs. `processor_jobs.message_id`
is nullable with no foreign key, following `blocked_senders.source_message_id`.

Explicit reprocessing accepts a selection of existing message IDs and a registered processor chosen by the user, without
reapplying filters. It snapshots the current selected revision and creates new jobs with new IDs. As for renderers,
eligible messages have stored raw source outside Drafts and Scheduled; a request takes 1-1000 IDs, is all-or-nothing,
and returns 404 if any ID is missing and 400 if any is ineligible.

Filter validation mirrors `use_renderer`: `run_processor` requires a catalogued `processor_id`, every other action
requires it absent, and the filter editor defaults Stop to off for `run_processor` (API and database defaults stay true)
so that a later filter can still move the message.

Initially job inspection, artifacts, retry, cancellation and reprocessing require full authenticated UI authority;
per-message processing status is not visible to API tokens or MCP either. API tokens and MCP gain no operations
implicitly; later exposure needs explicit authorization design and review of the shared MCP contract. The demo's
processor catalog is empty, so, as for renderers, it rejects `run_processor` filters and returns empty job lists; show
execution as unavailable and document this accepted Demo Mode divergence.

Reprocessing is allowed even when a non-terminal job already exists for the same message and processor.
