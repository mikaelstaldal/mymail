// Tests for the first-party DMARC renderer: the ZIP and GZIP readers' limits
// and validation, attachment classification, the XML subset, the report
// fields, and the rendered table.
// Run with `node --test` (TestFirstPartyRenderers in internal/renderers runs it as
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
// `DecompressionStream` may be replaced to observe how the scripts use it.
function load({ DecompressionStream: DS = globalThis.DecompressionStream } = {}) {
  const window = {};
  const document = { createElement: (t) => new FakeNode(t), head: new FakeNode('head') };
  const code = manifest.scripts.map((s) => fs.readFileSync(new URL(s, dir), 'utf8')).join('\n;\n');
  // Test harness only: evaluates the renderer's own, checked-in scripts.
  const api = new Function('window', 'document', 'DecompressionStream',
    code + '\nreturn { DmarcZip, DmarcGzip, DmarcXml, DmarcReport };')(window, document, DS);
  return { ...api, window, document };
}

const { DmarcZip, DmarcGzip, DmarcReport, window, document } = load();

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
  await rejects(DmarcReport.findReportXml([]), /no DMARC report attachment \(ZIP, GZIP or XML\)/);
  await rejects(DmarcReport.findReportXml([zipAttachment(one), zipAttachment(one, { id: 2 })]), /more than one DMARC report attachment \(ZIP, GZIP or XML\): 2/);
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
  // A GZIP hint is a GZIP candidate, never an XML one, even when the name also says .xml.
  assert.equal(DmarcReport.reportKind({ ...plain, filename: 'report.xml.gz', content_type: 'application/gzip' }), 'gzip');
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
  await rejects(DmarcReport.findReportXml([archive, xml]), /more than one DMARC report attachment \(ZIP, GZIP or XML\): 2/);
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
    { sourceIp: '2001:DB8::1', count: 12n, disposition: 'quarantine', spf: 'fail', dkim: 'pass', auth: null },
    { sourceIp: '0.0.0.0', count: 9007199254740991n, disposition: 'reject', spf: 'pass', dkim: 'fail',
      auth: { dkim: [], spf: [{ domain: 'example.com', result: 'pass' }] } },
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
    ['192.0.2.1', '2', 'none', 'pass', 'fail', '\u2014', 'pass example.com'],
    ['2001:db8::5', '5', 'reject', 'fail', 'fail', '\u2014', 'pass example.com'],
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
  assert.deepEqual(rows.map((tr) => tr.children.map((td) => td.textContent)), [['198.51.100.7', '4', 'quarantine', 'pass', 'fail', '\u2014', 'pass example.com']]);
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

// ---- GZIP ----------------------------------------------------------------

// gz builds one RFC 1952 member by hand, so any field can be optional or wrong.
function gz(data, o = {}) {
  const raw = Buffer.from(data);
  let flags = o.flags ?? 0;
  const opt = [];
  if (o.extra) { flags |= 0x04; const x = Buffer.alloc(2); x.writeUInt16LE(o.extra.length); opt.push(x, o.extra); }
  if (o.name !== undefined) { flags |= 0x08; opt.push(Buffer.from(o.name + '\0', 'latin1')); }
  if (o.comment !== undefined) { flags |= 0x10; opt.push(Buffer.from(o.comment + '\0', 'latin1')); }
  if (o.hcrc) flags |= 0x02;
  const head = Buffer.concat([Buffer.from([0x1f, 0x8b, o.method ?? 8, flags, 0, 0, 0, 0, 0, 3]), ...opt]);
  const parts = [head];
  if (o.hcrc) {
    const h = Buffer.alloc(2);
    h.writeUInt16LE((zlib.crc32(head) ^ (o.badHcrc ? 1 : 0)) & 0xffff);
    parts.push(h);
  }
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE((o.crc ?? zlib.crc32(raw)) >>> 0, 0);
  trailer.writeUInt32LE((o.isize ?? raw.length) >>> 0, 4);
  parts.push(o.deflated ?? zlib.deflateRawSync(raw), trailer, o.trailing ?? Buffer.alloc(0));
  return new Uint8Array(Buffer.concat(parts)).buffer;
}

const gzAttachment = (buffer, extra = {}) => ({
  id: 5, filename: 'report.xml.gz', content_type: 'application/gzip', size: buffer.byteLength, data: buffer, ...extra,
});

