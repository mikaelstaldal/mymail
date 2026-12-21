// Bounded ZIP reader for the first-party DMARC renderer.
//
// A classic script: it defines one global, DmarcZip, and starts no work at
// load. Message input is hostile, so every limit is enforced on what is
// actually read and produced, never on what the archive claims about itself.
//
// Accepted: a single-disk, non-ZIP64 archive whose entries are stored or
// deflated (raw DEFLATE, inflated with DecompressionStream), unencrypted, with
// safe relative names, consistent local and central headers, non-overlapping
// entry ranges, and matching sizes and CRC-32. Data descriptors (flag bit 3)
// are accepted and checked against the central directory. Nothing is written
// anywhere; expanded data stays in memory.
var DmarcZip = (function () {
  'use strict';

  var MAX_ENTRIES = 16; // including directories
  var MAX_EXPANDED = 8 * 1024 * 1024; // actual expanded bytes, all entries together

  var SIG_LOCAL = 0x04034b50;
  var SIG_CENTRAL = 0x02014b50;
  var SIG_EOCD = 0x06054b50;
  var SIG_ZIP64_LOCATOR = 0x07064b50;
  var SIG_DESCRIPTOR = 0x08074b50;

  function ZipError(message) {
    var e = new Error(message);
    e.name = 'ZipError';
    return e;
  }

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32Update(crc, bytes) {
    var c = crc ^ 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function u16(b, o) {
    if (o < 0 || o + 2 > b.length) {
      throw ZipError('Malformed ZIP: truncated header');
    }
    return b[o] | (b[o + 1] << 8);
  }

  function u32(b, o) {
    if (o < 0 || o + 4 > b.length) {
      throw ZipError('Malformed ZIP: truncated header');
    }
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
  }

  function hasLocalSignature(bytes) {
    return bytes.length >= 4 && u32(bytes, 0) === SIG_LOCAL;
  }

  // checkExtra walks an extra field, rejecting ZIP64 and encryption records
  // and malformed structure.
  function checkExtra(b, start, length) {
    var o = start;
    var end = start + length;
    while (o < end) {
      if (o + 4 > end) {
        throw ZipError('Malformed ZIP: bad extra field');
      }
      var id = u16(b, o);
      var size = u16(b, o + 2);
      if (o + 4 + size > end) {
        throw ZipError('Malformed ZIP: bad extra field');
      }
      if (id === 0x0001) {
        throw ZipError('ZIP64 archives are not supported');
      }
      if (id === 0x9901 || id === 0x0017) {
        throw ZipError('Encrypted ZIP entries are not supported');
      }
      o += 4 + size;
    }
  }

  // decodeName decodes an entry name: UTF-8 when flag bit 11 is set,
  // otherwise only ASCII is accepted (the legacy code page is not guessed).
  function decodeName(bytes, utf8) {
    if (!utf8) {
      for (var i = 0; i < bytes.length; i++) {
        if (bytes[i] >= 0x80) {
          throw ZipError('Unsupported ZIP entry name encoding');
        }
      }
    }
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (e) {
      throw ZipError('Malformed ZIP: invalid entry name');
    }
  }

  // checkPath rejects names that are not plain relative paths.
  function checkPath(name) {
    var isDir = name.length > 0 && name.charAt(name.length - 1) === '/';
    var path = isDir ? name.slice(0, -1) : name;
    if (path === '' || path.charAt(0) === '/' || name.indexOf('\\') >= 0 ||
      /^[A-Za-z]:/.test(path) || /[\u0000-\u001f\u007f]/.test(name)) {
      throw ZipError('Unsafe ZIP entry path');
    }
    var parts = path.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '' || parts[i] === '.' || parts[i] === '..') {
        throw ZipError('Unsafe ZIP entry path');
      }
    }
    return isDir;
  }

  function findEOCD(b) {
    // The EOCD record is 22 bytes plus a comment of up to 65535 bytes, and
    // the comment must run exactly to the end of the archive.
    var min = Math.max(0, b.length - 22 - 0xffff);
    for (var o = b.length - 22; o >= min; o--) {
      if (u32(b, o) === SIG_EOCD && o + 22 + u16(b, o + 20) === b.length) {
        return o;
      }
    }
    throw ZipError('Malformed ZIP: no end of central directory record');
  }

  function parseCentralDirectory(b) {
    var eocd = findEOCD(b);
    if (eocd >= 20 && u32(b, eocd - 20) === SIG_ZIP64_LOCATOR) {
      throw ZipError('ZIP64 archives are not supported');
    }
    var disk = u16(b, eocd + 4);
    var cdDisk = u16(b, eocd + 6);
    var entriesHere = u16(b, eocd + 8);
    var entries = u16(b, eocd + 10);
    var cdSize = u32(b, eocd + 12);
    var cdOffset = u32(b, eocd + 16);
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw ZipError('ZIP64 archives are not supported');
    }
    if (disk !== 0 || cdDisk !== 0 || entriesHere !== entries) {
      throw ZipError('Multipart ZIP archives are not supported');
    }
    if (entries > MAX_ENTRIES) {
      throw ZipError('ZIP archive has more than ' + MAX_ENTRIES + ' entries');
    }
    if (cdOffset + cdSize !== eocd) {
      throw ZipError('Malformed ZIP: central directory does not end at its end record');
    }
    var list = [];
    var names = Object.create(null);
    var o = cdOffset;
    for (var i = 0; i < entries; i++) {
      if (o + 46 > eocd || u32(b, o) !== SIG_CENTRAL) {
        throw ZipError('Malformed ZIP: bad central directory header');
      }
      var e = {
        flags: u16(b, o + 8),
        method: u16(b, o + 10),
        crc: u32(b, o + 16),
        csize: u32(b, o + 20),
        usize: u32(b, o + 24),
        diskStart: u16(b, o + 34),
        offset: u32(b, o + 42)
      };
      var nameLen = u16(b, o + 28);
      var extraLen = u16(b, o + 30);
      var commentLen = u16(b, o + 32);
      var next = o + 46 + nameLen + extraLen + commentLen;
      if (next > eocd) {
        throw ZipError('Malformed ZIP: bad central directory header');
      }
      if (e.flags & 0x0001 || e.flags & 0x0040 || e.flags & 0x2000) {
        throw ZipError('Encrypted ZIP entries are not supported');
      }
      if (e.method !== 0 && e.method !== 8) {
        throw ZipError('Unsupported ZIP compression method ' + e.method);
      }
      if (e.csize === 0xffffffff || e.usize === 0xffffffff || e.offset === 0xffffffff) {
        throw ZipError('ZIP64 archives are not supported');
      }
      if (e.diskStart !== 0) {
        throw ZipError('Multipart ZIP archives are not supported');
      }
      e.nameBytes = b.subarray(o + 46, o + 46 + nameLen);
      checkExtra(b, o + 46 + nameLen, extraLen);
      e.name = decodeName(e.nameBytes, (e.flags & 0x0800) !== 0);
      e.isDir = checkPath(e.name);
      if (names[e.name]) {
        throw ZipError('Malformed ZIP: duplicate entry name');
      }
      names[e.name] = true;
      if (e.isDir && e.usize !== 0) {
        throw ZipError('Malformed ZIP: directory entry with data');
      }
      list.push(e);
      o = next;
    }
    if (o !== eocd) {
      throw ZipError('Malformed ZIP: central directory size mismatch');
    }
    return { entries: list, cdOffset: cdOffset };
  }

  function sameBytes(a, b) {
    if (a.length !== b.length) {
      return false;
    }
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }

  // locate cross-checks an entry's local header against its central record
  // and computes its byte range, including any data descriptor.
  function locate(b, e, limit) {
    var o = e.offset;
    if (o + 30 > limit || u32(b, o) !== SIG_LOCAL) {
      throw ZipError('Malformed ZIP: bad local header');
    }
    var flags = u16(b, o + 6);
    var method = u16(b, o + 8);
    var crc = u32(b, o + 14);
    var csize = u32(b, o + 18);
    var usize = u32(b, o + 22);
    var nameLen = u16(b, o + 26);
    var extraLen = u16(b, o + 28);
    if (flags !== e.flags || method !== e.method) {
      throw ZipError('Malformed ZIP: local and central headers disagree');
    }
    if (o + 30 + nameLen + extraLen > limit ||
      !sameBytes(b.subarray(o + 30, o + 30 + nameLen), e.nameBytes)) {
      throw ZipError('Malformed ZIP: local and central headers disagree');
    }
    checkExtra(b, o + 30 + nameLen, extraLen);
    var descriptor = (flags & 0x0008) !== 0;
    if (descriptor) {
      // The local values may be zero; if they are not, they must agree.
      if ((crc !== 0 && crc !== e.crc) || (csize !== 0 && csize !== e.csize) ||
        (usize !== 0 && usize !== e.usize)) {
        throw ZipError('Malformed ZIP: local and central headers disagree');
      }
    } else if (crc !== e.crc || csize !== e.csize || usize !== e.usize) {
      throw ZipError('Malformed ZIP: local and central headers disagree');
    }
    var dataStart = o + 30 + nameLen + extraLen;
    var dataEnd = dataStart + e.csize;
    if (dataEnd > limit) {
      throw ZipError('Malformed ZIP: entry data out of range');
    }
    var end = dataEnd;
    if (descriptor) {
      var d = dataEnd;
      if (d + 4 <= limit && u32(b, d) === SIG_DESCRIPTOR) {
        d += 4;
      }
      if (d + 12 > limit) {
        throw ZipError('Malformed ZIP: truncated data descriptor');
      }
      if (u32(b, d) !== e.crc || u32(b, d + 4) !== e.csize || u32(b, d + 8) !== e.usize) {
        throw ZipError('Malformed ZIP: data descriptor disagrees with central directory');
      }
      end = d + 12;
    }
    return { start: o, dataStart: dataStart, dataEnd: dataEnd, end: end };
  }

  async function inflate(data, cap) {
    // Bound decoder input chunks too: Chromium can inflate a whole input
    // chunk before returning output, temporarily allocating past the cap.
    var offset = 0;
    var source = new ReadableStream({
      pull: function (controller) {
        if (offset >= data.length) {
          controller.close();
          return;
        }
        controller.enqueue(data.slice(offset, offset + 1024));
        offset += 1024;
      }
    }, { highWaterMark: 0 });
    var stream = source.pipeThrough(new DecompressionStream('deflate-raw'));
    var reader = stream.getReader();
    var chunks = [];
    var total = 0;
    try {
      for (;;) {
        var r = await reader.read();
        if (r.done) {
          break;
        }
        total += r.value.length;
        if (total > cap) {
          throw ZipError('ZIP entry expands beyond its limit');
        }
        chunks.push(r.value);
      }
    } catch (e) {
      try {
        await reader.cancel();
      } catch (ignored) {
        // already errored
      }
      if (e && e.name === 'ZipError') {
        throw e;
      }
      throw ZipError('Malformed ZIP: invalid compressed data');
    }
    var out = new Uint8Array(total);
    var p = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], p);
      p += chunks[i].length;
    }
    return out;
  }

  // read parses an archive and returns its entries with expanded data:
  // [{name, isDir, data: Uint8Array}], in central directory order.
  async function read(buffer) {
    var b = new Uint8Array(buffer);
    var cd = parseCentralDirectory(b);
    var ranges = [];
    for (var i = 0; i < cd.entries.length; i++) {
      var e = cd.entries[i];
      e.range = locate(b, e, cd.cdOffset);
      ranges.push(e.range);
    }
    ranges.sort(function (x, y) { return x.start - y.start; });
    for (var j = 1; j < ranges.length; j++) {
      if (ranges[j].start < ranges[j - 1].end) {
        throw ZipError('Malformed ZIP: overlapping entries');
      }
    }
    var budget = MAX_EXPANDED;
    var out = [];
    for (var k = 0; k < cd.entries.length; k++) {
      var entry = cd.entries[k];
      var raw = b.subarray(entry.range.dataStart, entry.range.dataEnd);
      var data;
      // Never produce more than the entry claims or the budget allows,
      // whichever is less; a mismatch is detected after one byte too many.
      var cap = Math.min(entry.usize, budget);
      if (entry.method === 0) {
        if (raw.length !== entry.usize) {
          throw ZipError('Malformed ZIP: stored entry size mismatch');
        }
        if (raw.length > budget) {
          throw ZipError('ZIP archive expands beyond ' + MAX_EXPANDED + ' bytes');
        }
        data = raw.slice();
      } else {
        if (entry.usize > budget) {
          throw ZipError('ZIP archive expands beyond ' + MAX_EXPANDED + ' bytes');
        }
        data = await inflate(raw, cap);
      }
      if (data.length !== entry.usize) {
        throw ZipError('Malformed ZIP: entry size mismatch');
      }
      if (crc32Update(0, data) !== entry.crc) {
        throw ZipError('Malformed ZIP: CRC mismatch');
      }
      budget -= data.length;
      out.push({ name: entry.name, isDir: entry.isDir, data: data });
    }
    return out;
  }

  return Object.freeze({
    MAX_ENTRIES: MAX_ENTRIES,
    MAX_EXPANDED: MAX_EXPANDED,
    hasLocalSignature: hasLocalSignature,
    crc32: function (bytes) { return crc32Update(0, bytes); },
    read: read
  });
})();
