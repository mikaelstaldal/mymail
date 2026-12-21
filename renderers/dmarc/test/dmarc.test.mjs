// Tests for the first-party DMARC renderer: the ZIP reader's limits and
// validation, the XML subset, the report fields, and the rendered table.
// Run with `node --test` (TestDMARCRenderer in internal/renderers runs it as
// part of `go test ./...`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';

const dir = new URL('../', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', dir), 'utf8'));

// Fake DOM, enough for render.js; textContent is the only way text gets in.
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.text = ''; this.className = ''; }
  appendChild(c) { this.children.push(c); return c; }
  set textContent(v) { this.text = String(v); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  findAll(tag) { return [...(this.tag === tag ? [this] : []), ...this.children.flatMap((c) => c.findAll(tag))]; }
}

// load runs the manifest's scripts in order in one scope, as the frame does.
function load() {
  const window = {};
  const document = { createElement: (t) => new FakeNode(t), head: new FakeNode('head') };
  const code = manifest.scripts.map((s) => fs.readFileSync(new URL(s, dir), 'utf8')).join('\n;\n');
  // Test harness only: evaluates the renderer's own, checked-in scripts.
  const api = new Function('window', 'document',
    code + '\nreturn { DmarcZip, DmarcXml, DmarcReport };')(window, document);
  return { ...api, window, document };
}

const { DmarcZip, DmarcReport, window, document } = load();

// ---- ZIP builder ---------------------------------------------------------

function localHeader(e, name, flags, method, crc, csize, usize, extra) {
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(flags, 6);
  lh.writeUInt16LE(method, 8);
  lh.writeUInt32LE(e.descriptor ? 0 : crc, 14);
  lh.writeUInt32LE(e.descriptor ? 0 : csize, 18);
  lh.writeUInt32LE(e.descriptor ? 0 : usize, 22);
  const lname = e.localName !== undefined ? Buffer.from(e.localName) : name;
  lh.writeUInt16LE(lname.length, 26);
  lh.writeUInt16LE(extra.length, 28);
  return Buffer.concat([lh, lname, extra]);
}

function describe(e) {
  const name = Buffer.from(e.name, e.latin1 ? 'latin1' : 'utf8');
  const raw = Buffer.from(e.data ?? '');
  const method = e.method ?? 8;
  const comp = e.compressed ?? (method === 8 ? zlib.deflateRawSync(raw) : raw);
  const crc = e.crc ?? zlib.crc32(raw);
  const usize = e.usize ?? raw.length;
  const csize = e.csize ?? comp.length;
  const flags = (e.flags ?? 0) | (e.descriptor ? 0x8 : 0) | (e.utf8 ? 0x800 : 0);
  const extra = e.extra ?? Buffer.alloc(0);
  const parts = [localHeader(e, name, flags, method, crc, csize, usize, extra), comp];
  if (e.descriptor) {
    const d = Buffer.alloc(16);
    d.writeUInt32LE(0x08074b50, 0);
    d.writeUInt32LE(e.descriptorCrc ?? crc, 4);
    d.writeUInt32LE(csize, 8);
    d.writeUInt32LE(usize, 12);
    parts.push(e.descriptorNoSignature ? d.subarray(4) : d);
  }
  return { name, method, crc, usize, csize, flags, extra, local: Buffer.concat(parts) };
}

function localBytes(e) {
  return describe(e).local;
}

function zip(entries, opts = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const d = describe(e);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(d.flags, 8);
    ch.writeUInt16LE(d.method, 10);
    ch.writeUInt32LE(d.crc, 16);
    ch.writeUInt32LE(d.csize, 20);
    ch.writeUInt32LE(d.usize, 24);
    ch.writeUInt16LE(d.name.length, 28);
    ch.writeUInt16LE(d.extra.length, 30);
    ch.writeUInt16LE(e.diskStart ?? 0, 34);
    ch.writeUInt32LE(e.offset ?? offset, 42);
    central.push(Buffer.concat([ch, d.name, d.extra]));
    locals.push(d.local);
    offset += d.local.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.disk ?? 0, 4);
  eocd.writeUInt16LE(opts.count ?? entries.length, 8);
  eocd.writeUInt16LE(opts.count ?? entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const comment = Buffer.from(opts.comment ?? '');
  eocd.writeUInt16LE(comment.length, 20);
  const all = Buffer.concat([...locals, cd, eocd, comment, Buffer.from(opts.trailer ?? '')]);
  return new Uint8Array(all).buffer;
}