test('reads a GZIP member, with and without optional header fields', async () => {
  const text = 'gzip data '.repeat(50);
  const decode = async (b) => new TextDecoder().decode(await DmarcGzip.read(b));
  assert.equal(await decode(gz(text)), text);
  assert.equal(await decode(new Uint8Array(zlib.gzipSync(text)).buffer), text);
  assert.equal(await decode(gz(text, {
    flags: 0x01, extra: Buffer.from('AB\x02\x00xy', 'latin1'), name: 'report.xml', comment: 'from a reporter', hcrc: true,
  })), text);
  assert.equal(await decode(gz('')), '');
});

const malformedGzip = [
  ['truncated header', () => gz('x').slice(0, 5), /truncated header/],
  ['no data after the header', () => gz('x').slice(0, 10), /truncated data/],
  ['unterminated name', () => new Uint8Array([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3, 0x61, 0x62]).buffer, /truncated header/],
  ['extra field past the end', () => new Uint8Array([0x1f, 0x8b, 8, 0x04, 0, 0, 0, 0, 0, 3, 0xff, 0x00, 1]).buffer, /truncated header/],
  ['compression method 7', () => gz('x', { method: 7 }), /compression method 7/],
  ['reserved flag', () => gz('x', { flags: 0x20 }), /reserved header flags/],
  ['header CRC mismatch', () => gz('x', { name: 'r.xml', hcrc: true, badHcrc: true }), /header CRC/],
  ['CRC mismatch', () => gz('hello', { crc: 1 }), /Malformed GZIP/],
  ['ISIZE mismatch', () => gz('hello', { isize: 6 }), /Malformed GZIP/],
  ['truncated trailer', () => gz('hello').slice(0, -1), /Malformed GZIP/],
  ['truncated deflate data', () => { const b = gz('hello '.repeat(200)); return b.slice(0, 20); }, /Malformed GZIP/],
  ['corrupt deflate data', () => gz('x', { deflated: Buffer.from([0xff, 0xff, 0xff]) }), /Malformed GZIP/],
  ['trailing bytes', () => gz('hello', { trailing: Buffer.from('junk') }), /Malformed GZIP/],
  ['trailing zero bytes', () => gz('hello', { trailing: Buffer.alloc(8) }), /Malformed GZIP/],
  ['concatenated members', () => gz('hello', { trailing: Buffer.from(gz(' world')) }), /Malformed GZIP/],
  ['an empty member before the report', () => gz('', { trailing: Buffer.from(gz('hello')) }), /Malformed GZIP/],
];
for (const [name, build, pattern] of malformedGzip) {
  test(`rejects GZIP: ${name}`, async () => {
    await rejects(DmarcGzip.read(build()), pattern);
  });
}

test('GZIP expansion is bounded at exactly 8 MiB, shared with ZIP and plain XML', async () => {
  const limit = 8 * 1024 * 1024;
  assert.equal(DmarcGzip.MAX_EXPANDED, limit);
  assert.equal(DmarcGzip.MAX_EXPANDED, DmarcReport.MAX_REPORT_BYTES);
  const exact = padTo(limit);
  const bytes = await DmarcReport.findReportXml([gzAttachment(gz(exact))]);
  assert.equal(bytes.byteLength, limit);
  assert.equal((await DmarcReport.parseReport(bytes)).length, 1);
  await rejects(DmarcReport.findReportXml([gzAttachment(gz(padTo(limit + 1)))]), /GZIP report expands beyond 8388608 bytes/);
  // ISIZE is never trusted: a member claiming 200 bytes is stopped as it is produced.
  await rejects(DmarcGzip.read(gz(Buffer.alloc(16 * limit, 0x20), { isize: 200, crc: 0 })), /expands beyond/);
  // Nor does a huge claim matter for small output (the browser rejects the mismatch).
  await rejects(DmarcGzip.read(gz('hello', { isize: 0xffffffff })), /Malformed GZIP/);
});

test('GZIP input is fed in small slices, and decompression is cancelled when the limit is exceeded', async () => {
  let produced = 0;
  let largestInput = 0;
  let cancelled = false;
  class SpyStream {
    constructor(format) {
      assert.equal(format, 'gzip');
      const real = new DecompressionStream(format);
      const reader = real.readable.getReader();
      // Record each compressed chunk the renderer hands the decoder.
      const tap = new TransformStream({
        transform(chunk, controller) { largestInput = Math.max(largestInput, chunk.length); controller.enqueue(chunk); },
      });
      tap.readable.pipeTo(real.writable).catch(() => {});
      this.writable = tap.writable;
      this.readable = new ReadableStream({
        async pull(controller) {
          const r = await reader.read();
          if (r.done) { controller.close(); return; }
          produced += r.value.length;
          controller.enqueue(r.value);
        },
        cancel(reason) { cancelled = true; return reader.cancel(reason); },
      }, { highWaterMark: 0 });
    }
  }
  const spied = load({ DecompressionStream: SpyStream });
  const bomb = gz(Buffer.alloc(64 * 1024 * 1024, 0x20), { isize: 200, crc: 0 });
  await rejects(spied.DmarcGzip.read(bomb), /expands beyond/);
  assert.ok(cancelled, 'the stream is cancelled');
  // A single large input chunk would let a decoder inflate all of it in one step (Chromium does).
  assert.ok(largestInput > 0 && largestInput <= 1024, `largest input chunk ${largestInput} bytes`);
  assert.ok(produced < 9 * 1024 * 1024, `stopped after ${produced} bytes, not 64 MiB`);
});

