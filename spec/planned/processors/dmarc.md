# DMARC report import processor

Status: planned, with the [server processor](../server-processors.md) feature. On implementation this document moves to
`spec/processors/dmarc.md` and the code lives in `processors/dmarc/`.

A first-party [server processor](../server-processors.md) that imports a DMARC aggregate report attached to a received
message into a separate SQLite report database, so reports can be queried across messages and over time. It is the
unattended counterpart of the [DMARC report renderer](../../renderers/dmarc.md), which shows one report while reading
one message. Everything about registration, the execution protocol, the sandbox, limits, retries and job states is the
generic contract in [server-processors.md](../server-processors.md); this document specifies only what the DMARC
processor does with its input and what it writes. It is installed like any other registration and gets no privilege a
third-party processor lacks.

## Registration

| Member | Value |
|---|---|
| identifier | `dmarc` |
| display name | `DMARC report import` |
| protocol | `1` |
| command | `["mymail-processor-dmarc"]`, the binary built from `processors/dmarc/`, relative to the registration directory |
| input permissions | attachments only; no bodies, no raw message |
| revision | maintained by hand in the committed `processor.json`, checked against `processor.sum` (see [first-party processors](../server-processors.md#first-party-processors)) |
| destinations | `REPORTS`: a dedicated writable directory holding the report database, its path bound in the runner configuration |

It is written in Go and uses the standard library plus `modernc.org/sqlite`, which the repository already depends on,
and optionally the shared protocol helper in `processors/internal/`. It does not import MyMail's `internal/` packages.

## Input selection, parsing and validation

The processor accepts exactly the inputs the renderer accepts, so that a message that renders as a report also imports
as one. It applies the renderer specification's rules by reference, reimplemented in Go:

- [Attachment selection](../../renderers/dmarc.md#attachment-selection): classification as ZIP, GZIP or XML candidate,
  and the exactly-one-candidate rule.
- [Plain XML](../../renderers/dmarc.md#plain-xml), [GZIP](../../renderers/dmarc.md#gzip) and
  [ZIP](../../renderers/dmarc.md#zip): the 8 MiB expanded-byte ceiling enforced as bytes are produced, at most 16 ZIP
  entries, stored and deflate only, and rejection of encryption, ZIP64, unsafe paths, concatenated GZIP members,
  trailing data and size or CRC mismatches. Go's `archive/zip` and `compress/gzip` accept some of these by default
  (ZIP64, multistream GZIP), so the processor adds explicit checks or parses the container itself. Decompressed data
  stays in memory; nothing is written to disk.
- [XML](../../renderers/dmarc.md#xml): UTF-8 only, no DTD or entity declarations, depth at most 32, at most 10,000
  records. With `encoding/xml`, reject any directive token and count depth and records while streaming.
- [Report validation](../../renderers/dmarc.md#report-validation), including the accepted [authentication
  results](../../renderers/dmarc.md#authentication-results).

In addition, because imports are deduplicated by report identity, `feedback/report_metadata` must hold exactly one
non-empty `org_name` and `report_id` (at most 255 characters each), and a `date_range` whose `begin` and `end` are
decimal integers of Unix seconds with `begin <= end`. The renderer does not need these and treats report metadata as
optional. The `policy_published` section is ignored, as in the renderer; storing it would need its own validation
contract first.

The renderer's input rules are the reference: when the two specifications diverge, the processor is brought into line,
unless the difference is listed here.

One difference is accepted: the renderer host refuses a message whose renderer input (metadata, bodies and attachments
together) exceeds 16 MiB, while a server processor's input has no cap beyond the message limits delivery already
enforces. A message with large bodies and a small report attachment can therefore import although it does not render.
The 8 MiB expanded-byte ceiling and the other per-report limits above apply to both.

## Result classes

| Situation | Result |
|---|---|
| No candidate attachment | `skipped`, summary “no DMARC report attachment” |
| Report imported | `succeeded`, summary “imported report `<report_id>` from `<org_name>`: N records” |
| Report already imported (same identity) | `succeeded`, summary “report `<report_id>` from `<org_name>` already imported” |
| More than one candidate, a limit exceeded, malformed or invalid input | `permanent_failure`, with a fixed explanation of the rule violated |
| Report database busy, locked or temporarily unwritable | `temporary_failure` |
| Report database schema newer than the processor understands | `permanent_failure` |

It produces no artifacts. Summaries contain only fixed text and validated report values, never attachment names or other
unvalidated message data, and are bounded by the protocol's summary limit.

## Report database

The processor creates and migrates `dmarc-reports.sqlite` in its `REPORTS` destination, versioned with `PRAGMA
user_version` like MyMail's own database. MyMail never opens it; reading it is left to the administrator's tools. The
schema is documented with the implementation, and has at least:

- `reports`: one row per report, unique on (`org_name`, `report_id`), with the date range, the MyMail job ID, message
  database ID and `Message-ID` header (from the input metadata) of the message that first imported it, and the import
  time;
- `records`: one row per record, referencing its report, with source IP, count, disposition and the policy-evaluated SPF
  and DKIM results;
- `auth_results`: the raw DKIM and SPF entries of each record, in report order.

Concurrent attempts, when the deployment runs more than one, contend for this one database; a busy or locked database is
the intended `temporary_failure` and is retried. Each report is written in one transaction. Insertion keys on the report
identity, so a retry of the same job, a reprocessing job and the same report received in another message all import it
once. An existing report is neither compared nor overwritten: the first import wins.

## Verification

- Go unit tests in `processors/dmarc/` cover each input rule with the same cases as the renderer's tests in
  `renderers/dmarc/test/`: plain XML, GZIP and ZIP reports, classification precedence, every limit at and just over its
  boundary, malformed containers, DTDs and invalid fields, plus the additional report-metadata requirements.
- Database tests cover schema creation, idempotent re-import by the same job, deduplication across messages, rollback of
  a partially written report, and a busy database yielding `temporary_failure`.
- A protocol-level test runs the built binary against a prepared input directory and checks `result.json`, so the
  processor is tested through the same interface the runner uses.