// ---- report builder ------------------------------------------------------

function record({ ip = '192.0.2.1', count = '3', disposition = 'none', spf = 'pass', dkim = 'fail', extra = '' } = {}) {
  return `<record><row><source_ip>${ip}</source_ip><count>${count}</count>` +
    `<policy_evaluated><disposition>${disposition}</disposition><dkim>${dkim}</dkim><spf>${spf}</spf>` +
    `</policy_evaluated></row>${extra}<identifiers><header_from>example.com</header_from></identifiers>` +
    `<auth_results><spf><domain>example.com</domain><result>pass</result></spf></auth_results></record>`;
}

function report(records = [record()], { decl = '<?xml version="1.0" encoding="UTF-8"?>\n', open = '<feedback>', close = '</feedback>' } = {}) {
  return decl + open + '<report_metadata><org_name>Example &amp; Co</org_name></report_metadata>' +
    '<policy_published><domain>example.com</domain><p>none</p></policy_published>' +
    records.join('\n') + close;
}

const enc = (s) => new TextEncoder().encode(s);
const zipAttachment = (buffer, extra = {}) => ({
  id: 1, filename: 'report.zip', content_type: 'application/zip', size: buffer.byteLength, data: buffer, ...extra,
});

async function rejects(promise, pattern) {
  await assert.rejects(promise, (e) => {
    assert.match(e.message, pattern);
    return true;
  });
}

// ---- ZIP ---------------------------------------------------------------

test('crc32 matches zlib', () => {
  const data = enc('The quick brown fox');
  assert.equal(DmarcZip.crc32(data), zlib.crc32(Buffer.from(data)));
});

test('reads stored, deflated, directory and data-descriptor entries', async () => {
  const entries = await DmarcZip.read(zip([
    { name: 'dir/', data: '', method: 0 },
    { name: 'dir/a.xml', data: 'deflated data '.repeat(100) },
    { name: 'b.txt', data: 'stored', method: 0 },
    { name: 'c.txt', data: 'with descriptor', descriptor: true },
    { name: 'd.txt', data: 'descriptor without signature', descriptor: true, descriptorNoSignature: true },
    { name: 'é.txt', data: 'utf-8 name', utf8: true },
  ], { comment: 'archive comment' }));
  assert.deepEqual(entries.map((e) => [e.name, e.isDir, new TextDecoder().decode(e.data)]), [
    ['dir/', true, ''],
    ['dir/a.xml', false, 'deflated data '.repeat(100)],
    ['b.txt', false, 'stored'],
    ['c.txt', false, 'with descriptor'],
    ['d.txt', false, 'descriptor without signature'],
    ['é.txt', false, 'utf-8 name'],
  ]);
});

test('entry count limit counts directories', async () => {
  const entries = (n) => Array.from({ length: n }, (_, i) => ({ name: `d${i}/`, method: 0 }));
  assert.equal((await DmarcZip.read(zip(entries(16)))).length, 16);
  await rejects(DmarcZip.read(zip(entries(17))), /more than 16 entries/);
});

test('expanded bytes are bounded as they are produced', async () => {
  const big = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
  // Honest sizes, over the limit.
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: big }])), /expands beyond/);
  // Exactly at the limit is fine.
  const exact = await DmarcZip.read(zip([{ name: 'a.xml', data: big.subarray(1) }]));
  assert.equal(exact[0].data.length, 8 * 1024 * 1024);
  // A bomb claiming to be small is stopped at its claimed size, not inflated.
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: big, usize: 100 }])), /expands beyond/);
  // The limit is shared by all entries.
  const half = Buffer.alloc(4 * 1024 * 1024 + 1, 0x62);
  await rejects(DmarcZip.read(zip([{ name: 'a.txt', data: half }, { name: 'b.txt', data: half }])), /expands beyond/);
  await rejects(DmarcZip.read(zip([{ name: 'a.txt', data: half, method: 0 }, { name: 'b.txt', data: half, method: 0 }])), /expands beyond/);
});