test('ZIP input is fed in small slices, and decompression is cancelled when the limit is exceeded', async () => {
  let produced = 0;
  let largestInput = 0;
  let cancelled = false;
  class SpyStream {
    constructor(format) {
      assert.equal(format, 'deflate-raw');
      const real = new DecompressionStream(format);
      const reader = real.readable.getReader();
      // Record each compressed chunk the renderer hands the decoder.
      const tap = new TransformStream({
        transform(chunk, controller) { largestInput = Math.max(largestInput, chunk.length); controller.enqueue(chunk); },
      });
      tap.readable.pipeTo(real.writable).catch(() => {});
      this.writable = tap.writable;
      this.readable = new ReadableStream({
        async pull(controller) {
          const r = await reader.read();
          if (r.done) { controller.close(); return; }
          produced += r.value.length;
          controller.enqueue(r.value);
        },
        cancel(reason) { cancelled = true; return reader.cancel(reason); },
      }, { highWaterMark: 0 });
    }
  }
  const spied = load({ DecompressionStream: SpyStream });
  const bomb = zip([{ name: 'report.xml', data: Buffer.alloc(64 * 1024 * 1024, 0x20), usize: 200 }]);
  await rejects(spied.DmarcZip.read(bomb), /expands beyond/);
  assert.ok(cancelled, 'the stream is cancelled');
  // A single large input chunk would let a decoder inflate all of it in one step (Chromium does).
  assert.ok(largestInput > 0 && largestInput <= 1024, `largest input chunk ${largestInput} bytes`);
  assert.ok(produced < 9 * 1024 * 1024, `stopped after ${produced} bytes, not 64 MiB`);
});

test('GZIP candidates: by .gz/.gzip name, by type, or by signature', () => {
  const plain = { filename: 'x.bin', content_type: 'application/octet-stream', data: enc('hello').buffer };
  assert.equal(DmarcReport.reportKind(plain), null);
  for (const extra of [
    { filename: 'report.gz' }, { filename: 'REPORT.XML.GZ' }, { filename: 'example.com!example.org!1!2.xml.gzip' },
    { filename: 'r.GZip' }, { content_type: 'application/gzip' }, { content_type: 'Application/X-GZIP; name="r.gz"' },
    { data: gz('x') }, { data: new Uint8Array([0x1f, 0x8b]).buffer },
  ]) {
    assert.equal(DmarcReport.reportKind({ ...plain, ...extra }), 'gzip', JSON.stringify(extra));
    assert.equal(DmarcReport.isGzipCandidate({ ...plain, ...extra }), true);
  }
  for (const extra of [
    { filename: 'report.gz.txt' }, { filename: 'reportgz' }, { filename: 'report.tgz' },
    { content_type: 'application/x-gzip-compressed' }, { content_type: 'application/x-gunzip' },
    { data: new Uint8Array([0x1f]).buffer }, { data: new Uint8Array([0x8b, 0x1f]).buffer },
  ]) {
    assert.equal(DmarcReport.reportKind({ ...plain, ...extra }), null, JSON.stringify(extra));
  }
});

test('classification precedence: signatures, then ZIP hints, then GZIP hints, then XML hints', () => {
  const zipBytes = zip([{ name: 'a.xml', data: report() }]);
  const gzBytes = gz(report());
  const xmlBytes = enc(report()).buffer;
  const kind = (filename, content_type, data) => DmarcReport.reportKind({ filename, content_type, data });
  // The bytes decide whenever they carry either signature, whatever the metadata says.
  assert.equal(kind('report.zip', 'application/zip', gzBytes), 'gzip');
  assert.equal(kind('report.xml', 'application/xml', gzBytes), 'gzip');
  assert.equal(kind('report.xml.gz', 'application/gzip', zipBytes), 'zip');
  assert.equal(kind('report.xml', 'text/xml', zipBytes), 'zip');
  // Without a signature, a ZIP hint beats a GZIP hint, and either beats an XML hint.
  assert.equal(kind('report.zip', 'application/gzip', xmlBytes), 'zip');
  assert.equal(kind('report.xml.gz', 'application/zip', xmlBytes), 'zip');
  assert.equal(kind('report.xml.gz', 'application/xml', xmlBytes), 'gzip');
  assert.equal(kind('report.xml', 'application/x-gzip', xmlBytes), 'gzip');
  assert.equal(kind('report.xml', 'application/xml', xmlBytes), 'xml');
});

