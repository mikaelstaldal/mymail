# DMARC report renderer

A first-party [custom browser renderer](../browser-renderers.md) that presents a DMARC aggregate report attached to a
received message, as a plain XML file, a GZIP-compressed XML file or a ZIP archive, as a table. Its code is in
[`renderers/dmarc/`](../../renderers/dmarc/) and installs like any other
registration; everything about registration, the frame, protocol version 1, limits and isolation is the generic
contract in [browser-renderers.md](../browser-renderers.md). This document specifies only what the DMARC renderer does
with its input. Install it with `-renderers renderers` from this checkout, or copy `renderers/dmarc/` into a registry
that also contains any third-party renderers. It is not embedded or installed automatically.

## Published report format

The current aggregate-report specification is
[RFC 9990: DMARC Aggregate Reporting](https://www.rfc-editor.org/rfc/rfc9990.html), published in May 2026.
Its [Appendix A](https://www.rfc-editor.org/rfc/rfc9990.html#appendix-A) defines the XML schema, and
[Appendix B](https://www.rfc-editor.org/rfc/rfc9990.html#appendix-B) contains a sample report. It obsoletes
[RFC 7489](https://www.rfc-editor.org/rfc/rfc7489.html), whose
[Section 7.2](https://www.rfc-editor.org/rfc/rfc7489.html#section-7.2) and
[Appendix C](https://www.rfc-editor.org/rfc/rfc7489.html#appendix-C) describe the earlier aggregate-report format.

[RFC 9990 Section 3.5.2](https://www.rfc-editor.org/rfc/rfc9990.html#section-3.5.2) specifies the email attachment:
an XML file, either plain (`text/xml`, extension `xml`) or GZIP-compressed (`application/gzip`, extension `xml.gz`).
This renderer accepts both, and **additionally accepts ZIP archives for compatibility with Google/Gmail**.

The renderer implements the bounded subset documented below. It is **not** a full RFC 9990 implementation and does
**not** validate against the XML schema: it parses a bounded XML subset, checks only the fields it displays, and
ignores the rest.

## Registration

| Member | Value |
|---|---|
| `id` | `dmarc` |
| `name` | `DMARC report` (the label of the custom view option) |
| `protocol` | `1` |
| `permissions.raw` | `false`: it reads attachments only |
| `scripts` | `zip.js`, `gzip.js`, `xml.js`, `render.js`, in that order |

It uses no third-party code or `DOMParser`. Beyond the generic browser facilities, it requires
`DecompressionStream('deflate-raw')` for ZIP entries, `DecompressionStream('gzip')` for GZIP attachments, and
`BigInt`.

## Attachment selection

Each attachment is classified once, as a ZIP, GZIP or XML candidate, or as none of them. MIME types are compared by
their base type only: parameters after `;` are dropped, surrounding whitespace is trimmed and case is ignored.
Filename suffixes are compared case-insensitively.

| Kind | Signature at byte 0 | Filename suffix | MIME type |
|---|---|---|---|
| ZIP | local-header signature `50 4B 03 04` | `.zip` | `application/zip`, `application/x-zip-compressed` |
| GZIP | magic `1F 8B` | `.gz` or `.gzip` (so also `.xml.gz`) | `application/gzip`, `application/x-gzip` |
| XML | — | `.xml` | `application/xml`, `text/xml` |

When an attachment carries hints for more than one kind, the first matching rule wins:

1. a ZIP signature makes it a ZIP candidate;
2. otherwise a GZIP signature makes it a GZIP candidate;
3. otherwise a ZIP filename or MIME type makes it a ZIP candidate;
4. otherwise a GZIP filename or MIME type makes it a GZIP candidate;
5. otherwise an XML filename or MIME type makes it an XML candidate.

The two signatures cannot both match, so whenever the bytes name a container they decide, whatever the metadata says:
a GZIP file named `report.zip` is decompressed as GZIP, and a ZIP archive named `report.xml.gz` is read as ZIP.
Metadata decides only when there is no signature, and then ZIP before GZIP, as ZIP classification took precedence
before GZIP was supported. Any compressed hint beats an XML hint, so an attachment with a ZIP or GZIP signature, name
or type is **never** parsed as XML: `report.xml` carrying a ZIP or GZIP signature, or a ZIP or GZIP MIME type, and
`report.xml.gz` with an XML MIME type are compressed candidates. Malformed compressed data therefore fails as the
malformed ZIP or GZIP it is, instead of being read as XML or failing with a misleading XML error.

Count ZIP, GZIP and XML candidates together, each attachment once, before parsing anything: exactly one is required.
Other attachments are ignored. No candidate fails with “no DMARC report attachment (ZIP, GZIP or XML)”; more than
one — of the same kind or of different kinds — fails with “more than one DMARC report attachment (ZIP, GZIP or XML)”,
even when only one of them would parse. A candidate with malformed data fails rather than being ignored.

## Plain XML

A plain XML candidate's actual attachment bytes (not its declared `size`) must be at most 8 MiB, the same ceiling as
a ZIP's or GZIP's expanded bytes, checked before any decoding. Exactly 8 MiB is accepted. Its bytes then go to the same
[XML](#xml) parser, [report validation](#report-validation) and [output](#output) as a report extracted from a ZIP;
there is no separate code path. The attachment's MIME `charset` parameter is ignored: the bytes must be UTF-8 as
below.

## GZIP

A GZIP candidate is a single [RFC 1952](https://www.rfc-editor.org/rfc/rfc1952.html) member whose decompressed bytes
are the XML report. They go to the same [XML](#xml) parser, [report validation](#report-validation) and
[output](#output) as plain XML. Nothing is written anywhere; decompressed data stays in memory.

- Decompress with the browser's `DecompressionStream('gzip')`, reading its output as a stream. At most 8 MiB of
  actually produced bytes, the same ceiling as ZIP and plain XML; exactly 8 MiB is accepted. The limit is enforced as
  bytes are produced, regardless of the ISIZE the trailer declares, and exceeding it, or any decompression failure,
  cancels the stream. Compressed input is handed to the decoder 1 KiB at a time, on demand: a decoder may inflate a
  whole input chunk before any output is read (Chromium does), so a single large chunk would let a bomb expand far
  past the limit, and a bad trailer would then error the stream before the limit was checked.
- Before decompressing, check the header: the magic, compression method 8 (deflate), no reserved flag bits set, and
  every optional field present within the data. `FTEXT`, `FEXTRA`, `FNAME`, `FCOMMENT` and `FHCRC` are accepted and
  their contents are ignored, except that a header CRC must match.
- Reject corrupt or truncated deflate data, a truncated header or trailer, a CRC-32 or ISIZE mismatch, and any bytes
  after the member. The browser's gzip decoder reports these; it does not say which one failed, so they share the
  message “Malformed GZIP: invalid compressed data, trailer or trailing bytes”. After a successful decode the renderer
  also cross-checks the final 8 bytes as the trailer (CRC-32 and size of what was actually produced), as an additional
  CRC and size check. Rejection of trailing data still depends on the browser decoder;
  the final-byte cross-check alone cannot detect a copied trailer appended after a valid member.
- **Concatenated members are rejected.** RFC 1952 allows a file of several members, but RFC 9990 describes one
  compressed XML file, and the browser contract treats a second member as trailing data: Node 24.24 and Chromium 145
  both reject it with `TypeError` (measured 2026-12-21, including a second member after an empty first one). The Node
  and end-to-end tests pin this. Other engines are untested; one that accepted several members would still fail the
  trailer cross-check unless every member before the last is empty.

## ZIP

Parse the ZIP container in JavaScript and never extract files to disk.

- At most 16 entries, including directories, and at most 8 MiB of actually expanded bytes across all entries. Bound
  decompression as bytes are produced, regardless of declared sizes. Feed compressed input in 1 KiB slices, as for
  GZIP, to limit temporary expansion within a decoder step.
- Accept only stored and deflate compression. Reject encryption, ZIP64, multipart archives, unsafe paths, malformed
  headers, size or CRC mismatches and unsupported methods.
- Parse the central directory and cross-check local headers and expanded data. Accept data descriptors (flag bit 3)
  and validate their values against the central directory. Reject conflicting or overlapping entry ranges.
- Every non-directory entry must be the single XML report; directory entries carry no expanded data. The report's
  filename must end in `.xml`, case-insensitively. Multiple report files fail with an explanation.

## XML

Parse a bounded UTF-8 XML subset in JavaScript, whether the report came from a ZIP, a GZIP or a plain XML attachment.
Report bytes are bounded to 8 MiB before UTF-8 decoding in every case.

- Allow the XML declaration, elements, quoted attributes, comments, CDATA and predefined or numeric character
  references.
- Reject DTDs, entity declarations, other processing instructions, invalid nesting and invalid references.
- Accept a UTF-8 BOM, but reject an XML declaration naming any encoding other than UTF-8.
- Depth at most 32 and at most 10,000 records. Unknown elements are ignored, subject to the same depth and byte
  limits.

## Report validation

The root element must be `feedback`. At least one `feedback/record` is required. Under each record, the paths
`row/source_ip`, `row/count`, `row/policy_evaluated/disposition`, `row/policy_evaluated/spf` and
`row/policy_evaluated/dkim` must each occur exactly once; surrounding whitespace in scalar text is allowed.

| Field | Valid values |
|---|---|
| Source IP | an IPv4 or IPv6 literal |
| Count | a decimal integer from 0 through 9007199254740991 |
| Disposition | `none`, `quarantine` or `reject` |
| SPF, DKIM | `pass` or `fail` |

Report metadata and published-policy sections are optional and not displayed. Other record children, such as
`identifiers`, are ignored.

### Authentication results

`record/auth_results` holds the raw DKIM and SPF results the reporting organization recorded, “uninterpreted with
respect to DMARC” ([RFC 9990 Section 3.1.1.11](https://www.rfc-editor.org/rfc/rfc9990.html#section-3.1.1.11)). The
renderer accepts the **union** of the RFC 9990 and RFC 7489 shapes, so reports from either generation render. It is
deliberately more lenient than both schemas in two places, for compatibility with reports this renderer already
displayed: `auth_results` itself is optional, and SPF entries need not occur.

| Element | Occurrences accepted | RFC 9990 | RFC 7489 |
|---|---|---|---|
| `record/auth_results` | 0 or 1 | exactly 1 | exactly 1 |
| `auth_results/dkim` | 0 or more | 0 or more | 0 or more |
| `auth_results/spf` | 0 or more | 0 or 1 | 1 or more |
| `dkim/domain`, `spf/domain` | exactly 1 | exactly 1 | exactly 1 |
| `dkim/result`, `spf/result` | exactly 1 | exactly 1 | exactly 1 |
| `dkim/selector` | 0 or 1 | exactly 1 | 0 or 1 |
| `spf/scope` | 0 or 1 | 0 or 1 | exactly 1 |
| `dkim/human_result`, `spf/human_result` | 0 or 1 | 0 or 1 | 0 or 1 (DKIM only) |

| Field | Valid values |
|---|---|
| DKIM `result` | `none`, `pass`, `fail`, `policy`, `neutral`, `temperror`, `permerror` |
| SPF `result` | `none`, `pass`, `fail`, `softfail`, `policy`, `neutral`, `temperror`, `permerror` |
| SPF `scope` | `mfrom`, or `helo` (RFC 7489 only) |
| `domain` | any text of at most 255 characters, including empty |
| `selector` | any text of at most 255 characters |
| `human_result` | any text of at most 1,024 characters |

- Only `auth_results` directly under `record` is read; elsewhere it is an unknown element. Its `dkim` and `spf`
  children may be interleaved in any order, and the fields within an entry may come in any order (the schemas use
  `xs:all`). Entries are kept in report order, per kind.
- At most **64** `dkim` and `spf` entries together per record; the 65th fails the report. This bounds the output of
  one row. The report as a whole is bounded by the shared limits: 8 MiB of report bytes, depth 32 (`dkim` and `spf`
  are at depth 4), 10,000 records and the frame's serialized-output limit.
- A field occurring twice in an entry, or `auth_results` occurring twice in a record, fails the report, as do a
  missing `domain` or `result`, a value outside the enumerations (compared case-sensitively, after trimming
  surrounding whitespace, like every scalar), an over-long value and an element inside a field.
- An empty `selector` or `human_result` is treated as absent. `human_result`'s RFC 9990 `lang` attribute is ignored.
  Unknown children of `auth_results` and of an entry are ignored, like any unknown element.
- Nothing is verified: the renderer does no DNS lookups and no cryptography, and does not relate the values to the
  policy-evaluated results or to the message it is rendering.

## Output

One table row per record. The columns are Source IP, Messages, Disposition, **Policy SPF** and **Policy DKIM** (the
`policy_evaluated` results: DMARC's aligned verdicts), then **DKIM authentication** and **SPF authentication** (the
raw `auth_results` entries). The two pairs are labelled apart because they can legitimately disagree: a raw DKIM
pass for an unaligned domain is a policy DKIM fail. A note above the table says that the authentication columns are
the results as reported for the messages the reporter counted, were not verified, and say nothing about the message
being viewed.

An authentication cell lists one line per entry in report order — the result, the domain (`(empty domain)` when
empty), then `selector …` or `scope …` and a parenthesized `human_result` when present — or a dash when the record has
no entries of that kind, including when it has no `auth_results`. Failing raw results (`fail`, `softfail`,
`temperror`, `permerror`) are highlighted like failing policy results. All report values are inserted as text.

Any failure — an exceeded limit (including the record count), malformed data, or a missing or invalid required
field — throws, so the host falls back to the original view with the error in its diagnostics. Nothing is truncated
and no partial report is displayed.

## Verification

`renderers/dmarc/test/dmarc.test.mjs` exercises decompression, the ZIP, GZIP and XML limits, attachment
classification (including signature and ZIP precedence and combined ZIP/GZIP/XML counting), the GZIP header,
trailer, truncation, trailing-data and concatenated-member cases, cancellation on overflow, the shared 8 MiB ceiling
at exactly 8 MiB and one byte over for plain XML and GZIP, report validation and rendering without partial results,
and `auth_results`: a Google-shaped sample through every container, several and absent entries, raw results that
differ from the policy results, legacy fields, every result value, optional and empty fields, duplicate, missing and
invalid fields, the 64-entry cap, length caps and markup kept as text. It runs in `build.sh` and as
`TestFirstPartyRenderers/dmarc` in `go test ./internal/renderers`.
The end-to-end suite installs this directory in the temporary registry `test-e2e.sh` builds, and feeds it the hostile
and boundary archives, GZIP members and plain XML reports generated by
`e2e/fixtures/renderers/generate-dmarc-inputs.mjs` (including `auth_results` cases in every container), in Chromium;
the 8 MiB plain-XML boundary is built by the spec at run time.