const malformed = [
  ['encrypted', [{ name: 'a.xml', data: 'x', flags: 0x1 }], /Encrypted/],
  ['strong encryption', [{ name: 'a.xml', data: 'x', flags: 0x40 }], /Encrypted/],
  ['AES extra field', [{ name: 'a.xml', data: 'x', extra: Buffer.from([0x01, 0x99, 0, 0]) }], /Encrypted/],
  ['ZIP64 extra field', [{ name: 'a.xml', data: 'x', extra: Buffer.from([0x01, 0x00, 0, 0]) }], /ZIP64/],
  ['ZIP64 sizes', [{ name: 'a.xml', data: 'x', usize: 0xffffffff }], /ZIP64/],
  ['bad extra field', [{ name: 'a.xml', data: 'x', extra: Buffer.from([0x55, 0x55, 9, 0]) }], /extra field/],
  ['unsupported method', [{ name: 'a.xml', data: 'x', method: 12, compressed: Buffer.from('x') }], /compression method 12/],
  ['parent path', [{ name: '../a.xml', data: 'x' }], /Unsafe/],
  ['absolute path', [{ name: '/a.xml', data: 'x' }], /Unsafe/],
  ['backslash path', [{ name: 'a\\b.xml', data: 'x' }], /Unsafe/],
  ['drive path', [{ name: 'C:a.xml', data: 'x' }], /Unsafe/],
  ['empty segment', [{ name: 'a//b.xml', data: 'x' }], /Unsafe/],
  ['dot segment', [{ name: './a.xml', data: 'x' }], /Unsafe/],
  ['control character', [{ name: 'a\u0001.xml', data: 'x' }], /Unsafe/],
  ['non-ASCII name without UTF-8 flag', [{ name: 'é.xml', data: 'x', latin1: true }], /name encoding/],
  ['duplicate names', [{ name: 'a.xml', data: 'x' }, { name: 'a.xml', data: 'y' }], /duplicate/],
  ['CRC mismatch', [{ name: 'a.xml', data: 'x', crc: 1 }], /CRC/],
  ['stored size mismatch', [{ name: 'a.xml', data: 'xy', method: 0, usize: 1 }], /size mismatch/],
  ['deflated size mismatch', [{ name: 'a.xml', data: 'xy', usize: 3 }], /size mismatch/],
  ['corrupt deflate data', [{ name: 'a.xml', data: 'x', compressed: Buffer.from([0xff, 0xff, 0xff]), usize: 1 }], /compressed data/],
  ['trailing data after deflate stream', [{ name: 'a.xml', data: 'x', compressed: Buffer.concat([zlib.deflateRawSync('x'), Buffer.from('junk')]) }], /compressed data/],
  ['local name differs', [{ name: 'a.xml', data: 'x', localName: 'b.xml' }], /disagree/],
  ['descriptor CRC differs', [{ name: 'a.xml', data: 'x', descriptor: true, descriptorCrc: 5 }], /descriptor/],
  ['directory with data', [{ name: 'd/', data: 'x', method: 0 }], /directory entry with data/],
  ['multipart start disk', [{ name: 'a.xml', data: 'x', diskStart: 1 }], /Multipart/],
  ['local header offset out of range', [{ name: 'a.xml', data: 'x', offset: 5000 }], /local header/],
];
for (const [name, entries, pattern] of malformed) {
  test(`rejects ZIP: ${name}`, async () => {
    await rejects(DmarcZip.read(zip(entries)), pattern);
  });
}

test('rejects archive-level damage', async () => {
  const good = zip([{ name: 'a.xml', data: 'x' }]);
  await rejects(DmarcZip.read(good.slice(0, good.byteLength - 1)), /end of central directory/);
  await rejects(DmarcZip.read(new ArrayBuffer(10)), /end of central directory/);
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: 'x' }], { trailer: 'garbage' })), /end of central directory/);
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: 'x' }], { disk: 1 })), /Multipart/);
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: 'x' }], { count: 0xffff })), /ZIP64/);
  await rejects(DmarcZip.read(zip([{ name: 'a.xml', data: 'x' }], { count: 2 })), /central directory/);
  // A ZIP64 end-of-central-directory locator in front of the end record.
  const b = Buffer.from(good);
  const eocd = b.length - 22;
  const withLocator = Buffer.concat([b.subarray(0, eocd), Buffer.alloc(20), b.subarray(eocd)]);
  withLocator.writeUInt32LE(0x07064b50, eocd);
  withLocator.writeUInt32LE(withLocator.readUInt32LE(withLocator.length - 6) + 0, withLocator.length - 6);
  await rejects(DmarcZip.read(new Uint8Array(withLocator).buffer), /ZIP64|central directory/);
});