test('a GZIP report is found, decompressed and parsed like a plain one', async () => {
  const xml = report([record(), record({ ip: '2001:db8::7' })]);
  const bytes = await DmarcReport.findReportXml([other, gzAttachment(gz(xml, { name: 'report.xml' }))]);
  assert.equal(new TextDecoder().decode(bytes), xml);
  // Recognised by type alone, by name alone, or by signature alone.
  for (const extra of [
    { filename: 'report', content_type: 'application/x-gzip' },
    { filename: 'report.gzip', content_type: 'application/octet-stream' },
    { filename: 'report.dat', content_type: 'application/octet-stream' },
    { filename: 'report.xml', content_type: 'application/xml' },
    { filename: 'report.zip', content_type: 'application/zip' },
  ]) {
    const records = await DmarcReport.parseReport(await DmarcReport.findReportXml([gzAttachment(gz(xml), extra)]));
    assert.equal(records.length, 2, JSON.stringify(extra));
  }
});

test('malformed compressed candidates are never read as XML', async () => {
  // GZIP magic named .xml: fails as GZIP, not as XML.
  await rejects(DmarcReport.findReportXml([xmlAttachment(new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2]).buffer)]), /Malformed GZIP/);
  // A GZIP name on a valid XML body: still a GZIP candidate.
  await rejects(DmarcReport.findReportXml([gzAttachment(enc(report()).buffer, { content_type: 'application/xml' })]), /Malformed GZIP: no GZIP signature/);
  // A GZIP type on a valid XML body named .xml.
  await rejects(DmarcReport.findReportXml([xmlAttachment(report(), { content_type: 'application/x-gzip' })]), /Malformed GZIP/);
  // ZIP conflicts keep failing as ZIP.
  await rejects(DmarcReport.findReportXml([gzAttachment(enc(report()).buffer, { content_type: 'application/zip' })]), /Malformed ZIP/);
  await rejects(DmarcReport.findReportXml([gzAttachment(enc('PK\x03\x04broken').buffer)]), /Malformed ZIP/);
});

test('ZIP, GZIP and XML candidates are counted together, once each, before parsing', async () => {
  const archive = zipAttachment(zip([{ name: 'a.xml', data: report() }]));
  const gzipped = gzAttachment(gz(report()));
  const xml = xmlAttachment(report());
  for (const set of [[archive, gzipped], [gzipped, xml], [gzipped, gzAttachment(gz(report()), { id: 6, filename: 'b.gz' })]]) {
    await rejects(DmarcReport.findReportXml(set), /more than one DMARC report attachment \(ZIP, GZIP or XML\): 2$/);
  }
  await rejects(DmarcReport.findReportXml([archive, gzipped, xml, other]), /: 3$/);
  // A malformed second candidate does not mask the ambiguity.
  await rejects(DmarcReport.findReportXml([gzipped, gzAttachment(new ArrayBuffer(3), { id: 7 })]), /more than one/);
  // One attachment with GZIP, ZIP and XML hints counts once.
  assert.equal((await DmarcReport.findReportXml([gzAttachment(gz(report()), { filename: 'r.xml', content_type: 'application/zip' }), other])).byteLength, enc(report()).byteLength);
});

const badGzipReports = [
  ['not UTF-8', gz(new Uint8Array([0x3c, 0x66, 0xff, 0x3e])), /UTF-8/],
  ['DTD', gz('<!DOCTYPE f [<!ENTITY x "y">]>' + report([record()], { decl: '' })), /DTD/],
  ['other encoding', gz(report([record()], { decl: '<?xml version="1.0" encoding="ISO-8859-1"?>' })), /encoding/],
  ['wrong root', gz('<report/>'), /Not a DMARC/],
  ['depth 33', gz(report([record({ extra: '<x>'.repeat(31) + '</x>'.repeat(31) })])), /depth 32/],
  ['10,001 records', gz(report(Array(10001).fill(record()))), /more than 10000 records/],
  ['partial', gz(report([record(), record({ count: 'x' })])), /count/],
  ['corrupt', gz('hello', { crc: 7 }), /Malformed GZIP/],
];
for (const [name, data, pattern] of badGzipReports) {
  test(`rejects GZIP report, showing nothing: ${name}`, async () => {
    const root = new FakeNode('div');
    await rejects(window.renderMessage({
      metadata: {}, body_text: null, body_html: null, attachments: [other, gzAttachment(data)],
    }, root, { log() {} }), pattern);
    assert.equal(root.children.length, 0);
  });
}

