// Generates e2e/fixtures/renderers/dmarc-inputs/*.zip, *.gz and *.xml, the
// hostile and boundary attachments browser-renderers.spec.ts feeds to the DMARC
// renderer: ZIP archives, GZIP members (cases with `gz`) and plain XML reports
// (cases with `xml`). The 8 MiB plain-XML boundary is built by the spec at run time rather
// than committed here, and the record limit is left to the Node tests (as a
// plain file it would be 1.8 MB of fixture).
//
//   node e2e/fixtures/renderers/generate-dmarc-inputs.mjs
//
// The ZIP and GZIP writers are hand-rolled on purpose: most cases are archives no
// well-behaved library will produce (lying sizes, wrong CRCs, overlapping
// entries, encryption and ZIP64 markers, wrong GZIP trailers and flags).
// Output is deterministic (fixed timestamp, MTIME 0), so regenerating without
// changes leaves git clean.
//
// The spec derives its test list and expectations from dmarc-inputs/cases.json,
// written here from the same table, so a fixture without an expectation cannot
// exist.
import { deflateRawSync, crc32 } from 'node:zlib';
import { mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIB = 1024 * 1024;
const EXPANDED_LIMIT = 8 * MIB;
const DOS_TIME = 0x0000;
const DOS_DATE = (2026 - 1980) << 9 | 12 << 5 | 20;

export const row = (ip = '192.0.2.1', count = '42', disposition = 'reject', spf = 'pass', dkim = 'fail') =>
  `<record><row><source_ip>${ip}</source_ip><count>${count}</count><policy_evaluated>` +
  `<disposition>${disposition}</disposition><spf>${spf}</spf><dkim>${dkim}</dkim>` +
  `</policy_evaluated></row></record>`;
export const report = (...records) => `<feedback>${records.length ? records.join('') : row()}</feedback>`;
const VALID = report();

// feedback is depth 1; nesting `extra` unknown elements inside it gives depth extra + 1.
const nested = extra => `<feedback>${'<unknown>'.repeat(extra)}x${'</unknown>'.repeat(extra)}${row()}</feedback>`;

// Pads a report with a comment to exactly `size` UTF-8 bytes.
function padded(size) {
  const shell = `<feedback><!----></feedback>`.length + row().length;
  return `<feedback><!--${'x'.repeat(size - shell)}-->${row()}</feedback>`;
}

// record/auth_results. googleRow has the shape and values of a real Google
// report record: policy and raw DKIM and SPF all pass, DKIM with a selector.
export const googleRow = ip =>
  `<record><row><source_ip>${ip}</source_ip><count>1</count><policy_evaluated><disposition>none</disposition>` +
  '<dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>staldal.nu</header_from>' +
  '</identifiers><auth_results><dkim><domain>staldal.nu</domain><result>pass</result><selector>mail2026</selector>' +
  '</dkim><spf><domain>staldal.nu</domain><result>pass</result></spf></auth_results></record>';
export const GOOGLE = '<?xml version="1.0" encoding="UTF-8" ?>\n<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">' +
  '<version>1.0</version><report_metadata><org_name>google.com</org_name><report_id>1234567890</report_id>' +
  '</report_metadata><policy_published><domain>staldal.nu</domain><p>none</p></policy_published>' +
  googleRow('46.246.30.165') + googleRow('2a00:1a28:1410:5::11d3') + '</feedback>\n';
const authRow = auth => row('192.0.2.1', '1', 'none', 'pass', 'pass').replace('</record>', `<auth_results>${auth}</auth_results></record>`);
const dkimAuth = (domain, result, more = '') => `<dkim><domain>${domain}</domain><result>${result}</result>${more}</dkim>`;
const spfAuth = (domain, result, more = '') => `<spf><domain>${domain}</domain><result>${result}</result>${more}</spf>`;
// Several entries of each kind, raw results that differ from the policy
// results, RFC 7489 legacy fields, and markup that must stay text.
export const AUTH_MIXED = report(
  row('198.51.100.7', '3', 'quarantine', 'fail', 'pass').replace('</record>', '<auth_results>' +
    dkimAuth('signer.example', 'fail', '<selector>old</selector><human_result>&lt;img src=x onerror=alert(1)&gt;</human_result>') +
    spfAuth('bounce.example', 'softfail', '<scope>mfrom</scope>') +
    dkimAuth('example.com', 'pass', '<selector>new</selector>') +
    spfAuth('mx.example', 'permerror', '<scope>helo</scope>') +
    dkimAuth('legacy.example', 'temperror') + '</auth_results></record>'),
  row('192.0.2.9', '1', 'none', 'pass', 'pass'));
const authEntries = n => dkimAuth('example.com', 'pass', '<selector>s</selector>').repeat(n - 1) + spfAuth('example.com', 'pass');

const records = n => report(...Array.from({ length: n }, (_, i) => row(`192.0.${i >> 8 & 255}.${i & 255}`, String(i))));

/**
 * One archive entry. `data` is the expanded content (directories: empty).
 * Overrides corrupt individual header fields; `local*` fields corrupt only the
 * local header, `central*` only the central directory.
 */
function zip(entries, { eocdDisk = 0, trailing = Buffer.alloc(0), sharedOffsetWith = -1 } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const offsets = [];
  entries.forEach((e, i) => {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '', 'utf8');
    const method = e.method ?? 8;
    const body = e.body ?? (method === 8 ? deflateRawSync(data) : data);
    const flags = (e.descriptor ? 0x08 : 0) | (e.encrypted ? 0x01 : 0) | (e.utf8Flag ? 0x800 : 0);
    const crc = e.crc ?? crc32(data);
    const csize = e.csize ?? body.length;
    const usize = e.usize ?? data.length;
    const name = Buffer.from(e.name, 'utf8');
    const localName = Buffer.from(e.localName ?? e.name, 'utf8');
    const extra = e.zip64 ? zip64Extra(data.length, body.length) : Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(e.zip64 ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(e.descriptor ? 0 : (e.localCrc ?? crc) >>> 0, 14);
    local.writeUInt32LE(e.descriptor ? 0 : e.zip64 ? 0xffffffff : e.localCsize ?? csize, 18);
    local.writeUInt32LE(e.descriptor ? 0 : e.zip64 ? 0xffffffff : e.localUsize ?? usize, 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const parts = [local, localName, extra, body];
    if (e.descriptor) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE((e.descriptorCrc ?? crc) >>> 0, 4);
      d.writeUInt32LE(e.descriptorCsize ?? csize, 8);
      d.writeUInt32LE(e.descriptorUsize ?? usize, 12);
      parts.push(d);
    }
    const block = Buffer.concat(parts);
    offsets.push(offset);
    const localOffset = i === sharedOffsetWith ? offsets[0] : offset;
    if (i !== sharedOffsetWith) {
      locals.push(block);
      offset += block.length;
    }
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(e.zip64 ? 45 : 20, 4);
    c.writeUInt16LE(e.zip64 ? 45 : 20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt16LE(DOS_TIME, 12);
    c.writeUInt16LE(DOS_DATE, 14);
    c.writeUInt32LE(crc >>> 0, 16);
    c.writeUInt32LE(e.zip64 ? 0xffffffff : csize, 20);
    c.writeUInt32LE(e.zip64 ? 0xffffffff : usize, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(extra.length, 30);
    c.writeUInt16LE(0, 32);
    c.writeUInt16LE(eocdDisk, 34);
    c.writeUInt16LE(0, 36);
    c.writeUInt32LE(e.name.endsWith('/') ? 0x10 : 0, 38);
    c.writeUInt32LE(localOffset, 42);
    centrals.push(Buffer.concat([c, name, extra]));
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(eocdDisk, 4);
  eocd.writeUInt16LE(eocdDisk, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, trailing, cd, eocd]);
}

function zip64Extra(usize, csize) {
  const b = Buffer.alloc(20);
  b.writeUInt16LE(0x0001, 0);
  b.writeUInt16LE(16, 2);
  b.writeBigUInt64LE(BigInt(usize), 4);
  b.writeBigUInt64LE(BigInt(csize), 12);
  return b;
}

/**
 * One RFC 1952 member. `name`, `comment`, `extra` and `hcrc` add the optional
 * header fields; the other options corrupt one field each.
 */
function gzip(data, o = {}) {
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  let flags = o.flags ?? 0;
  const optional = [];
  if (o.extra) {
    flags |= 0x04;
    const len = Buffer.alloc(2);
    len.writeUInt16LE(o.extra.length);
    optional.push(len, o.extra);
  }
  if (o.name !== undefined) { flags |= 0x08; optional.push(Buffer.from(o.name + '\0', 'latin1')); }
  if (o.comment !== undefined) { flags |= 0x10; optional.push(Buffer.from(o.comment + '\0', 'latin1')); }
  if (o.hcrc) flags |= 0x02;
  const head = Buffer.concat([Buffer.from([0x1f, 0x8b, o.method ?? 8, flags, 0, 0, 0, 0, 0, 3]), ...optional]);
  const parts = [head];
  if (o.hcrc) {
    const h = Buffer.alloc(2);
    h.writeUInt16LE((crc32(head) ^ (o.badHcrc ? 0x5a5a : 0)) & 0xffff);
    parts.push(h);
  }
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE((o.crc ?? crc32(raw)) >>> 0, 0);
  trailer.writeUInt32LE((o.isize ?? raw.length) >>> 0, 4);
  parts.push(o.body ?? deflateRawSync(raw), trailer, o.trailing ?? Buffer.alloc(0));
  const out = Buffer.concat(parts);
  return o.truncate ? out.subarray(0, o.truncate) : out;
}

const xml = (data, extra = {}) => ({ name: 'report.xml', data, ...extra });
const dirs = n => Array.from({ length: n }, (_, i) => ({ name: `d${i}/`, data: '', method: 0 }));

// expect: 'render' with the number of report rows, or 'fail'.
// Attachment-level cases (several attachments, sniffing) are in the spec;
// every file here is offered as a single attachment: report.zip
// (application/zip), report.xml.gz (application/gzip) for `gz` cases, or
// report.xml (application/xml) for `xml` cases. `error`, when present, is text
// the failure reason must contain, so a case cannot pass by failing elsewhere.
export const CASES = {
  // ---- accepted ------------------------------------------------------------
  'valid': { expect: 'render', rows: 1, why: 'deflate, one record', zip: () => zip([xml(VALID)]) },
  'valid-stored': { expect: 'render', rows: 1, why: 'stored (method 0)', zip: () => zip([xml(VALID, { method: 0 })]) },
  'valid-descriptor': {
    expect: 'render', rows: 1, why: 'flag bit 3 data descriptor matching the central directory',
    zip: () => zip([xml(VALID, { descriptor: true })]),
  },
  'valid-syntax': {
    expect: 'render', rows: 3,
    why: 'BOM, UTF-8 declaration, comments, CDATA, references, attributes, whitespace, IPv6, max count, unknown and optional sections',
    zip: () => zip([xml('\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<!-- leading -->\n' +
      '<feedback xmlns="urn:x" a=\'1\'>\n<report_metadata><org_name>A &amp; B &#x3C;C&#62;</org_name>' +
      '<extra_contact_info><![CDATA[<script>alert(1)</script>]]></extra_contact_info></report_metadata>' +
      '<policy_published><domain>example.com</domain><p>reject</p></policy_published>' +
      '<future attr="&quot;&apos;&lt;&gt;&#65;">ignored</future>' +
      row('  2001:db8::1 \n', ' 9007199254740991 ', ' quarantine ', 'fail', 'pass') +
      row('198.51.100.7', '0', 'none', 'pass', 'pass') +
      row('::ffff:192.0.2.128', '7', 'reject', 'fail', 'fail') +
      '</feedback>\n')], { name: 'REPORT.XML' }),
  },
  'boundary-depth': { expect: 'render', rows: 1, why: 'XML depth exactly 32', zip: () => zip([xml(nested(31))]) },
  'boundary-entries': {
    expect: 'render', rows: 1, why: 'exactly 16 entries (15 directories + report)',
    zip: () => zip([...dirs(15), xml(VALID)]),
  },
  'boundary-records': { expect: 'render', rows: 10000, why: 'exactly 10,000 records', zip: () => zip([xml(records(10000))]) },
  'boundary-expanded': {
    expect: 'render', rows: 1, why: 'exactly 8 MiB expanded', zip: () => zip([xml(padded(EXPANDED_LIMIT))]),
  },

  // ---- parser limits, one over ---------------------------------------------
  'depth': { expect: 'fail', why: 'XML depth 33', zip: () => zip([xml(nested(32))]) },
  'entries': { expect: 'fail', why: '17 entries (16 directories + report)', zip: () => zip([...dirs(16), xml(VALID)]) },
  'records': { expect: 'fail', why: '10,001 records', zip: () => zip([xml(records(10001))]) },
  'expanded': { expect: 'fail', why: '8 MiB + 1 expanded', zip: () => zip([xml(padded(EXPANDED_LIMIT + 1))]) },
  'expanded-lying': {
    expect: 'fail', why: 'declares 200 bytes, inflates to 64 MiB: must stop as bytes are produced',
    zip: () => {
      const big = '<feedback>' + ' '.repeat(64 * MIB) + '</feedback>';
      return zip([xml(big, { usize: 200, crc: 0 })]);
    },
  },

  // ---- ZIP container --------------------------------------------------------
  'malformed-zip': { expect: 'fail', why: 'truncated local header', zip: () => Buffer.from('PK\x03\x04broken', 'latin1') },
  'crc-mismatch': { expect: 'fail', why: 'CRC differs from data', zip: () => zip([xml(VALID, { crc: 0x12345678 })]) },
  'size-mismatch': { expect: 'fail', why: 'declared size larger than data', zip: () => zip([xml(VALID, { usize: VALID.length + 1 })]) },
  'local-mismatch': {
    expect: 'fail', why: 'local header size disagrees with central directory',
    zip: () => zip([xml(VALID, { localUsize: VALID.length + 5 })]),
  },
  'local-name-mismatch': {
    expect: 'fail', why: 'local header names a different file',
    zip: () => zip([xml(VALID, { localName: 'other.xml' })]),
  },
  'descriptor-mismatch': {
    expect: 'fail', why: 'data descriptor disagrees with central directory',
    zip: () => zip([xml(VALID, { descriptor: true, descriptorCrc: 0x0badf00d })]),
  },
  'overlap': {
    expect: 'fail', why: 'two central entries share one local entry range',
    zip: () => zip([xml(VALID), xml(VALID, { name: 'again.xml' })], { sharedOffsetWith: 1 }),
  },
  'encrypted': { expect: 'fail', why: 'encryption flag', zip: () => zip([xml(VALID, { encrypted: true })]) },
  'method-bzip2': { expect: 'fail', why: 'unsupported method 12', zip: () => zip([xml(VALID, { method: 12, body: Buffer.from(VALID) })]) },
  'zip64': { expect: 'fail', why: 'ZIP64 extra field and 0xFFFFFFFF sizes', zip: () => zip([xml(VALID, { zip64: true })]) },
  'multipart': { expect: 'fail', why: 'EOCD names disk 1', zip: () => zip([xml(VALID)], { eocdDisk: 1 }) },
  'path-parent': { expect: 'fail', why: 'unsafe ../ path', zip: () => zip([xml(VALID, { name: '../report.xml' })]) },
  'path-absolute': { expect: 'fail', why: 'absolute path', zip: () => zip([xml(VALID, { name: '/report.xml' })]) },
  'path-backslash': { expect: 'fail', why: 'backslash traversal', zip: () => zip([xml(VALID, { name: '..\\report.xml' })]) },
  'two-reports': {
    expect: 'fail', why: 'two XML files', zip: () => zip([xml(VALID), xml(VALID, { name: 'second.xml' })]),
  },
  'not-xml-name': { expect: 'fail', why: 'report not named .xml', zip: () => zip([xml(VALID, { name: 'report.txt' })]) },
  'empty-archive': { expect: 'fail', why: 'no entries', zip: () => zip([]) },
  'directory-with-data': {
    expect: 'fail', why: 'a directory entry carrying data', zip: () => zip([{ name: 'd/', data: 'x', method: 0 }, xml(VALID)]),
  },

  // ---- XML subset ----------------------------------------------------------
  'malformed-xml': { expect: 'fail', why: 'unclosed element', zip: () => zip([xml('<feedback><record></feedback>')]) },
  'entities': {
    expect: 'fail', why: 'DTD with external entity',
    zip: () => zip([xml('<!DOCTYPE feedback [<!ENTITY x SYSTEM "https://renderer.invalid/entity">]>' + VALID)]),
  },
  'entity-reference': { expect: 'fail', why: 'undeclared reference &x;', zip: () => zip([xml(report(row('192.0.2.1', '4&x;2')))]) },
  'processing-instruction': {
    expect: 'fail', why: 'processing instruction other than the declaration',
    zip: () => zip([xml('<?xml-stylesheet href="https://renderer.invalid/x.xsl"?>' + VALID)]),
  },
  'encoding-latin1': {
    expect: 'fail', why: 'declaration names ISO-8859-1', zip: () => zip([xml('<?xml version="1.0" encoding="ISO-8859-1"?>' + VALID)]),
  },
  'invalid-utf8': {
    expect: 'fail', why: 'bytes that are not UTF-8',
    zip: () => zip([xml(Buffer.concat([Buffer.from('<feedback><x>'), Buffer.from([0xc3, 0x28]), Buffer.from(`</x>${row()}</feedback>`)]))]),
  },
  'bad-nesting': {
    expect: 'fail', why: 'crossed elements', zip: () => zip([xml('<feedback><a><b></a></b>' + row() + '</feedback>')]),
  },
  'wrong-root': { expect: 'fail', why: 'root is not feedback', zip: () => zip([xml(`<report>${row()}</report>`)]) },
  'no-records': { expect: 'fail', why: 'zero records', zip: () => zip([xml('<feedback><report_metadata/></feedback>')]) },
  'missing-dkim': {
    expect: 'fail', why: 'required field missing',
    zip: () => zip([xml(report(row().replace('<dkim>fail</dkim>', '')))]),
  },
  'duplicate-spf': {
    expect: 'fail', why: 'required field twice', zip: () => zip([xml(report(row().replace('<spf>pass</spf>', '<spf>pass</spf><spf>fail</spf>')))]),
  },
  'bad-ip': { expect: 'fail', why: 'invalid IPv4 literal', zip: () => zip([xml(report(row('192.0.2.256')))]) },
  'bad-ip-markup': {
    expect: 'fail', why: 'markup smuggled as an IP', zip: () => zip([xml(report(row('&lt;img src=x onerror=alert(1)&gt;')))]),
  },
  'bad-count': { expect: 'fail', why: 'count 2^53', zip: () => zip([xml(report(row('192.0.2.1', '9007199254740992')))]) },
  'negative-count': { expect: 'fail', why: 'count -1', zip: () => zip([xml(report(row('192.0.2.1', '-1')))]) },
  'bad-disposition': { expect: 'fail', why: 'disposition outside the enum', zip: () => zip([xml(report(row('192.0.2.1', '1', 'deny')))]) },
  'bad-spf': { expect: 'fail', why: 'spf softfail is not pass/fail', zip: () => zip([xml(report(row('192.0.2.1', '1', 'none', 'softfail')))]) },
  'partial': {
    expect: 'fail', why: 'one bad record among good ones: no partial report',
    zip: () => zip([xml(report(row(), row('192.0.2.2', 'many')))]),
  },

  // ---- record/auth_results, in every container -------------------------------
  'auth-google': { expect: 'render', rows: 2, why: 'Google-shaped report with auth_results', zip: () => zip([xml(GOOGLE)]) },
  'gz-auth-google': { expect: 'render', rows: 2, why: 'GZIP, Google-shaped report with auth_results', gz: () => gzip(GOOGLE) },
  'xml-auth-google': { expect: 'render', rows: 2, why: 'plain XML, Google-shaped report with auth_results', xml: () => GOOGLE },
  'xml-auth-mixed': {
    expect: 'render', rows: 2, why: 'several DKIM and SPF entries, raw differs from policy, legacy fields, absent auth_results',
    xml: () => AUTH_MIXED,
  },
  'auth-max': { expect: 'render', rows: 1, why: 'exactly 64 auth_results entries in a record', zip: () => zip([xml(report(authRow(authEntries(64))))]) },
  'auth-excess': {
    expect: 'fail', error: 'more than 64 auth_results entries', why: '65 auth_results entries in a record',
    zip: () => zip([xml(report(authRow(authEntries(65))))]),
  },
  'auth-duplicate-domain': {
    expect: 'fail', error: 'dkim 1 has more than one domain', why: 'a DKIM result with two domains',
    zip: () => zip([xml(report(authRow(dkimAuth('a.example', 'pass', '<domain>b.example</domain>'))))]),
  },
  'auth-duplicate-auth-results': {
    expect: 'fail', error: 'more than one auth_results', why: 'two auth_results in a record',
    zip: () => zip([xml(report(authRow(spfAuth('a.example', 'pass')).replace('</record>', '<auth_results/></record>')))]),
  },
  'gz-auth-bad-result': {
    expect: 'fail', error: 'spf 1 has an invalid result', why: 'GZIP, SPF result outside the enum: no partial report',
    gz: () => gzip(report(googleRow('192.0.2.1'), authRow(spfAuth('a.example', 'hardfail')))),
  },
  'xml-auth-markup': {
    expect: 'fail', error: 'must contain only text', why: 'plain XML, an element inside a DKIM domain',
    xml: () => report(authRow(dkimAuth('<b>a.example</b>', 'pass'))),
  },

  // ---- plain XML attachments (no ZIP), same parser ---------------------------
  'xml-valid': { expect: 'render', rows: 1, why: 'plain XML report', xml: () => VALID },
  'xml-syntax': {
    expect: 'render', rows: 2, why: 'plain XML with BOM, UTF-8 declaration, comment, CDATA and references',
    xml: () => '\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<!-- leading -->\n<feedback>' +
      '<report_metadata><org_name>A &amp; B</org_name><extra_contact_info><![CDATA[<script>alert(1)</script>]]>' +
      '</extra_contact_info></report_metadata>' + row('2001:db8::1') + row('198.51.100.7', '0', 'none', 'pass', 'pass') + '</feedback>\n',
  },
  'xml-boundary-depth': { expect: 'render', rows: 1, why: 'plain XML, depth exactly 32', xml: () => nested(31) },
  'xml-malformed': { expect: 'fail', why: 'plain XML, unclosed element', xml: () => '<feedback><record></feedback>' },
  'xml-entities': {
    expect: 'fail', why: 'plain XML, DTD with external entity',
    xml: () => '<!DOCTYPE feedback [<!ENTITY x SYSTEM "https://renderer.invalid/entity">]>' + VALID,
  },
  'xml-encoding-latin1': {
    expect: 'fail', why: 'plain XML declaring ISO-8859-1', xml: () => '<?xml version="1.0" encoding="ISO-8859-1"?>' + VALID,
  },
  'xml-invalid-utf8': {
    expect: 'fail', why: 'plain XML, bytes that are not UTF-8',
    xml: () => Buffer.concat([Buffer.from('<feedback><x>'), Buffer.from([0xc3, 0x28]), Buffer.from(`</x>${row()}</feedback>`)]),
  },
  'xml-depth': { expect: 'fail', why: 'plain XML, depth 33', xml: () => nested(32) },
  'xml-wrong-root': { expect: 'fail', why: 'plain XML, root is not feedback', xml: () => `<report>${row()}</report>` },
  'xml-partial': {
    expect: 'fail', why: 'plain XML, one bad record among good ones: no partial report',
    xml: () => report(row(), row('192.0.2.2', 'many')),
  },

  // ---- GZIP attachments (RFC 9990 §3.5.2), same parser ----------------------
  'gz-valid': { expect: 'render', rows: 1, why: 'GZIP member, no optional header fields', gz: () => gzip(VALID) },
  'gz-headers': {
    expect: 'render', rows: 2, why: 'GZIP with FTEXT, FEXTRA, FNAME, FCOMMENT and a correct FHCRC',
    gz: () => gzip(report(row(), row('2001:db8::2', '5')), {
      flags: 0x01, extra: Buffer.from('AB\x02\x00xy', 'latin1'), name: 'report.xml', comment: 'aggregate report', hcrc: true,
    }),
  },
  'gz-boundary-expanded': { expect: 'render', rows: 1, why: 'GZIP, exactly 8 MiB expanded', gz: () => gzip(padded(EXPANDED_LIMIT)) },
  'gz-expanded': {
    expect: 'fail', error: 'GZIP report expands beyond 8388608 bytes', why: 'GZIP, 8 MiB + 1 expanded',
    gz: () => gzip(padded(EXPANDED_LIMIT + 1)),
  },
  'gz-expanded-lying': {
    expect: 'fail', error: 'GZIP report expands beyond 8388608 bytes',
    why: 'ISIZE claims 200 bytes, inflates to 64 MiB: must stop as bytes are produced',
    gz: () => gzip(Buffer.from('<feedback>' + ' '.repeat(64 * MIB) + '</feedback>'), { isize: 200, crc: 0 }),
  },
  'gz-crc': { expect: 'fail', error: 'Malformed GZIP', why: 'GZIP trailer CRC-32 differs from data', gz: () => gzip(VALID, { crc: 0x12345678 }) },
  'gz-isize': { expect: 'fail', error: 'Malformed GZIP', why: 'GZIP trailer ISIZE one too large', gz: () => gzip(VALID, { isize: VALID.length + 1 }) },
  'gz-truncated-trailer': {
    expect: 'fail', error: 'Malformed GZIP', why: 'GZIP missing the last trailer byte', gz: () => gzip(VALID, { truncate: -1 }),
  },
  'gz-truncated-data': {
    expect: 'fail', error: 'Malformed GZIP', why: 'GZIP cut off inside the deflate data', gz: () => gzip(records(50), { truncate: 40 }),
  },
  'gz-truncated-header': { expect: 'fail', error: 'Malformed GZIP: truncated header', why: 'GZIP header cut at 6 bytes', gz: () => gzip(VALID, { truncate: 6 }) },
  'gz-corrupt-deflate': {
    expect: 'fail', error: 'Malformed GZIP', why: 'invalid deflate block type', gz: () => gzip(VALID, { body: Buffer.from([0xff, 0xff, 0xff]) }),
  },
  'gz-method': { expect: 'fail', error: 'compression method 7', why: 'GZIP CM 7 (not deflate)', gz: () => gzip(VALID, { method: 7 }) },
  'gz-reserved-flags': { expect: 'fail', error: 'reserved header flags', why: 'GZIP reserved FLG bit 5 set', gz: () => gzip(VALID, { flags: 0x20 }) },
  'gz-header-crc': {
    expect: 'fail', error: 'header CRC mismatch', why: 'GZIP FHCRC differs from the header',
    gz: () => gzip(VALID, { name: 'report.xml', hcrc: true, badHcrc: true }),
  },
  'gz-boundary-concatenated': {
    expect: 'fail', error: 'Malformed GZIP', why: 'second member starts in the next decoder input slice',
    gz: () => {
      const base = gzip(VALID);
      const first = gzip(VALID, { name: 'x'.repeat(1024 - base.length - 1) });
      if (first.length !== 1024) throw new Error('GZIP boundary fixture must be exactly one input slice');
      return Buffer.concat([first, gzip(VALID)]);
    },
  },
  'gz-boundary-trailing': {
    expect: 'fail', error: 'Malformed GZIP', why: 'copied trailer starts in the next decoder input slice',
    gz: () => {
      const base = gzip(VALID);
      const first = gzip(VALID, { name: 'x'.repeat(1024 - base.length - 1) });
      if (first.length !== 1024) throw new Error('GZIP boundary fixture must be exactly one input slice');
      return Buffer.concat([first, first.subarray(first.length - 8)]);
    },
  },
  'gz-trailing': {
    expect: 'fail', error: 'Malformed GZIP', why: 'bytes after the GZIP member', gz: () => gzip(VALID, { trailing: Buffer.from('junk') }),
  },
  'gz-concatenated': {
    expect: 'fail', error: 'Malformed GZIP', why: 'two concatenated GZIP members (rejected by the browser contract)',
    gz: () => gzip(report(row()), { trailing: gzip(report(row('192.0.2.2'))) }),
  },
  'gz-invalid-utf8': {
    expect: 'fail', error: 'not valid UTF-8', why: 'GZIP of bytes that are not UTF-8',
    gz: () => gzip(Buffer.concat([Buffer.from('<feedback><x>'), Buffer.from([0xc3, 0x28]), Buffer.from(`</x>${row()}</feedback>`)])),
  },
  'gz-entities': {
    expect: 'fail', error: 'DTD', why: 'GZIP of XML with an external entity',
    gz: () => gzip('<!DOCTYPE feedback [<!ENTITY x SYSTEM "https://renderer.invalid/entity">]>' + VALID),
  },
  'gz-wrong-root': { expect: 'fail', error: 'Not a DMARC', why: 'GZIP, root is not feedback', gz: () => gzip(`<report>${row()}</report>`) },
  'gz-partial': {
    expect: 'fail', error: 'invalid count', why: 'GZIP, one bad record among good ones: no partial report',
    gz: () => gzip(report(row(), row('192.0.2.2', 'many'))),
  },
};

export const DIR = join(dirname(fileURLToPath(import.meta.url)), 'dmarc-inputs');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(DIR, { recursive: true });
  for (const f of readdirSync(DIR)) if (/\.(zip|gz|xml)$/.test(f)) rmSync(join(DIR, f));
  const table = {};
  for (const [name, c] of Object.entries(CASES)) {
    const format = c.xml ? 'xml' : c.gz ? 'gz' : 'zip';
    writeFileSync(join(DIR, `${name}.${format}`), c[format]());
    table[name] = {
      expect: c.expect, ...(c.rows ? { rows: c.rows } : {}), format, ...(c.error ? { error: c.error } : {}), why: c.why,
    };
  }
  writeFileSync(join(DIR, 'cases.json'), JSON.stringify(table, null, 2) + '\n');
  console.log(`wrote ${Object.keys(CASES).length} fixtures to ${DIR}`);
}