test('rejects overlapping entries', async () => {
  // The second entry's local header lives inside the first entry's data.
  const inner = { name: 'b.txt', data: 'inner', method: 0 };
  const outerName = 'a.txt';
  const archive = zip([
    { name: outerName, data: localBytes(inner), method: 0 },
    { ...inner, offset: 30 + outerName.length },
  ]);
  await rejects(DmarcZip.read(archive), /overlapping/);
});

// ---- report: attachments -------------------------------------------------

test('finds the report in the single ZIP attachment and ignores others', async () => {
  const xml = report();
  const attachments = [
    { id: 2, filename: 'note.pdf', content_type: 'application/pdf', size: 3, data: enc('%PD').buffer },
    zipAttachment(zip([{ name: 'dir/', method: 0 }, { name: 'dir/REPORT.XML', data: xml }])),
  ];
  const bytes = await DmarcReport.findReportXml(attachments);
  assert.equal(new TextDecoder().decode(bytes), xml);
});

test('ZIP candidates: by name, by type, or by signature', () => {
  const plain = { filename: 'x.bin', content_type: 'application/octet-stream', data: enc('hello').buffer };
  assert.equal(DmarcReport.isZipCandidate(plain), false);
  assert.equal(DmarcReport.isZipCandidate({ ...plain, filename: 'X.ZIP' }), true);
  assert.equal(DmarcReport.isZipCandidate({ ...plain, content_type: 'Application/Zip; name=x' }), true);
  assert.equal(DmarcReport.isZipCandidate({ ...plain, content_type: 'application/x-zip-compressed' }), true);
  assert.equal(DmarcReport.isZipCandidate({ ...plain, data: zip([]) .slice(0, 0) }), false);
  assert.equal(DmarcReport.isZipCandidate({ ...plain, data: zip([{ name: 'a', data: 'x' }]) }), true);
});

test('attachment-level failures', async () => {
  const one = zip([{ name: 'a.xml', data: report() }]);
  await rejects(DmarcReport.findReportXml([]), /no DMARC report attachment \(ZIP or XML\)/);
  await rejects(DmarcReport.findReportXml([zipAttachment(one), zipAttachment(one, { id: 2 })]), /more than one DMARC report attachment \(ZIP or XML\): 2/);
  // A candidate with malformed data fails rather than being ignored.
  await rejects(DmarcReport.findReportXml([zipAttachment(enc('not a zip').buffer)]), /Malformed ZIP/);
  await rejects(DmarcReport.findReportXml([zipAttachment(zip([{ name: 'a.xml', data: 'x' }, { name: 'b.xml', data: 'y' }]))]), /exactly one report file, not 2/);
  await rejects(DmarcReport.findReportXml([zipAttachment(zip([{ name: 'd/', method: 0 }]))]), /exactly one report file, not 0/);
  await rejects(DmarcReport.findReportXml([zipAttachment(zip([{ name: 'a.txt', data: 'x' }]))]), /not an \.xml file/);
});

// ---- report: plain XML attachments ---------------------------------------

const xmlAttachment = (data, extra = {}) => {
  const buffer = typeof data === 'string' ? enc(data).buffer : data;
  return { id: 3, filename: 'report.xml', content_type: 'application/xml', size: buffer.byteLength, data: buffer, ...extra };
};
const other = { id: 9, filename: 'notes.txt', content_type: 'text/plain', size: 5, data: enc('notes').buffer };

// padTo returns a valid report of exactly n UTF-8 bytes, padded with a comment.
function padTo(n) {
  const shell = report([record()], { decl: '', open: '<feedback><!---->' });
  assert.ok(n >= shell.length);
  return report([record()], { decl: '', open: `<feedback><!--${'x'.repeat(n - shell.length)}-->` });
}