test('renderMessage renders a GZIP attachment like a zipped or plain one', async () => {
  const xml = '\uFEFF<?xml version="1.0" encoding="UTF-8"?>' +
    report([record({ ip: '203.0.113.9', count: '11', disposition: 'reject', spf: 'fail' })], { decl: '' });
  const root = new FakeNode('div');
  const logs = [];
  await window.renderMessage({
    metadata: {}, body_text: null, body_html: null,
    attachments: [other, gzAttachment(gz(xml, { name: 'report.xml', hcrc: true }), { filename: 'google.com!example.org!1!2.xml.gz' })],
  }, root, { log: (level, text) => logs.push([level, text]) });
  const rows = root.findAll('tbody')[0].findAll('tr');
  assert.deepEqual(rows.map((tr) => tr.children.map((td) => td.textContent)), [['203.0.113.9', '11', 'reject', 'fail', 'fail', '\u2014', 'pass example.com']]);
  assert.deepEqual(logs, [['info', 'Rendered 1 DMARC record(s)']]);
});

// ---- record/auth_results -------------------------------------------------

// The shape of a Google aggregate report (RFC 9990 namespace, one dkim and one
// spf entry per record), with the values of a real one.
const googleRecord = (ip) => `<record><row><source_ip>${ip}</source_ip><count>1</count><policy_evaluated>` +
  '<disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>' +
  '<identifiers><header_from>staldal.nu</header_from></identifiers><auth_results>' +
  '<dkim><domain>staldal.nu</domain><result>pass</result><selector>mail2026</selector></dkim>' +
  '<spf><domain>staldal.nu</domain><result>pass</result></spf></auth_results></record>';
const googleReport = '<?xml version="1.0" encoding="UTF-8" ?>\n<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">' +
  '<version>1.0</version><report_metadata><org_name>google.com</org_name><email>noreply-dmarc-support@google.com</email>' +
  '<report_id>1234567890</report_id><date_range><begin>1766275200</begin><end>1766361599</end></date_range>' +
  '</report_metadata><policy_published><domain>staldal.nu</domain><adkim>r</adkim><aspf>r</aspf><p>none</p>' +
  '<sp>none</sp><pct>100</pct><np>none</np></policy_published>' +
  googleRecord('46.246.30.165') + googleRecord('2a00:1a28:1410:5::11d3') + '</feedback>\n';

const GOOGLE_AUTH = { dkim: [{ domain: 'staldal.nu', result: 'pass', selector: 'mail2026' }], spf: [{ domain: 'staldal.nu', result: 'pass' }] };

// authRecord is a record whose auth_results body is `auth` (null: no auth_results).
const authRecord = (auth, { spf = 'pass', dkim = 'pass' } = {}) =>
  '<record><row><source_ip>192.0.2.1</source_ip><count>1</count><policy_evaluated><disposition>none</disposition>' +
  `<dkim>${dkim}</dkim><spf>${spf}</spf></policy_evaluated></row>` +
  (auth === null ? '' : `<auth_results>${auth}</auth_results>`) + '</record>';
const dkimEntry = (domain = 'example.com', result = 'pass', more = '') => `<dkim><domain>${domain}</domain><result>${result}</result>${more}</dkim>`;
const spfEntry = (domain = 'example.com', result = 'pass', more = '') => `<spf><domain>${domain}</domain><result>${result}</result>${more}</spf>`;
const authOf = async (...records) => (await DmarcReport.parseReport(enc(report(records)))).map((r) => r.auth);

async function renderCells(attachment) {
  const root = new FakeNode('div');
  await window.renderMessage({ metadata: {}, body_text: null, body_html: null, attachments: [other, attachment] },
    root, { log() {} });
  return { root, cells: root.findAll('tbody')[0].findAll('tr').map((tr) => tr.children.map((td) => td.textContent)) };
}

test('auth_results: the Google sample parses to raw DKIM and SPF results per record', async () => {
  const records = await DmarcReport.parseReport(enc(googleReport));
  assert.deepEqual(records, [
    { sourceIp: '46.246.30.165', count: 1n, disposition: 'none', spf: 'pass', dkim: 'pass', auth: GOOGLE_AUTH },
    { sourceIp: '2a00:1a28:1410:5::11d3', count: 1n, disposition: 'none', spf: 'pass', dkim: 'pass', auth: GOOGLE_AUTH },
  ]);
});

