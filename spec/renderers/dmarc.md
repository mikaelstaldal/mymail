# DMARC report renderer

A first-party [custom browser renderer](../browser-renderers.md) that presents a DMARC aggregate report attached to a
received message, either as a ZIP archive or as a plain XML file, as a table. Its code is in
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

This renderer implements the bounded ZIP/XML subset documented below, not full RFC or XML-schema validation.
RFC 9990 specifies plain XML or GZIP attachments. This renderer accepts plain XML and ZIP attachments.
**GZIP is not supported**, and GZIP data is never decompressed: a `report.xml.gz` with a GZIP (or any non-XML) MIME
type is not a report candidate, so a message whose only report is GZIP-compressed fails with “no DMARC report
attachment (ZIP or XML)”; one mislabelled with an XML filename or MIME type is parsed as XML and fails.

## Registration

| Member | Value |
|---|---|
| `id` | `dmarc` |
| `name` | `DMARC report` (the label of the custom view option) |
| `protocol` | `1` |
| `permissions.raw` | `false`: it reads attachments only |
| `scripts` | `zip.js`, `xml.js`, `render.js`, in that order |

It uses no third-party code or `DOMParser`. Beyond the generic browser facilities, it requires
`DecompressionStream('deflate-raw')` for inflation and `BigInt`.

## Attachment selection

Each attachment is classified once, as a ZIP candidate, an XML candidate, or neither. MIME types are compared by
their base type only: parameters after `;` are dropped, surrounding whitespace is trimmed and case is ignored.

- A **ZIP candidate** has a case-insensitive `.zip` filename suffix, MIME type `application/zip` or
  `application/x-zip-compressed`, or a ZIP local-header signature at byte zero.
- An **XML candidate** is any attachment that is not a ZIP candidate and has a case-insensitive `.xml` filename
  suffix or MIME type `application/xml` or `text/xml`.

ZIP classification takes precedence when the hints conflict: an attachment named `report.xml` that carries a ZIP
signature or a ZIP MIME type, or one named `.zip` with an XML MIME type, is a ZIP candidate and is parsed only as a
ZIP. Otherwise a malformed ZIP labelled as XML would be read as XML, or fail with a misleading XML error, instead of
failing as the malformed ZIP it is.

Count ZIP and XML candidates together, each attachment once, before parsing anything: exactly one is required.
Other attachments are ignored. No candidate fails with “no DMARC report attachment (ZIP or XML)”; more than one —
two ZIPs, two XML files, or one of each — fails with “more than one DMARC report attachment (ZIP or XML)”, even
when only one of them would parse. A candidate with malformed data fails rather than being ignored.

## Plain XML

A plain XML candidate's actual attachment bytes (not its declared `size`) must be at most 8 MiB, the same ceiling as
a ZIP's expanded bytes, checked before any decoding. Exactly 8 MiB is accepted. Its bytes then go to the same
[XML](#xml) parser, [report validation](#report-validation) and [output](#output) as a report extracted from a ZIP;
there is no separate code path. The attachment's MIME `charset` parameter is ignored: the bytes must be UTF-8 as
below.

## ZIP

Parse the ZIP container in JavaScript and never extract files to disk.

- At most 16 entries, including directories, and at most 8 MiB of actually expanded bytes across all entries. Bound
  decompression as bytes are produced, regardless of declared sizes.
- Accept only stored and deflate compression. Reject encryption, ZIP64, multipart archives, unsafe paths, malformed
  headers, size or CRC mismatches and unsupported methods.
- Parse the central directory and cross-check local headers and expanded data. Accept data descriptors (flag bit 3)
  and validate their values against the central directory. Reject conflicting or overlapping entry ranges.
- Every non-directory entry must be the single XML report; directory entries carry no expanded data. The report's
  filename must end in `.xml`, case-insensitively. Multiple report files fail with an explanation.

## XML

Parse a bounded UTF-8 XML subset in JavaScript, whether the report came from a ZIP or a plain XML attachment. Report
bytes are bounded to 8 MiB before UTF-8 decoding in either case.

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

Report metadata and published-policy sections are optional and not displayed.

## Output

One table row per record, showing source IP, message count, disposition and the policy-evaluated SPF and DKIM
results. All report values are inserted as text.

Any failure — an exceeded limit (including the record count), malformed data, or a missing or invalid required
field — throws, so the host falls back to the original view with the error in its diagnostics. Nothing is truncated
and no partial report is displayed.

## Verification

`renderers/dmarc/test/dmarc.test.mjs` exercises decompression, the ZIP and XML limits, attachment classification
(including ZIP precedence and combined ZIP/XML counting), the plain-XML byte ceiling at exactly 8 MiB and one byte
over, report validation and rendering without partial results. It runs in `build.sh` and as
`TestFirstPartyRenderers/dmarc` in `go test ./internal/renderers`.
The end-to-end suite installs this directory in the temporary registry `test-e2e.sh` builds, and feeds it the hostile
and boundary archives and plain XML reports generated by `e2e/fixtures/renderers/generate-dmarc-inputs.mjs`; the
8 MiB plain-XML boundary is built by the spec at run time.