test('XML candidates: by .xml name or XML content type, parameters and case normalized', () => {
  const plain = { filename: 'x.bin', content_type: 'application/octet-stream', data: enc('<feedback/>').buffer };
  assert.equal(DmarcReport.isXmlCandidate(plain), false);
  assert.equal(DmarcReport.reportKind(plain), null);
  for (const extra of [
    { filename: 'report.xml' }, { filename: 'REPORT.XmL' },
    { content_type: 'application/xml' }, { content_type: 'Text/XML; charset=UTF-8' },
    { content_type: ' APPLICATION/XML ;name="r"' },
  ]) {
    assert.equal(DmarcReport.reportKind({ ...plain, ...extra }), 'xml', JSON.stringify(extra));
  }
  // Not XML: a suffix in the middle, or XML-flavoured types that are not these two.
  for (const extra of [
    { filename: 'report.xml.txt' }, { filename: 'reportxml' },
    { content_type: 'application/xhtml+xml' }, { content_type: 'application/xml-dtd' }, { content_type: 'text/plain; x=text/xml' },
  ]) {
    assert.equal(DmarcReport.reportKind({ ...plain, ...extra }), null, JSON.stringify(extra));
  }
  // GZIP is not a report format this renderer accepts.
  assert.equal(DmarcReport.reportKind({ ...plain, filename: 'report.xml.gz', content_type: 'application/gzip' }), null);
});

test('ZIP classification takes precedence over XML hints', () => {
  const archive = zip([{ name: 'a.xml', data: report() }]);
  // XML name or type, ZIP signature.
  assert.equal(DmarcReport.reportKind({ filename: 'report.xml', content_type: 'application/xml', data: archive }), 'zip');
  // XML name, ZIP type; XML type, ZIP name: the data is not even a ZIP.
  const text = enc(report()).buffer;
  assert.equal(DmarcReport.reportKind({ filename: 'report.xml', content_type: 'application/zip', data: text }), 'zip');
  assert.equal(DmarcReport.reportKind({ filename: 'report.zip', content_type: 'text/xml', data: text }), 'zip');
});

test('a plain XML attachment is the report, beside ignored non-report attachments', async () => {
  const xml = report();
  const bytes = await DmarcReport.findReportXml([other, xmlAttachment(xml), { ...other, id: 10, filename: 'logo.png', content_type: 'image/png' }]);
  assert.equal(new TextDecoder().decode(bytes), xml);
  // Recognised by type alone, or by name alone.
  await DmarcReport.findReportXml([xmlAttachment(xml, { filename: 'report', content_type: 'text/xml; charset=utf-8' })]);
  await DmarcReport.findReportXml([xmlAttachment(xml, { content_type: 'application/octet-stream' })]);
});

test('a malformed ZIP with XML hints fails as a ZIP, not as XML', async () => {
  // Both carry the ZIP signature; neither is a valid archive.
  const broken = enc('PK\x03\x04<feedback/>').buffer;
  await rejects(DmarcReport.findReportXml([xmlAttachment(broken)]), /Malformed ZIP/);
  // A valid XML body labelled as a ZIP is still treated as a ZIP.
  await rejects(DmarcReport.findReportXml([xmlAttachment(report(), { content_type: 'application/zip' })]), /ZIP/);
});

test('ZIP and XML candidates are counted together, once each', async () => {
  const archive = zipAttachment(zip([{ name: 'a.xml', data: report() }]));
  const xml = xmlAttachment(report());
  await rejects(DmarcReport.findReportXml([archive, xml]), /more than one DMARC report attachment \(ZIP or XML\): 2/);
  await rejects(DmarcReport.findReportXml([xml, xmlAttachment(report(), { id: 4, filename: 'b.XML' })]), /: 2$/);
  // An attachment with both ZIP and XML hints counts once, not twice.
  await DmarcReport.findReportXml([xmlAttachment(archive.data)]);
  await rejects(DmarcReport.findReportXml([xmlAttachment(archive.data), xml, other]), /: 2$/);
  // Counting happens before parsing: a malformed second candidate does not mask the ambiguity.
  await rejects(DmarcReport.findReportXml([xml, xmlAttachment('<bad', { id: 5 })]), /more than one/);
  await rejects(DmarcReport.findReportXml([other]), /no DMARC report attachment/);
});