test('auth_results: the Google sample renders identically from ZIP, GZIP and plain XML', async () => {
  const expected = [
    ['46.246.30.165', '1', 'none', 'pass', 'pass', 'pass staldal.nu selector mail2026', 'pass staldal.nu'],
    ['2a00:1a28:1410:5::11d3', '1', 'none', 'pass', 'pass', 'pass staldal.nu selector mail2026', 'pass staldal.nu'],
  ];
  for (const attachment of [
    zipAttachment(zip([{ name: 'google.com!staldal.nu!1766275200!1766361599.xml', data: googleReport }])),
    gzAttachment(gz(googleReport)),
    xmlAttachment(googleReport),
  ]) {
    const { root, cells } = await renderCells(attachment);
    assert.deepEqual(cells, expected, attachment.filename);
    const heads = root.findAll('th').map((th) => th.textContent);
    assert.deepEqual(heads, ['Source IP', 'Messages', 'Disposition', 'Policy SPF', 'Policy DKIM', 'DKIM authentication', 'SPF authentication']);
    // The page says the raw results are as reported, not a verification of this message.
    assert.match(root.textContent, /not verified here, and say nothing about this message/);
  }
});

test('auth_results: absent, empty, or with only one kind', async () => {
  assert.deepEqual(await authOf(
    authRecord(null),
    authRecord(''),
    authRecord(dkimEntry('d.example', 'pass', '<selector>s1</selector>')),
    authRecord(spfEntry('s.example', 'pass', '<scope>mfrom</scope>')),
  ), [
    null,
    { dkim: [], spf: [] },
    { dkim: [{ domain: 'd.example', result: 'pass', selector: 's1' }], spf: [] },
    { dkim: [], spf: [{ domain: 's.example', result: 'pass', scope: 'mfrom' }] },
  ]);
  const xml = report([authRecord(null), authRecord('<!-- nothing -->')]);
  const { cells } = await renderCells(xmlAttachment(xml));
  assert.deepEqual(cells.map((c) => c.slice(5)), [['\u2014', '\u2014'], ['\u2014', '\u2014']]);
});

test('auth_results: several entries keep report order, and raw results may differ from policy results', async () => {
  const auth = dkimEntry('signer.example', 'fail', '<selector>old</selector><human_result>body hash did not verify</human_result>') +
    spfEntry('bounce.example', 'softfail', '<scope>mfrom</scope>') +
    dkimEntry('example.com', 'pass', '<selector>new</selector>') +
    // Legacy RFC 7489: several spf entries, a helo scope, no selector.
    spfEntry('mx.example', 'neutral', '<scope>helo</scope>') +
    dkimEntry('legacy.example', 'temperror');
  assert.deepEqual(await authOf(authRecord(auth, { spf: 'fail', dkim: 'pass' })), [{
    dkim: [
      { domain: 'signer.example', result: 'fail', selector: 'old', humanResult: 'body hash did not verify' },
      { domain: 'example.com', result: 'pass', selector: 'new' },
      { domain: 'legacy.example', result: 'temperror' },
    ],
    spf: [
      { domain: 'bounce.example', result: 'softfail', scope: 'mfrom' },
      { domain: 'mx.example', result: 'neutral', scope: 'helo' },
    ],
  }]);
  const { root, cells } = await renderCells(xmlAttachment(report([authRecord(auth, { spf: 'fail', dkim: 'pass' })])));
  assert.deepEqual(cells, [['192.0.2.1', '1', 'none', 'fail', 'pass',
    'fail signer.example selector old (body hash did not verify)pass example.com selector newtemperror legacy.example',
    'softfail bounce.example scope mfromneutral mx.example scope helo']]);
  const lines = root.findAll('td').slice(5).map((td) => td.findAll('div').map((d) => d.textContent));
  assert.deepEqual(lines, [
    ['fail signer.example selector old (body hash did not verify)', 'pass example.com selector new', 'temperror legacy.example'],
    ['softfail bounce.example scope mfrom', 'neutral mx.example scope helo'],
  ]);
  // Failing raw results are marked like failing policy results.
  assert.deepEqual(root.findAll('span').filter((e) => e.className === 'fail').map((e) => e.textContent), ['fail', 'temperror', 'softfail']);
});

