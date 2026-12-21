// DMARC aggregate report renderer — its entry point.
//
// A classic script, run after zip.js, gzip.js and xml.js in the same global
// scope. It
// defines window.renderMessage (renderer protocol version 1) and a helper
// global, DmarcReport, and starts no work at load.
//
// It finds exactly one report attachment — a ZIP holding exactly one XML file,
// a single-member GZIP file, or a plain XML file — parses it as a DMARC
// aggregate report and shows one table row per record.
// Every value from the message is inserted as text, never as HTML. Any
// failure — a limit, malformed data, a missing or invalid field — throws, so
// the host falls back to the original view; nothing partial is shown.
var DmarcReport = (function () {
  'use strict';

  var MAX_RECORDS = 10000;
  var MAX_DEPTH = 32;
  var MAX_COUNT = 9007199254740991n;
  // The report's XML bytes, whether expanded from a ZIP or GZIP (where
  // DmarcZip and DmarcGzip enforce it as bytes are inflated) or attached as
  // plain XML (checked here, on the actual bytes, before any decoding).
  var MAX_REPORT_BYTES = DmarcZip.MAX_EXPANDED;

  var REQUIRED = {
    'row/source_ip': 'sourceIp',
    'row/count': 'count',
    'row/policy_evaluated/disposition': 'disposition',
    'row/policy_evaluated/spf': 'spf',
    'row/policy_evaluated/dkim': 'dkim'
  };
  var DISPOSITIONS = { none: true, quarantine: true, reject: true };
  var RESULTS = { pass: true, fail: true };

  function ReportError(message) {
    var e = new Error(message);
    e.name = 'ReportError';
    return e;
  }

  function baseType(contentType) {
    return String(contentType || '').split(';')[0].trim().toLowerCase();
  }

  function hasZipHint(attachment) {
    var type = baseType(attachment.content_type);
    return /\.zip$/i.test(attachment.filename) ||
      type === 'application/zip' || type === 'application/x-zip-compressed';
  }

  function hasGzipHint(attachment) {
    var type = baseType(attachment.content_type);
    return /\.(?:gz|gzip)$/i.test(attachment.filename) ||
      type === 'application/gzip' || type === 'application/x-gzip';
  }

  function isXmlCandidate(attachment) {
    var type = baseType(attachment.content_type);
    return /\.xml$/i.test(attachment.filename) || type === 'application/xml' || type === 'text/xml';
  }

  // reportKind classifies an attachment as 'zip', 'gzip', 'xml' or null (not
  // a report), in this fixed order:
  //
  //   1. a ZIP local-header signature at byte 0      -> 'zip'
  //   2. the GZIP magic 1f 8b at byte 0              -> 'gzip'
  //   3. a ZIP filename suffix or MIME type          -> 'zip'
  //   4. a GZIP filename suffix or MIME type         -> 'gzip'
  //   5. an XML filename suffix or MIME type         -> 'xml'
  //
  // The two signatures cannot both match, so the bytes decide whenever they
  // name a container. Metadata decides only otherwise, and a compressed hint
  // always beats an XML hint: an attachment with any ZIP or GZIP hint is never
  // read as XML, so malformed compressed data fails as what it claims to be.
  function reportKind(attachment) {
    var bytes = new Uint8Array(attachment.data);
    if (DmarcZip.hasLocalSignature(bytes)) {
      return 'zip';
    }
    if (DmarcGzip.hasSignature(bytes)) {
      return 'gzip';
    }
    if (hasZipHint(attachment)) {
      return 'zip';
    }
    if (hasGzipHint(attachment)) {
      return 'gzip';
    }
    return isXmlCandidate(attachment) ? 'xml' : null;
  }

  function isZipCandidate(attachment) {
    return reportKind(attachment) === 'zip';
  }

  function isGzipCandidate(attachment) {
    return reportKind(attachment) === 'gzip';
  }

  // findReportXml returns the bytes of the single XML report: the one XML
  // file in the single ZIP attachment, the decompressed single GZIP
  // attachment, or the single plain XML attachment. Candidates of all kinds
  // are classified once and counted together before anything is parsed.
  async function findReportXml(attachments) {
    var candidates = [];
    attachments.forEach(function (a) {
      var kind = reportKind(a);
      if (kind !== null) {
        candidates.push({ attachment: a, kind: kind });
      }
    });
    if (candidates.length === 0) {
      throw ReportError('The message has no DMARC report attachment (ZIP, GZIP or XML)');
    }
    if (candidates.length > 1) {
      throw ReportError('The message has more than one DMARC report attachment (ZIP, GZIP or XML): ' + candidates.length);
    }
    var candidate = candidates[0].attachment;
    var kind = candidates[0].kind;
    if (kind === 'gzip') {
      return DmarcGzip.read(candidate.data);
    }
    if (kind === 'xml') {
      var bytes = new Uint8Array(candidate.data);
      if (bytes.byteLength > MAX_REPORT_BYTES) {
        throw ReportError('The XML report attachment is larger than ' + MAX_REPORT_BYTES + ' bytes');
      }
      return bytes;
    }
    var entries = await DmarcZip.read(candidate.data);
    var files = entries.filter(function (e) { return !e.isDir; });
    if (files.length !== 1) {
      throw ReportError('The ZIP archive must contain exactly one report file, not ' + files.length);
    }
    if (!/\.xml$/i.test(files[0].name)) {
      throw ReportError('The report file in the ZIP archive is not an .xml file');
    }
    return files[0].data;
  }

  function trimXmlSpace(s) {
    return s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  }

  var IPV4 = /^(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$/;

  function isIPv4(s) {
    return IPV4.test(s);
  }

  function isIPv6(s) {
    if (s.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(s)) {
      return false;
    }
    if (s.indexOf('.') >= 0) {
      var last = s.lastIndexOf(':');
      if (last < 0 || !isIPv4(s.slice(last + 1))) {
        return false;
      }
      s = s.slice(0, last + 1) + '0:0'; // the IPv4 tail is two groups
    }
    var groups;
    var gap = s.indexOf('::');
    if (gap >= 0) {
      if (s.indexOf('::', gap + 1) >= 0) {
        return false;
      }
      var head = s.slice(0, gap);
      var tail = s.slice(gap + 2);
      groups = (head === '' ? [] : head.split(':')).concat(tail === '' ? [] : tail.split(':'));
      if (groups.length > 7) {
        return false;
      }
    } else {
      groups = s.split(':');
      if (groups.length !== 8) {
        return false;
      }
    }
    return groups.every(function (g) { return /^[0-9A-Fa-f]{1,4}$/.test(g); });
  }

  function validateRecord(values, index) {
    var where = 'record ' + (index + 1);
    var keys = Object.keys(REQUIRED);
    for (var i = 0; i < keys.length; i++) {
      if (values[REQUIRED[keys[i]]] === undefined) {
        throw ReportError('Invalid report: ' + where + ' has no ' + keys[i]);
      }
    }
    if (!isIPv4(values.sourceIp) && !isIPv6(values.sourceIp)) {
      throw ReportError('Invalid report: ' + where + ' has an invalid source_ip');
    }
    if (!/^[0-9]+$/.test(values.count) || BigInt(values.count) > MAX_COUNT) {
      throw ReportError('Invalid report: ' + where + ' has an invalid count');
    }
    if (!DISPOSITIONS[values.disposition]) {
      throw ReportError('Invalid report: ' + where + ' has an invalid disposition');
    }
    if (!RESULTS[values.spf] || !RESULTS[values.dkim]) {
      throw ReportError('Invalid report: ' + where + ' has an invalid SPF or DKIM result');
    }
    return {
      sourceIp: values.sourceIp,
      count: BigInt(values.count),
      disposition: values.disposition,
      spf: values.spf,
      dkim: values.dkim
    };
  }

  // parseReport parses report XML bytes (UTF-8, optional BOM) into records.
  async function parseReport(bytes) {
    if (bytes.byteLength > MAX_REPORT_BYTES) {
      throw ReportError('The report is larger than ' + MAX_REPORT_BYTES + ' bytes');
    }
    var text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // strips a BOM
    } catch (e) {
      throw ReportError('The report is not valid UTF-8');
    }
    var path = [];
    var records = [];
    var current = null; // values of the record being read
    var collecting = null; // {key, depth, text}

    await DmarcXml.parse(text, {
      start: function (name, attributes, depth) {
        if (collecting) {
          throw ReportError('Invalid report: ' + collecting.path + ' must contain only text');
        }
        path.push(name);
        if (depth === 1 && name !== 'feedback') {
          throw ReportError('Not a DMARC aggregate report (root element <' + name + '>)');
        }
        if (depth === 2 && name === 'record') {
          if (records.length >= MAX_RECORDS) {
            throw ReportError('The report has more than ' + MAX_RECORDS + ' records');
          }
          current = {};
          return;
        }
        if (current && path[1] === 'record') {
          var rel = path.slice(2).join('/');
          var key = REQUIRED[rel];
          if (key) {
            if (current[key] !== undefined) {
              throw ReportError('Invalid report: record ' + (records.length + 1) + ' has more than one ' + rel);
            }
            collecting = { key: key, path: rel, depth: depth, text: '' };
          }
        }
      },
      text: function (t) {
        if (collecting) {
          collecting.text += t;
        }
      },
      end: function (name, depth) {
        if (collecting && collecting.depth === depth) {
          current[collecting.key] = trimXmlSpace(collecting.text);
          collecting = null;
        }
        if (depth === 2 && name === 'record' && current) {
          records.push(validateRecord(current, records.length));
          current = null;
        }
        path.pop();
      }
    }, MAX_DEPTH);

    if (records.length === 0) {
      throw ReportError('Invalid report: no records');
    }
    return records;
  }

  var STYLE = [
    ':root { color-scheme: light dark; font: 14px/1.4 system-ui, sans-serif; }',
    'body { margin: 0; }',
    '#renderer-root { padding: 12px; }',
    'h1 { font-size: 16px; margin: 0 0 8px; }',
    'p { margin: 0 0 12px; opacity: 0.8; }',
    'table { border-collapse: collapse; font-variant-numeric: tabular-nums; }',
    'th, td { text-align: left; padding: 4px 12px 4px 0; border-bottom: 1px solid rgba(128,128,128,0.35); }',
    'td.n { text-align: right; }',
    '.fail, .reject, .quarantine { color: #c62828; font-weight: 600; }',
    '@media (prefers-color-scheme: dark) { .fail, .reject, .quarantine { color: #ef9a9a; } }'
  ].join('\n');

  function el(name, text, className) {
    var e = document.createElement(name);
    if (text !== undefined) {
      e.textContent = text;
    }
    if (className) {
      e.className = className;
    }
    return e;
  }

  function show(records, root) {
    var style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);

    var total = 0n;
    records.forEach(function (r) { total += r.count; });
    root.appendChild(el('h1', 'DMARC aggregate report'));
    root.appendChild(el('p', records.length + (records.length === 1 ? ' record, ' : ' records, ') +
      total.toString() + (total === 1n ? ' message' : ' messages')));

    var table = el('table');
    var head = el('thead');
    var hr = el('tr');
    ['Source IP', 'Messages', 'Disposition', 'SPF', 'DKIM'].forEach(function (h) {
      var th = el('th', h);
      th.scope = 'col';
      hr.appendChild(th);
    });
    head.appendChild(hr);
    table.appendChild(head);
    var body = el('tbody');
    records.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', r.sourceIp));
      tr.appendChild(el('td', r.count.toString(), 'n'));
      tr.appendChild(el('td', r.disposition, r.disposition));
      tr.appendChild(el('td', r.spf, r.spf));
      tr.appendChild(el('td', r.dkim, r.dkim));
      body.appendChild(tr);
    });
    table.appendChild(body);
    root.appendChild(table);
  }

  async function renderMessage(input, root, context) {
    var xml = await findReportXml(input.attachments);
    var records = await parseReport(xml);
    show(records, root);
    context.log('info', 'Rendered ' + records.length + ' DMARC record(s)');
  }

  window.renderMessage = renderMessage;

  return Object.freeze({
    MAX_RECORDS: MAX_RECORDS,
    MAX_DEPTH: MAX_DEPTH,
    MAX_REPORT_BYTES: MAX_REPORT_BYTES,
    isZipCandidate: isZipCandidate,
    isGzipCandidate: isGzipCandidate,
    isXmlCandidate: isXmlCandidate,
    reportKind: reportKind,
    findReportXml: findReportXml,
    parseReport: parseReport,
    isIPv4: isIPv4,
    isIPv6: isIPv6
  });
})();