test('plain XML is bounded at exactly 8 MiB of actual bytes', async () => {
  const limit = 8 * 1024 * 1024;
  assert.equal(DmarcReport.MAX_REPORT_BYTES, limit);
  assert.equal(DmarcReport.MAX_REPORT_BYTES, DmarcZip.MAX_EXPANDED);
  const exact = padTo(limit);
  assert.equal(enc(exact).byteLength, limit);
  const records = await DmarcReport.parseReport(await DmarcReport.findReportXml([xmlAttachment(exact)]));
  assert.equal(records.length, 1);
  // One byte over fails before decoding, whatever the attachment claims its size is.
  const over = xmlAttachment(padTo(limit + 1), { size: 10 });
  await rejects(DmarcReport.findReportXml([over]), /XML report attachment is larger than 8388608 bytes/);
  // Even bytes that are not UTF-8 fail on size first: nothing was decoded.
  await rejects(DmarcReport.findReportXml([xmlAttachment(new Uint8Array(limit + 1).fill(0xff).buffer)]), /larger than/);
  // parseReport enforces the same ceiling for any caller.
  await rejects(DmarcReport.parseReport(new Uint8Array(limit + 1)), /larger than 8388608 bytes/);
});

const badPlainXml = [
  ['malformed', '<feedback><record></feedback>', /mismatched/],
  ['DTD with entities', '<!DOCTYPE f [<!ENTITY x SYSTEM "https://renderer.invalid/e">]>' + report([record()], { decl: '' }), /DTD/],
  ['other encoding', report([record()], { decl: '<?xml version="1.0" encoding="ISO-8859-1"?>' }), /encoding/],
  ['invalid UTF-8', new Uint8Array([0x3c, 0x66, 0xff, 0x3e]).buffer, /UTF-8/],
  ['depth 33', report([record({ extra: '<x>'.repeat(31) + '</x>'.repeat(31) })]), /depth 32/],
  ['10,001 records', report(Array(10001).fill(record())), /more than 10000 records/],
  ['invalid field', report([record(), record({ count: 'x' })]), /count/],
  ['wrong root', '<report/>', /Not a DMARC/],
];
for (const [name, data, pattern] of badPlainXml) {
  test(`rejects plain XML report: ${name}`, async () => {
    const root = new FakeNode('div');
    await rejects(window.renderMessage({
      metadata: {}, body_text: null, body_html: null, attachments: [other, xmlAttachment(data)],
    }, root, { log() {} }), pattern);
    assert.equal(root.children.length, 0);
  });
}

test('plain XML shares the report parser: BOM, declaration, depth and record limits', async () => {
  const bom = '\uFEFF<?xml version="1.0" encoding="UTF-8"?>' + report([record()], { decl: '' });
  assert.equal((await DmarcReport.parseReport(await DmarcReport.findReportXml([xmlAttachment(bom)]))).length, 1);
  const deep = report([record({ extra: '<x>'.repeat(30) + '</x>'.repeat(30) })]);
  assert.equal((await DmarcReport.parseReport(await DmarcReport.findReportXml([xmlAttachment(deep)]))).length, 1);
  const many = report(Array(10000).fill(record()));
  assert.equal((await DmarcReport.parseReport(await DmarcReport.findReportXml([xmlAttachment(many)]))).length, 10000);
});

// ---- report: XML -------------------------------------------------------

test('parses a report with the accepted XML features', async () => {
  const xml = '\uFEFF<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<!-- generated -->\n' +
    '<d:feedback xmlns:d="urn:ietf:params:xml:ns:dmarc-2.0" a=\'1\' b="&lt;&#65;&#x42;&quot;">' +
    '<record><row><source_ip>\n  2001:DB8::1 \n</source_ip><count><![CDATA[1]]>2</count><policy_evaluated>' +
    '<disposition>quarantine</disposition><dkim>pass</dkim><spf>fail</spf><reason><type>other</type></reason>' +
    '</policy_evaluated></row><unknown><deeper/></unknown></record>' +
    record({ ip: '0.0.0.0', count: '9007199254740991', disposition: 'reject' }) +
    '</d:feedback>\n<!-- trailing -->\n';
  const records = await DmarcReport.parseReport(enc(xml));
  assert.deepEqual(records, [
    { sourceIp: '2001:DB8::1', count: 12n, disposition: 'quarantine', spf: 'fail', dkim: 'pass' },
    { sourceIp: '0.0.0.0', count: 9007199254740991n, disposition: 'reject', spf: 'pass', dkim: 'fail' },
  ]);
});