test('auth_results: every RFC 9990 and RFC 7489 result value, any field order, surrounding whitespace', async () => {
  const dkim = ['none', 'pass', 'fail', 'policy', 'neutral', 'temperror', 'permerror'];
  const spf = ['none', 'pass', 'fail', 'softfail', 'policy', 'neutral', 'temperror', 'permerror'];
  const auth = dkim.map((r) => `<dkim><result> ${r} </result><domain>\n d.example\n</domain></dkim>`).join('') +
    spf.map((r) => `<spf><scope>mfrom</scope><result>${r}</result><domain>s.example</domain></spf>`).join('');
  const [parsed] = await authOf(authRecord(auth));
  assert.deepEqual(parsed.dkim.map((a) => a.result), dkim);
  assert.deepEqual(parsed.spf.map((a) => a.result), spf);
  assert.ok(parsed.dkim.every((a) => a.domain === 'd.example'));
});

test('auth_results: optional fields, empty values and ignored unknown children', async () => {
  const auth =
    // Empty selector and human_result are treated as absent; an empty domain is kept and labelled.
    '<dkim><domain></domain><selector/><result>none</result><human_result> </human_result></dkim>' +
    // RFC 9990 lang attribute, a CDATA section, references and an unknown child.
    '<spf><domain>a&amp;b.example</domain><result>pass</result><human_result lang="en"><![CDATA[<b>ok</b>]]> &amp; fine</human_result>' +
    '<extension><x>ignored</x></extension></spf><unknown><dkim><domain>not.an.entry</domain></dkim></unknown>';
  assert.deepEqual(await authOf(authRecord(auth)), [{
    dkim: [{ domain: '', result: 'none' }],
    spf: [{ domain: 'a&b.example', result: 'pass', humanResult: '<b>ok</b> & fine' }],
  }]);
  const { root, cells } = await renderCells(xmlAttachment(report([authRecord(auth)])));
  assert.deepEqual(cells[0].slice(5), ['none (empty domain)', 'pass a&b.example (<b>ok</b> & fine)']);
  assert.equal(root.findAll('b').length, 0);
  // auth_results is read only directly under record; elsewhere it is an unknown element.
  const elsewhere = report([authRecord(null).replace('</row>', `<auth_results>${dkimEntry('x', 'bogus')}</auth_results></row>`)]);
  assert.deepEqual((await DmarcReport.parseReport(enc(elsewhere))).map((r) => r.auth), [null]);
});

test('auth_results: values are inserted as text, never markup', async () => {
  const hostile = '&lt;img src=x onerror=alert(1)&gt;';
  const auth = dkimEntry(hostile, 'pass', `<selector>${hostile}</selector><human_result>${hostile}</human_result>`) +
    spfEntry(`<![CDATA[<script>alert(2)</script>]]>`, 'fail');
  const { root, cells } = await renderCells(zipAttachment(zip([{ name: 'r.xml', data: report([authRecord(auth)]) }])));
  assert.deepEqual(cells[0].slice(5), [
    'pass <img src=x onerror=alert(1)> selector <img src=x onerror=alert(1)> (<img src=x onerror=alert(1)>)',
    'fail <script>alert(2)</script>',
  ]);
  assert.equal(root.findAll('img').length + root.findAll('script').length, 0);
});

test('auth_results: an inherited property name is an unknown element, not a field or value', async () => {
  const auth = '<dkim><domain>d.example</domain><result>pass</result><constructor><x/></constructor><__proto__/></dkim>';
  assert.equal((await authOf(authRecord(auth)))[0].dkim.length, 1);
  await rejects(DmarcReport.parseReport(enc(report([authRecord(dkimEntry('d', 'constructor'))]))), /dkim 1 has an invalid result/);
  await rejects(DmarcReport.parseReport(enc(report([authRecord(null).replace('<disposition>none', '<disposition>constructor')]))), /disposition/);
  await rejects(DmarcReport.parseReport(enc(report([authRecord(null, { spf: 'toString' })]))), /SPF or DKIM/);
  // An unknown record child named like an Object property is ignored, even with children.
  assert.equal((await DmarcReport.parseReport(enc(report([authRecord(null).replace('</row>', '</row><toString><x/></toString>')])))).length, 1);
});

test('auth_results: at most 64 entries per record, DKIM and SPF combined', async () => {
  assert.equal(DmarcReport.MAX_AUTH_RESULTS, 64);
  const entries = (d, s) => dkimEntry().repeat(d) + spfEntry().repeat(s);
  const [at] = await authOf(authRecord(entries(40, 24)));
  assert.deepEqual([at.dkim.length, at.spf.length], [40, 24]);
  // The cap is per record: every record may have 64.
  assert.equal((await authOf(authRecord(entries(64, 0)), authRecord(entries(0, 64)))).length, 2);
  for (const [d, s] of [[65, 0], [0, 65], [40, 25]]) {
    await rejects(DmarcReport.parseReport(enc(report([authRecord(entries(d, s))]))), /record 1 has more than 64 auth_results entries/);
  }
});

