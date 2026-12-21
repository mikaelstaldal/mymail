// Generates e2e/fixtures/renderers/dmarc-inputs/*.zip and *.xml, the hostile
// and boundary attachments browser-renderers.spec.ts feeds to the DMARC
// renderer: ZIP archives, and plain XML reports (cases with `xml` instead of
// `zip`). The 8 MiB plain-XML boundary is built by the spec at run time rather
// than committed here, and the record limit is left to the Node tests (as a
// plain file it would be 1.8 MB of fixture).
//
//   node e2e/fixtures/renderers/generate-dmarc-inputs.mjs
//
// The ZIP writer is hand-rolled on purpose: most cases are archives no
// well-behaved library will produce (lying sizes, wrong CRCs, overlapping
// entries, encryption and ZIP64 markers). Output is deterministic (fixed
// timestamp), so regenerating without changes leaves git clean.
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

const xml = (data, extra = {}) => ({ name: 'report.xml', data, ...extra });
const dirs = n => Array.from({ length: n }, (_, i) => ({ name: `d${i}/`, data: '', method: 0 }));

// expect: 'render' with the number of report rows, or 'fail'.
// Attachment-level cases (several attachments, sniffing) are in the spec;
// every file here is offered as a single attachment: report.zip
// (application/zip), or report.xml (application/xml) for `xml` cases.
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
};

export const DIR = join(dirname(fileURLToPath(import.meta.url)), 'dmarc-inputs');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(DIR, { recursive: true });
  for (const f of readdirSync(DIR)) if (f.endsWith('.zip') || f.endsWith('.xml')) rmSync(join(DIR, f));
  const table = {};
  for (const [name, c] of Object.entries(CASES)) {
    const format = c.xml ? 'xml' : 'zip';
    writeFileSync(join(DIR, `${name}.${format}`), c.xml ? c.xml() : c.zip());
    table[name] = { expect: c.expect, ...(c.rows ? { rows: c.rows } : {}), format, why: c.why };
  }
  writeFileSync(join(DIR, 'cases.json'), JSON.stringify(table, null, 2) + '\n');
  console.log(`wrote ${Object.keys(CASES).length} fixtures to ${DIR}`);
}