const badXml = [
  ['other encoding', report([record()], { decl: '<?xml version="1.0" encoding="ISO-8859-1"?>' }), /encoding/],
  ['DOCTYPE', report([record()], { decl: '<!DOCTYPE feedback>' }), /DTD/],
  ['entity declaration', '<!DOCTYPE f [<!ENTITY x "y">]><feedback/>', /DTD/],
  ['external entity', '<!DOCTYPE f SYSTEM "http://example.com/x.dtd"><feedback>&x;</feedback>', /DTD/],
  ['processing instruction', report([record()], { decl: '<?xml-stylesheet href="x"?>' }), /declaration|Processing/],
  ['PI inside', report([record() + '<?php x ?>']), /Processing/],
  ['declaration not first', ' ' + report(), /Processing/],
  ['unknown entity', report([record({ ip: '&foo;' })]), /reference/],
  ['bare ampersand', report([record({ ip: 'a & b' })]), /reference/],
  ['forbidden character reference', report([record({ ip: '&#0;' })]), /forbidden/],
  ['forbidden raw character', report([record({ ip: '\u0001' })]), /forbidden/],
  ['mismatched tags', '<feedback><record></feedback></record>', /mismatched/],
  ['unclosed', '<feedback><record>', /unclosed/],
  ['two roots', '<feedback></feedback><feedback></feedback>', /more than one root/],
  ['text after root', '<feedback></feedback>x', /outside the root/],
  ['empty document', '', /no root/],
  ['duplicate attribute', '<feedback a="1" a="2"></feedback>', /duplicate attribute/],
  ['unquoted attribute', '<feedback a=1></feedback>', /unquoted/],
  ['"<" in attribute', '<feedback a="<"></feedback>', /attribute/],
  ['"--" in comment', '<feedback><!-- a -- b --></feedback>', /comment/],
  ['"]]>" in text', '<feedback>]]></feedback>', /]]>/],
  ['wrong root', report([record()], { open: '<report>', close: '</report>' }), /Not a DMARC/],
  ['no records', report([]), /no records/],
  ['missing source_ip', report([record().replace(/<source_ip>.*<\/source_ip>/, '')]), /no row\/source_ip/],
  ['missing dkim', report([record().replace(/<dkim>.*<\/dkim>/, '')]), /no row\/policy_evaluated\/dkim/],
  ['duplicate count', report([record().replace('<count>', '<count>1</count><count>')]), /more than one row\/count/],
  ['second row', report([record().replace('</row>', '</row><row><source_ip>192.0.2.9</source_ip></row>')]), /more than one/],
  ['element inside a scalar', report([record({ ip: '<b>192.0.2.1</b>' })]), /only text/],
  ['bad IPv4', report([record({ ip: '256.1.1.1' })]), /source_ip/],
  ['IPv4 leading zero', report([record({ ip: '01.1.1.1' })]), /source_ip/],
  ['hostname', report([record({ ip: 'mail.example.com' })]), /source_ip/],
  ['bad IPv6', report([record({ ip: '2001:db8:::1' })]), /source_ip/],
  ['negative count', report([record({ count: '-1' })]), /count/],
  ['fractional count', report([record({ count: '1.0' })]), /count/],
  ['count too large', report([record({ count: '9007199254740992' })]), /count/],
  ['empty count', report([record({ count: ' ' })]), /count/],
  ['bad disposition', report([record({ disposition: 'Reject' })]), /disposition/],
  ['bad SPF', report([record({ spf: 'softfail' })]), /SPF or DKIM/],
  ['bad DKIM', report([record({ dkim: 'none' })]), /SPF or DKIM/],
];
for (const [name, xml, pattern] of badXml) {
  test(`rejects report: ${name}`, async () => {
    await rejects(DmarcReport.parseReport(enc(xml)), pattern);
  });
}

test('rejects invalid UTF-8', async () => {
  await rejects(DmarcReport.parseReport(new Uint8Array([0x3c, 0xff, 0x3e])), /UTF-8/);
});

test('depth limit is 32', async () => {
  const nest = (n) => '<x>'.repeat(n) + '</x>'.repeat(n);
  // feedback is depth 1; 31 more levels inside it is depth 32.
  const ok = report([record({ extra: nest(29) })]); // feedback/record + 29 + ... = 31
  await DmarcReport.parseReport(enc(ok));
  const at32 = report([record({ extra: nest(30) })]);
  await DmarcReport.parseReport(enc(at32));
  const over = report([record({ extra: nest(31) })]);
  await rejects(DmarcReport.parseReport(enc(over)), /depth 32/);
});

