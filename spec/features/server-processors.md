# Custom server processors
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

A definition specifies identifier, display name, revision, processor protocol version, command (a fixed argument array),
input permissions, execution limits, the names of its authorized output destinations and retry policy. The command's
first element is either a path relative to the registration directory (resolved against that directory, never searched
for on `PATH`), or an absolute path to an interpreter or runtime that the deployment provides (for example
`["/usr/bin/python3", "main.py"]`). Nothing in the definition depends on the language the processor is written in. Pin
executable code and dependencies to the revision: code inside the registration directory is covered by the revision, and
an interpreter or library outside it must be pinned by the deployment (vendoring dependencies into the directory is
preferred). Changing code without changing its revision is not supported. An (identifier, revision) pair is immutable
once published. Because the registry holds one directory per identifier, an identifier has at most one revision that is
not marked removed: its *current revision*.

The identifier and revision reuse the renderer formats ([browser renderers](../browser-renderers.md#installation)): the
identifier matches `^[a-z0-9][a-z0-9-]{0,63}$` and the revision `^[A-Za-z0-9._-]{1,64}$`, neither `.` nor `..`; the
display name is nonempty, at most 256 bytes, without control characters. A destination name matches
`^[A-Z][A-Z0-9_]{0,31}$`, so it can be used verbatim in an environment variable name. A destination is always a
directory (a database destination is a directory holding the database, so SQLite can create its journal beside it).

Everything deployment-specific lives in the runner's configuration file, not in `processor.json`, so a definition can be
copied into the registry unchanged: the registry directory, the filesystem path bound to each (identifier, destination
name), and the identifiers the administrator has disabled.

The exact schemas are documented with the implementation, like the renderer manifest, and are required deliverables of
it: `processor.json` (including the individual input permissions, such as bodies, attachments and raw), the runner
configuration file, the per-attempt input `manifest.json` with its generated file names, `result.json`, artifact naming
and content limits, log limits, and the runner protocol (see "Runner").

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
by polling. Never execute custom code inside the delivery transaction or require it to finish before acknowledging mail.

Snapshot the bound catalog entry (identifier, revision, processor protocol version, input permissions, limits and retry
policy) into each job. The bound revision is the identifier's current revision at enqueue or, when every revision of the
identifier is marked removed, the one that was most recently current (the catalog records when each revision last became
current, since a revision can be removed and later reinstalled). A disabled, removed or otherwise unavailable revision
blocks execution visibly; never silently substitute a different revision. A dangling filter registration must remain
visible and must not silently lose a matching processing request: record blocked work with the delivery. Only an
identifier absent from the catalog altogether (possible only through manual SQL or a restored database, since catalog
rows are never deleted) creates unbound blocked work.

## Durable execution

Persist jobs with stable identifiers, message/input references, processor revision, state, attempt count, next attempt,
lease owner/expiry, fencing token, cancellation-requested flag, timestamps and bounded result/error information. Persist
attempt history, including binding changes, separately where needed for diagnosis. Job IDs are `INTEGER PRIMARY KEY
AUTOINCREMENT`, like `messages` and `attachments`, so an ID is never reused after retention deletes the newest jobs, and
destinations can deduplicate retries of one job on it. That holds only within one database's life: a restored or rebuilt
mailbox can issue the same IDs again, so a destination that must survive that deduplicates on domain identity, as the
DMARC processor does on the report, and treats the job ID as diagnostic. Jobs belong to one server process: "multiple
workers" means concurrent worker goroutines within the single server per data directory, and the lease owner is a
per-start UUID. Model these states and transitions:

| From | Event | To |
|------|-------|----|
| (enqueue) | bound revision available | pending |
| (enqueue) | revision unbound, disabled, removed or otherwise unavailable | blocked (reason `unavailable`) |
| (enqueue) | bound revision available, pending-job limit reached | blocked (reason `overflow`) |
| pending | claim finds the bound revision disabled or removed | blocked (reason `unavailable`), without executing |
| pending | claimed by a worker | running |
| pending, retry-waiting | sync disables or removes the bound revision | blocked (reason `unavailable`) |
| running | result succeeded / skipped | succeeded / skipped |
| running | temporary failure, crash or timeout, attempts and age remaining, bound revision available | retry-waiting |
| running | temporary failure, crash or timeout, attempts and age remaining, bound revision now disabled or removed | blocked (reason `unavailable`) |
| running | permanent failure, invalid result, or retry budget exhausted | failed (reason `permanent`, `invalid_result` or `exhausted`) |
| running | runner rejects the bound (identifier, revision) | blocked (reason `unavailable`), no attempt counted |
| running | runner unreachable, or connection lost before the runner accepts the submission | pending (claim released, no attempt counted) |
| running | recovery: the runner reports the attempt unknown (for example after a runner restart) | as a crash: retry-waiting, blocked or failed as above |
| running, cancellation requested | attempt ends succeeded / skipped | succeeded / skipped |
| running, cancellation requested | any other exit from running, including those that count no attempt, or runner confirms cancellation | cancelled |
| retry-waiting | next attempt time reached | pending |
| retry-waiting | manual retry | pending (next attempt now, attempt count and retry age reset) |
| blocked (`unavailable`) | bound revision becomes available (sync, or runner Hello) | pending |
| blocked (`unavailable`) | explicit binding, or bulk rebind to the current revision, the target revision enabled | pending (binding recorded in history) |
| blocked (`unavailable`) | explicit binding, or bulk rebind to the current revision, the target revision disabled | blocked (`unavailable`) on the new binding (recorded in history) |
| blocked (`overflow`) | manual retry, bound revision available, capacity allows | pending |
| blocked (`overflow`) | manual retry, bound revision unavailable | blocked (reason `unavailable`) |
| pending, retry-waiting, blocked | cancel, or permanent message deletion | cancelled |
| running | cancel, or permanent message deletion | running, cancellation requested |
| failed, cancelled | manual retry, bound revision available, capacity allows | pending (same job ID, attempt count and retry age reset) |
| failed, cancelled | manual retry, bound revision unavailable | blocked (reason `unavailable`) |
| failed, skipped, succeeded, cancelled | dismiss | removed from default views, kept until retention |

On the wire, states and reasons are snake_case: `pending`, `running`, `retry_waiting`, `blocked`, `succeeded`,
`skipped`, `failed`, `cancelled`. When enqueue finds the revision unavailable and capacity reached at once, the reason
is `unavailable`, which does not count against capacity. A binding may name the job's current revision; it is recorded
like any other.

`skipped` is a successful outcome meaning "not applicable to this message". A cancelled job records reason `user` or
`message_deleted`. Cancellation requested is a persisted flag on a running job, not a separate state: an attempt that
nevertheless ends succeeded or skipped records that outcome, because its side effects happened; every other exit from
running, including the ones that count no attempt, makes the job cancelled, never pending, retry-waiting or blocked.
Manual retry keeps the job ID so destinations can still deduplicate; it is refused with 409 when the message input no
longer exists, or when capacity does not allow it; a retry that lands in blocked (`unavailable`) succeeds. Cancel on a
terminal job means dismiss.

Moving pending and retry-waiting jobs to blocked when their revision is disabled or removed keeps "never silently
substitute" intact across upgrades: installing revision R2 of an identifier removes R1, and R1's outstanding jobs wait
visibly. The bulk rebind (see "HTTP interface") moves all of an identifier's `unavailable` blocked jobs to its current
revision in one explicit, recorded step; a single blocked job, including unbound work, can be bound to a chosen
installed revision.

A background worker claims eligible jobs atomically using short database transactions. Execute outside transactions.
After claiming, and outside the claim transaction, the worker reads the job's input (from the message rows, or from the
retained copy if the message has since been deleted) and sends it with the submission. Use expiring leases, heartbeats
and monotonically changing fencing tokens; a heartbeat is the worker renewing its lease in the database while it holds
the attempt, not a runner message. Accept completion only from the current claim. Recover abandoned jobs after restart
or lease expiry, coordinating with the runner as described in "Runner". Recovery that finds the attempt still running or
finished re-owns the lease under the new lease owner, keeping the attempt ID and fencing token, so the attempt's result
is accepted rather than discarded after its side effects happened. Standalone LDA delivery can enqueue work while the
server is stopped; processing resumes when the worker starts.

Provide at-least-once execution, not exactly-once external effects. Pass a stable job ID across attempts so destinations
can deduplicate. A processor can finish an external write and crash before recording success; leases cannot eliminate
that ambiguity. Explicit reprocessing creates a new job ID. Domain-level deduplication is also required when distinct
messages contain the same report.

Classify results as succeeded, skipped, permanent failure or temporary failure. Crashes and timeouts are recorded as
distinct attempt outcomes and count as temporary failures within the attempt cap. Retry temporary failures with
exponential backoff and jitter, a maximum attempt count and maximum retry age. Retry age is measured from the first
attempt after the job's enqueue, most recent binding or most recent manual retry, whichever is latest, so time spent
blocked does not consume it. Exhausted jobs remain visible for manual retry or cancellation.

## Input and result protocol

The execution interface is language-neutral: a processor is a process that reads files and writes files, so it can be a
compiled binary or a script. This is the *processor protocol*, between the runner and a processor; it is versioned
independently of the *runner protocol* between MyMail and the runner (see "Runner"). Processor protocol version 1
provides, through a fixed minimal environment whose variable names come from the protocol and the definition, never from
message data:

- `MYMAIL_INPUT_DIR`: a read-only directory holding `manifest.json` and the permitted input under generated names;
- `MYMAIL_OUTPUT_DIR`: an empty writable directory for `result.json` and an `artifacts/` subdirectory;
- `MYMAIL_SCRATCH_DIR`: private bounded scratch space, discarded after the attempt;
- one `MYMAIL_DEST_<NAME>` path per authorized destination, `<NAME>` being the destination's name in the definition and
  the path the one the runner configuration binds to it.

`result.json` is authoritative only when the process exits with status 0. Exiting non-zero is a crash (temporary).
Exiting 0 without a valid `result.json` is a permanent failure with reason `invalid_result`, since a deterministic bug
would otherwise burn every attempt. Standard output and standard error are captured as bounded logs, never parsed as
results. The result is a file rather than standard output because libraries, interpreters and subprocesses write to
standard output beyond the processor's control, and logs may echo hostile message content; a result must never be
parseable from either, and truncating a log must never truncate a result.

Define a versioned input manifest with job ID, attempt details, selected message metadata and attachment descriptors.
Message metadata reuses the browser renderer `Metadata` shape without `warnings`: phishing warnings are computed at read
time from contacts and identities, which delivery does not do. `sender_authentication`, stored at delivery, is included,
subject to the same generation check `MessageDetail` applies, so a reprocessing job enqueued after the trust
configuration changed does not snapshot stale evidence. A revision declaring an unknown processor protocol version is
unavailable, so its jobs are blocked. Supply only explicitly permitted input. Processor protocol version 1 has three
permissions, each off by default: `bodies` grants both `body_text` and `body_html`; `attachments` grants the attachment
descriptors (with their original, hostile names) and their bytes, and without it the manifest has neither; `raw` grants
the RFC 5322 source. With none, a processor receives the metadata only. Use generated attachment paths; original names
remain metadata. Present a read-only input snapshot and private bounded scratch space.

The result holds a bounded structured status (`succeeded`, `skipped`, `permanent_failure` or `temporary_failure`),
summary and optional artifacts. Validate every result. Validation replaces C0 and C1 control characters other than
newline, and Unicode bidirectional formatting characters, in a summary with U+FFFD, for every processor. Logs, summaries
and artifacts remain untrusted when displayed or downloaded. No arbitrary HTML enters the application DOM: summaries and
logs are shown as plain text only, and artifacts are served under the same rules as attachments (REQUIREMENTS.md §
"Attachment Download Security": `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`,
`Content-Disposition: attachment` with a sanitized filename, `Content-Length`) and never rendered inline.

Initially, processors do not directly modify messages or receive mailbox API credentials. Any later capability such as
marking read after success requires a narrowly defined, host-validated result operation.

Protect input availability independently of ordinary message deletion. Cancel pending, retry-waiting and blocked jobs on
permanent deletion; retain private input for running jobs until they terminate, then clean it up. Cancellation of a
running job is best effort and cannot undo external side effects. The server's existing 60-second scheduler goroutine
purges terminal jobs with their attempts, logs and artifacts once their retention period has passed, whether or not
`-processor-runner` is given, so BLOBs never accumulate while processing is disabled. Terminal jobs are purged whether
or not they were dismissed; failed jobs that were not dismissed have a longer retention period than the others.

## Execution isolation

Start with ordinary native executables/scripts under OS-enforced isolation, launched through a dedicated runner with
minimal authority. Deployment must document a supported sandbox mechanism; the feature is opt-in and unavailable when
its required isolation cannot be established. Never silently fall back to an unrestricted child process.

Deny access to the mailbox database, home directory, server credentials and delivery socket. Mount code and input
read-only, use a private scratch directory, drop privileges and capabilities, and deny network access. Explicit
per-processor destinations grant a dedicated writable directory, and nothing else. Processor protocol version 1 has no
network or service access at all; a later protocol version may add a narrowly defined form of it. Do not give the
general mail server broad execution or sandbox-management privileges.

Enforce wall time, CPU, memory, process count, file descriptors, scratch bytes and output limits. Terminate the entire
process tree on timeout or cancellation. A timeout alone or a separate process under MyMail's user is insufficient.

A processor that parses archives/XML must also enforce expanded-byte, nesting and record limits and disable external
resource resolution. OS resource bounds complement these parser limits rather than replace them.

## Runner

This repository ships the reference runner, `mymail-runner`, built from `cmd/runner` by `build.sh` like the other `cmd/`
binaries, and specifies the runner protocol between it and MyMail here, as the renderer specification does for its frame
protocol. It reads its configuration file (see "Registration") and the registry it names.

The reference deployment is Linux-only (peer credentials already are) and needs no root privilege, polkit grant or
capability. The runner is a systemd user service of a dedicated unprivileged account, distinct from MyMail's, whose user
manager is started at boot by lingering (`loginctl enable-linger`). It launches each attempt as a transient unit of that
same user manager (`systemd-run --user`), so the attempt runs under the runner's UID inside a user namespace of its own
(`PrivateUsers=`, implied for user units; it requires unprivileged user namespaces), with:

- `PrivateNetwork=yes`;
- `PrivatePIDs=yes`, so the attempt can neither see nor signal the runner or other attempts, which share its UID (the
  kernel's signal permission check compares UIDs and ignores user namespaces);
- `NoNewPrivileges=yes`, `RestrictNamespaces=yes` and a system call filter;
- a mount namespace in which only the registration directory and the input (read-only) and the attempt's own scratch,
  output and destination directories (writable) are visible: not the runner's configuration, the other registrations,
  or any other attempt's or processor's directories;
- the unit's resource limits (`RuntimeMaxSec=`, `CPUQuota=`, `MemoryMax=`, `TasksMax=`, `LimitNOFILE=`), which need the
  `cpu`, `memory` and `pids` cgroup controllers delegated to the user manager (the default for `user@.service`);
  stopping the unit ends the whole process tree.

A user manager cannot change UIDs, so `DynamicUser=` and `User=` are unavailable and every attempt shares the runner's
UID. The mount namespace, not file ownership, therefore keeps an attempt away from the runner's configuration and from
other processors' destinations, and destinations are plain directories of the runner's account bound in with
`BindPaths=`. A sandbox escape yields the runner's unprivileged account and nothing more; in particular, it gives no
access to MyMail's account, database or credentials. At start the runner verifies that the required isolation can be
established (unprivileged user namespaces, controller delegation, and every property above accepted by the user manager)
and refuses to accept work otherwise. Validate this deployment before enabling the feature. The reference target is
Debian 13 (systemd 257, Linux 6.12), where namespaces, `PrivatePIDs=` in a user unit and controller delegation were
confirmed by hand. Alternative runners must satisfy the same isolation checks and fail closed; the runner integration
tests (see "Verification") are written so they can be pointed at one.

MyMail connects to a private UNIX socket and the runner authenticates it by peer credentials: it accepts only the UID
configured as MyMail's, and MyMail accepts only the runner's configured UID. MyMail cannot submit arbitrary unit
properties, paths or commands, only registered identifiers and bounded input. Runner protocol version 1 defines at least
these messages, each a length-prefixed frame whose exact encoding is a required deliverable. Every frame after Hello
names its attempt, so one connection can carry several concurrent attempts:

- **Hello**, both directions: runner protocol version, and from the runner whether isolation is available and the set of
  registrations it has loaded, as (identifier, revision, content hash). A version mismatch (`protocol_mismatch`) or
  unavailable isolation makes execution unavailable; MyMail keeps enqueueing and claims nothing.
- **Submit** (MyMail → runner): identifier, revision, job ID, attempt ID, fencing token, and the input, streamed in
  bounded chunks rather than buffered whole, given the 512 MiB memory target.
- **Accepted** or **Rejected** (runner → MyMail): attempt ID, and for Rejected a reason. The runner rejects an unknown
  or disabled (identifier, revision), and the job becomes blocked; it also rejects a Submit for a job ID that already
  has a live attempt, which MyMail treats as a lost submission (claim released, no attempt counted).
- **Cancel** (MyMail → runner): attempt ID; best effort.
- **Status** (MyMail → runner): attempt ID; the runner reports running, finished (with the result) or unknown.
- **Result** (runner → MyMail): job ID, attempt ID and fencing token, the attempt outcome (result, crash with exit
  status, timeout, or cancelled), bounded captured stdout/stderr and artifacts, also streamed in chunks. MyMail accepts
  it only for the current claim.
- **Result acknowledged** (MyMail → runner): attempt ID, sent after MyMail has committed the result. The runner keeps a
  finished attempt's result, for Status to return, until it is acknowledged or the runner restarts.

If the socket is unreachable, MyMail claims nothing; a submission that fails because the connection is lost before the
runner accepts it releases the claim without counting an attempt. Once accepted, an attempt does not depend on the
connection: when it is lost, or MyMail restarts, the attempt keeps running in the runner, and MyMail, on reconnecting,
asks the runner by Status or Cancel about each attempt it still holds as running. It reclaims the job only after the
runner answers that the attempt is gone (unknown); while the runner is unreachable it claims and reclaims nothing, even
when leases expire, so one job never runs twice at once. A runner restart ends every attempt it was running, which
recovery then finds unknown and treats as a crash.

The runner reads its registry only at start; restart it after installing, changing or removing a registration, as for
renderers. Its loaded set can therefore differ from the catalog, for example when sync has published a revision the
runner has not loaded yet. A revision is *available* only when it is catalogued, enabled, not removed, and in the
connected runner's loaded set with the content hash the sync recorded; otherwise jobs bound to it are blocked
(`unavailable`) at claim. On every Hello, MyMail re-evaluates blocked `unavailable` jobs and moves those whose bound
revision is now available to pending, so the order in which the administrator restarts the runner and runs the sync does
not matter. A content-hash mismatch, which means code changed without a new revision, keeps the revision unavailable and
is reported as such.

## Capacity and operations

The feature is enabled by the server-mode flag `-processor-runner SOCKET`, naming the runner's socket; without it no job
is claimed. `-processor-runner-uid UID` names the user ID MyMail accepts as the runner's peer, and is required with it;
`-processor-workers N` sets the number of concurrent executions (default 1). All three are rejected in other modes.
Retry maximums, poll interval, lease and heartbeat durations, and retention periods are documented constants. Disabling
a revision through the sync step, or omitting the flag, prevents new claims; running attempts are allowed to finish. Use
bounded polling and prompt wakeup after enqueue. Multiple workers must still claim work safely. Bound pending-job count,
logs, artifacts and historical retention.

The pending-job limit counts pending, retry-waiting and running jobs; blocked and terminal jobs do not count, so an
uninstalled processor cannot push every later job into overflow. It is checked only when a job is created and on manual
retry: a sync that makes a revision available, an explicit bind and a bulk rebind move blocked jobs to pending past the
limit, since the rows exist either way and holding them back would only hide them. The bytes of input copies retained
for running jobs of deleted messages are counted and shown in Settings → Processors, but gate nothing: they exist only
for running attempts, so they are already bounded by concurrency times the message limits. Capacity never rejects mail.
When enqueuing at delivery would exceed the pending-job limit, the message is still stored and the job is recorded as
blocked with reason `overflow`; the user can retry or reprocess it later. Reprocessing at the limit likewise creates
`overflow` blocked jobs. Manual retry is capacity-checked in its own transaction and refused with 409 at the limit.
Never acknowledge mail while silently losing required work: the overflow is visible in failed/blocked counts. Only a
genuine transient storage error rejects delivery temporarily (exit status 75, `transient_error`). Existing queued jobs
remain inspectable when processing is disabled.

Limits reuse existing values where they apply. A job's input has no cap of its own: delivery and import enforce the same
message limits (REQUIREMENTS.md § LDA: 64 MiB of raw message, 64 MiB of cumulative decoded leaf data), so anything
stored can be processed, and a processor enforces whatever tighter limits its format needs. Summaries and per-attempt
diagnostics are capped at 64 KiB. Retry policy (attempt count, backoff, maximum age) is set per revision and capped by
global maximums. The exact numbers, lease and heartbeat durations, artifact limits and retention periods are documented
with the implementation. Artifacts and captured logs are stored as bounded BLOBs in the mailbox SQLite database and
removed by retention.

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
| `GET /processors` | `{execution: {available: boolean, reason: "not_configured" or "runner_unavailable" or "isolation_unavailable" or "protocol_mismatch" or null}, processors: [{id, name, revision, protocol, permissions, enabled: boolean, removed: boolean, revisions: [{revision, enabled: boolean, removed: boolean, loaded: boolean or null, published_at}]}]}`, one entry per identifier, describing its current revision, or the most recently current one when all are removed; `revisions` lists every catalogued revision, for the bind control, with `loaded` telling whether the connected runner has it loaded with the recorded content hash (null when no runner is connected) |
| `GET /processor-jobs` | Optional `state`, `processor_id` and `message_id` query filters, and `include_dismissed`. `{jobs: [Job, ...], counts: {failed: integer, blocked: integer}}`; not paginated, bounded by retention and by a documented maximum, most recent first. `counts` covers all non-dismissed jobs, ignores the query filters and is computed before truncation to the maximum |
| `GET /processor-jobs/counts` | `{failed: integer, blocked: integer}` over non-dismissed jobs, the same numbers as `counts` in the list; the sidebar badge polls it with the existing 30-second refresh |
| `GET /processor-jobs/{id}` | The job with its attempt history (outcomes, summaries, binding changes, artifact descriptors) |
| `GET /processor-jobs/{id}/attempts/{attempt}/log` | `{attempt}` is the 1-based attempt number. Captured output as `text/plain; charset=utf-8` (the one exception to `application/octet-stream`), with `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment` with a generated filename, and `Content-Length` |
| `GET /processor-jobs/{id}/artifacts/{artifact}` | `{artifact}` is the artifact's integer ID from its descriptor. Artifact download, under the attachment download rules above |
| `GET /messages/{id}/processor-jobs` | The message's non-dismissed jobs, same item shape as the job list |
| `POST /processor-jobs/{id}/retry` | Success 204; 409 when the input is gone, capacity does not allow it, or the state permits no retry |
| `POST /processor-jobs/{id}/cancel` | Success 204; dismisses a terminal job |
| `POST /processor-jobs/{id}/dismiss` | Success 204; 409 for a non-terminal job |
| `POST /processor-jobs/{id}/bind` | `{revision: string}`, for a blocked `unavailable` job, including unbound work; the revision must be catalogued and not removed (it may be disabled, leaving the job blocked); 409 for any other state; success 204 |
| `POST /processors/{id}/rebind-blocked` | Bind every `unavailable` blocked job of the identifier to its current revision; `{count: integer}`; 404 when the identifier is not catalogued, 409 when it has no current revision |
| `POST /messages/reprocess` | `{ids: [integer, ...], processor_id: string}`; success 201 `{job_ids: [integer, ...]}`, one job per distinct message ID, in the order of first occurrence in `ids` |

A `Job` has `id`, `message_id`, `processor_id`, `revision` (null for unbound work), `state`, `reason` (null when the
state has none), `attempts`, `next_attempt_at`, `cancellation_requested`, `dismissed`, `summary` (of the latest attempt,
plain text), `created_at` and `updated_at`; the detail adds the attempt history.

`Filter` and `FilterRequest` gain a nullable `processor_id`, and `FilterAction` gains `run_processor`. Invalid
identifiers and requests return 400, missing jobs or messages 404, and state conflicts 409. The HTTP source of truth is
[openapi.yaml](../../openapi.yaml).

Explicit reprocessing accepts a selection of existing message IDs and a registered processor chosen by the user, without
reapplying filters. It binds the processor's current revision and creates new jobs with new IDs; if that revision is
disabled the jobs are created blocked (`unavailable`), as at delivery, and if the processor has no current revision the
request fails with 400. As for renderers, eligible messages have stored raw source outside Drafts and Scheduled; a
request takes 1–1000 IDs, counting duplicates toward the cap but creating one job per message, is all-or-nothing, and
returns 404 if any ID is missing and 400 if any is ineligible. Reprocessing is allowed even when a non-terminal job
already exists for the same message and processor.

Filter validation mirrors `use_renderer`: `run_processor` requires a catalogued `processor_id` (one with a current
revision, enabled or not), every other action requires it absent, and the filter editor defaults Stop to off for
`run_processor` (API and database defaults stay true) so that a later filter can still move the message.

## User experience

- **Settings → Processors** lists the catalog with each revision's availability, and a banner when execution is
  unavailable, naming the reason. Below it, the job list with state and processor filters, each job's attempt history,
  summaries and logs (plain text), artifact downloads, and retry, cancel, dismiss and bind controls, plus "Rebind
  blocked jobs" per processor. Add it to REQUIREMENTS.md § Settings Navigation.
- **Failed/blocked count:** a badge in a row of its own between the folder list and the sidebar footer, linking to
  Settings → Processors, and absent (not merely hidden) at zero. It reads `GET /processor-jobs/counts` on the existing
  30-second refresh; dismissing a failed job removes it from the count. The row is a sibling placed before
  `.sidebar-footer`, outside both the folder list's scrolling region (so it stays visible) and the footer element. That
  keeps it out of `../mysuite/spec/sidebar-footer.md`, which governs the footer row, where Settings stays the only
  control, and the footer's (8, 8) window position and its place as a non-scrolling sibling of the scrolling region.
  Neither may change to make room for the badge row; `e2e/tests/sidebar-footer.spec.ts` must pass unchanged with the
  badge shown.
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
- `build.sh` builds each as `mymail-processor-<id>` into its output directory; its existing `go test ./...` runs their
  tests. It also copies the processor's `processor.json` there. The revision in the committed `processor.json` is
  maintained by hand and increases with every change, so revisions are ordered (for example `YYYY-MM-DD.N`, like the
  renderer example); a hash would not be. Beside it, `processor.sum` is an append-only list of (revision, hash of the
  processor's build inputs: its package, `processors/internal/`, `go.mod` and `go.sum`) lines, one per released revision
  in increasing order. A test fails unless the current inputs' hash is on the last line with the current revision, so
  code cannot change without appending a line, and a new line needs a new revision. Installing one means copying the
  built `processor.json` and binary into a registration directory of the runner's registry, exactly as for a third-party
  processor. Nothing is installed automatically.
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
it names) publishes only the non-secret fields (identifier, display name, revision, processor protocol version, input
permissions, destination names, limits, retry policy) and a content hash of the registration directory into SQLite; all
of them are covered by the immutability of an (identifier, revision) pair. Like renderer registration, sync is
all-or-nothing: it runs in one transaction, and any invalid `processor.json` or configuration (including a declared
destination that the configuration does not bind), or any change to these fields of an already-published (identifier,
revision), rejects the whole sync with a non-zero exit and no change. It requires a database created by `-init` and,
like the other administrative modes, rejects `-lda-socket`, `-processor-runner` and the demo flags.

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
job storage (other non-terminal jobs are cancelled), and that copy is deleted when the attempt terminates. Retained
copies are counted for display only (see "Capacity and operations"). Moving to Trash does not cancel jobs. Permanent
deletion, including emptying Trash/Junk, cancels pending, retry-waiting and blocked work and requests cancellation of
running work; retain its input until termination. Keep bounded terminal metadata without preventing message deletion.
Cancellation is atomic with the delete: a `BEFORE DELETE ON messages` trigger copies running jobs' input, cancels the
other non-terminal jobs and sets the cancellation-requested flag on running ones, so every permanent-deletion path is
covered. It must run before the row is deleted, because attachments cascade-delete with their message and are gone by
the time an `AFTER DELETE` trigger runs. `processor_jobs.message_id` is nullable with no foreign key, following
`blocked_senders.source_message_id`, and is indexed, since emptying Trash fires the trigger once per message. The
trigger leaves it unchanged: the stale ID stays for diagnosis and is never reused, since `messages` is `AUTOINCREMENT`.
Whether the message still exists is a join; a job's input is gone when neither the message nor a retained copy exists.

## Verification

Test atomic delivery/enqueue rollback, duplicate receipt, filter ordering/drop/stop, revision pinning, blocked jobs,
capacity overflow (mail stored, job blocked) and import exclusion. Exercise concurrent claims, lease expiry, stale
completion, restart recovery, retry exhaustion and ambiguous external success with an idempotent destination. Test that
a sync installing a new revision blocks the old revision's pending and retry-waiting jobs, that bulk rebind and explicit
binding move them and record it, and that exit 0 without a valid result fails permanently. Also test the schema
migration and snapshot, demo parity, filter validation of unknown and dangling processors, job cancellation through
every permanent deletion path (single and bulk delete, emptying Trash/Junk; deleting a user folder only moves its
messages to Trash and so cancels nothing), and that the new routes are excluded from the OpenAPI token allowlist and
MCP. The e2e suite shows the badge by running the server with a test-only fake runner on the socket that fails every
attempt, so `sidebar-footer.spec.ts` runs with the badge row present.

Integration tests of the runner skip, naming the reason, when the required isolation cannot be established, as on a CI
host without it; they are run by hand on the reference deployment before enabling the feature. They must verify
filesystem/network restrictions (including that an attempt can read neither the runner's configuration nor another
processor's destinations, and can neither see nor signal the runner or another attempt), missing-sandbox refusal,
peer-credential rejection, resource limits actually enforced (not merely accepted), process-tree termination, bounded
output, input retention and cancellation, and recovery of attempts across a MyMail restart.
Exercise the protocol with a first-party Go processor and with a non-Go test processor (for example a shell script), so
nothing comes to depend on the Go helper. Each first-party processor's specification states its own tests.

Implementation must update REQUIREMENTS.md, ARCHITECTURE.md, schema snapshot and applicable OpenAPI contracts,
regenerate API code, and document concrete limits, registration/configuration/protocol schemas and deployment
prerequisites. It also adds `processors/` and `cmd/runner` to the directory overview in `AGENTS.md` and to the tree in
ARCHITECTURE.md § System structure; `-sync-processors` and `-processor-runner` to the Operating Modes table in
`AGENTS.md` and to REQUIREMENTS.md § Operational Modes; and the new routes to the description of the token-reachable
routes in `openapi.yaml` `info.description`, as excluded. ARCHITECTURE.md statements that become false must be reworded:
that deployment needs only one server binary and one database file, that SQLite is the only server-side store, and that
no persistent execution queue exists (that one becomes renderer-scoped). This document describes future behavior; it
does not assert that execution is currently implemented.