const badAuth = [
  ['two auth_results', authRecord(dkimEntry()).replace('</record>', '<auth_results></auth_results></record>'), /record 1 has more than one auth_results/],
  ['dkim without domain', authRecord('<dkim><result>pass</result></dkim>'), /dkim 1 has no domain/],
  ['dkim without result', authRecord('<dkim><domain>d</domain></dkim>'), /dkim 1 has no result/],
  ['spf without result', authRecord(spfEntry() + '<spf><domain>d</domain></spf>'), /spf 2 has no result/],
  ['duplicate domain', authRecord(dkimEntry('a', 'pass', '<domain>b</domain>')), /dkim 1 has more than one domain/],
  ['duplicate result', authRecord(spfEntry('a', 'pass', '<result>fail</result>')), /spf 1 has more than one result/],
  ['duplicate selector', authRecord(dkimEntry('a', 'pass', '<selector>x</selector><selector>y</selector>')), /more than one selector/],
  ['duplicate scope', authRecord(spfEntry('a', 'pass', '<scope>mfrom</scope><scope>mfrom</scope>')), /more than one scope/],
  ['duplicate human_result', authRecord(dkimEntry('a', 'pass', '<human_result>x</human_result><human_result/>')), /more than one human_result/],
  ['DKIM softfail', authRecord(dkimEntry('a', 'softfail')), /dkim 1 has an invalid result/],
  ['SPF unknown result', authRecord(spfEntry('a', 'hardfail')), /spf 1 has an invalid result/],
  ['result case', authRecord(dkimEntry('a', 'Pass')), /invalid result/],
  ['empty result', authRecord(dkimEntry('a', '')), /invalid result/],
  ['SPF scope', authRecord(spfEntry('a', 'pass', '<scope>pra</scope>')), /spf 1 has an invalid scope/],
  ['empty SPF scope', authRecord(spfEntry('a', 'pass', '<scope/>')), /invalid scope/],
  ['element in domain', authRecord(dkimEntry('<b>a</b>')), /must contain only text/],
  ['element in human_result', authRecord(spfEntry('a', 'pass', '<human_result>x<i/></human_result>')), /must contain only text/],
  ['domain too long', authRecord(dkimEntry('a'.repeat(256))), /domain longer than 255/],
  ['selector too long', authRecord(dkimEntry('a', 'pass', `<selector>${'s'.repeat(256)}</selector>`)), /selector longer than 255/],
  ['human_result too long', authRecord(spfEntry('a', 'pass', `<human_result>${'h'.repeat(1025)}</human_result>`)), /human_result longer than 1024/],
];
for (const [name, rec, pattern] of badAuth) {
  test(`rejects auth_results: ${name}`, async () => {
    await rejects(DmarcReport.parseReport(enc(report([rec]))), pattern);
  });
}

test('auth_results: length caps count characters, at the boundary', async () => {
  const astral = '\u{1F600}'; // two UTF-16 code units, one character
  const [r] = await authOf(authRecord(dkimEntry('a'.repeat(255), 'pass',
    `<selector>${astral.repeat(255)}</selector><human_result>${'h'.repeat(1024)}</human_result>`)));
  assert.equal(r.dkim[0].selector.length, 510);
});

test('auth_results: one invalid entry fails the whole report, whatever the container, showing nothing', async () => {
  const xml = report([googleRecord('192.0.2.1'), authRecord(dkimEntry('a', 'pass') + spfEntry('b', 'bogus'))]);
  for (const attachment of [
    zipAttachment(zip([{ name: 'r.xml', data: xml }])), gzAttachment(gz(xml)), xmlAttachment(xml),
  ]) {
    const root = new FakeNode('div');
    await rejects(window.renderMessage({ metadata: {}, body_text: null, body_html: null, attachments: [attachment] },
      root, { log() {} }), /record 2 auth_results spf 1 has an invalid result/);
    assert.equal(root.children.length, 0);
  }
});

test('auth_results shares the depth limit', async () => {
  // feedback/record/auth_results/dkim is depth 4; 28 more levels reach 32.
  const nest = (n) => '<x>'.repeat(n) + '</x>'.repeat(n);
  await DmarcReport.parseReport(enc(report([authRecord(dkimEntry('a', 'pass', nest(28)))])));
  await rejects(DmarcReport.parseReport(enc(report([authRecord(dkimEntry('a', 'pass', nest(29)))]))), /depth 32/);
});