test('record limit is 10,000, and exceeding it fails the whole report', async () => {
  const r = record();
  const ok = await DmarcReport.parseReport(enc(report(Array(10000).fill(r))));
  assert.equal(ok.length, 10000);
  await rejects(DmarcReport.parseReport(enc(report(Array(10001).fill(r)))), /more than 10000 records/);
});

test('IP literals', () => {
  for (const ip of ['1.2.3.4', '255.255.255.255', '0.0.0.0']) assert.ok(DmarcReport.isIPv4(ip), ip);
  for (const ip of ['1.2.3', '1.2.3.4.5', '1.2.3.256', '1.2.3.04', ' 1.2.3.4', '1.2.3.4/24']) assert.ok(!DmarcReport.isIPv4(ip), ip);
  for (const ip of ['::', '::1', '1::', '2001:db8::1', '1:2:3:4:5:6:7:8', '1::2:3:4:5:6:7', '::ffff:192.0.2.1', '1:2:3:4:5:6:1.2.3.4', 'ABCD:ef01::']) {
    assert.ok(DmarcReport.isIPv6(ip), ip);
  }
  for (const ip of [':', ':1::', '1::2::3', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7', '12345::', '::g', '1:2:3:4:5:6:7:1.2.3.4', '::1.2.3', 'fe80::1%eth0', '1:2:3:4:5:6:7:8::']) {
    assert.ok(!DmarcReport.isIPv6(ip), ip);
  }
});

// ---- rendering -----------------------------------------------------------

test('renderMessage shows one row per record, as text', async () => {
  assert.equal(typeof window.renderMessage, 'function');
  const xml = report([
    record({ ip: '192.0.2.1', count: '2' }),
    record({ ip: '2001:db8::5', count: '5', disposition: 'reject', spf: 'fail', dkim: 'fail' }),
  ]).replace('Example &amp; Co', '&lt;img src=x onerror=alert(1)&gt;');
  const root = new FakeNode('div');
  const logs = [];
  await window.renderMessage({
    metadata: {}, body_text: null, body_html: null,
    attachments: [zipAttachment(zip([{ name: 'r.xml', data: xml }]))],
  }, root, { log: (level, text) => logs.push([level, text]) });
  const rows = root.findAll('tbody')[0].findAll('tr');
  assert.deepEqual(rows.map((tr) => tr.children.map((td) => td.textContent)), [
    ['192.0.2.1', '2', 'none', 'pass', 'fail'],
    ['2001:db8::5', '5', 'reject', 'fail', 'fail'],
  ]);
  assert.match(root.textContent, /2 records, 7 messages/);
  assert.deepEqual(logs, [['info', 'Rendered 2 DMARC record(s)']]);
  assert.equal(document.head.findAll('style').length, 1);
});

test('renderMessage renders a plain XML attachment like a zipped one', async () => {
  const xml = report([record({ ip: '198.51.100.7', count: '4', disposition: 'quarantine' })]);
  const root = new FakeNode('div');
  const logs = [];
  await window.renderMessage({
    metadata: {}, body_text: null, body_html: null,
    attachments: [other, xmlAttachment(xml, { filename: 'example.com!example.org!1!2.xml', content_type: 'text/xml; charset="utf-8"' })],
  }, root, { log: (level, text) => logs.push([level, text]) });
  const rows = root.findAll('tbody')[0].findAll('tr');
  assert.deepEqual(rows.map((tr) => tr.children.map((td) => td.textContent)), [['198.51.100.7', '4', 'quarantine', 'pass', 'fail']]);
  assert.deepEqual(logs, [['info', 'Rendered 1 DMARC record(s)']]);
});

test('renderMessage fails, showing nothing, on mixed ZIP and XML report attachments', async () => {
  const root = new FakeNode('div');
  await rejects(window.renderMessage({
    metadata: {}, body_text: null, body_html: null,
    attachments: [zipAttachment(zip([{ name: 'r.xml', data: report() }])), xmlAttachment(report())],
  }, root, { log() {} }), /more than one DMARC report attachment/);
  assert.equal(root.children.length, 0);
});

test('renderMessage fails, showing nothing, on an invalid report', async () => {
  const root = new FakeNode('div');
  await rejects(window.renderMessage({
    metadata: {}, body_text: null, body_html: null,
    attachments: [zipAttachment(zip([{ name: 'r.xml', data: report([record(), record({ count: 'x' })]) }]))],
  }, root, { log() {} }), /count/);
  assert.equal(root.children.length, 0);
});
