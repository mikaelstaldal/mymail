// Bounded GZIP reader for the first-party DMARC renderer.
//
// A classic script, run after zip.js (whose CRC-32 and expanded-byte ceiling it
// shares): it defines one global, DmarcGzip, and starts no work at load.
// Message input is hostile, so the limit is enforced on bytes actually produced,
// never on the ISIZE the member claims.
//
// Decompression is the browser's DecompressionStream('gzip') (RFC 1952). The
// header is also checked here first, so a malformed header fails with a
// specific reason, and after decompression the trailer is cross-checked
// against what was actually produced. These add CRC and size checks; rejection
// of trailing data and concatenated members still depends on the browser.
var DmarcGzip = (function () {
  'use strict';

  var MAX_EXPANDED = DmarcZip.MAX_EXPANDED; // shared with ZIP and plain XML
  var INPUT_SLICE = 1024; // compressed bytes handed to the decoder at a time

  var FHCRC = 0x02;
  var FEXTRA = 0x04;
  var FNAME = 0x08;
  var FCOMMENT = 0x10;
  var RESERVED = 0xe0;

  function GzipError(message) {
    var e = new Error(message);
    e.name = 'GzipError';
    return e;
  }

  function hasSignature(bytes) {
    return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  }

  function u32(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
  }

  // skipZeroTerminated returns the offset after the NUL ending a field that
  // starts at o, or throws if there is none.
  function skipZeroTerminated(b, o) {
    var nul = b.indexOf(0, o);
    if (nul < 0 || nul >= b.length - 8) {
      throw GzipError('Malformed GZIP: truncated header');
    }
    return nul + 1;
  }

  // checkHeader validates the RFC 1952 member header and returns its length.
  // FTEXT (only a hint), FEXTRA, FNAME, FCOMMENT and FHCRC are accepted;
  // their contents are not used.
  function checkHeader(b) {
    if (b.length < 10) {
      throw GzipError('Malformed GZIP: truncated header');
    }
    if (!hasSignature(b)) {
      throw GzipError('Malformed GZIP: no GZIP signature');
    }
    if (b[2] !== 8) {
      throw GzipError('Malformed GZIP: unsupported compression method ' + b[2]);
    }
    var flags = b[3];
    if (flags & RESERVED) {
      throw GzipError('Malformed GZIP: reserved header flags set');
    }
    var o = 10;
    if (flags & FEXTRA) {
      if (o + 2 > b.length) {
        throw GzipError('Malformed GZIP: truncated header');
      }
      o += 2 + (b[o] | (b[o + 1] << 8));
      if (o > b.length) {
        throw GzipError('Malformed GZIP: truncated header');
      }
    }
    if (flags & FNAME) {
      o = skipZeroTerminated(b, o);
    }
    if (flags & FCOMMENT) {
      o = skipZeroTerminated(b, o);
    }
    if (flags & FHCRC) {
      if (o + 2 > b.length) {
        throw GzipError('Malformed GZIP: truncated header');
      }
      var expected = b[o] | (b[o + 1] << 8);
      if ((DmarcZip.crc32(b.subarray(0, o)) & 0xffff) !== expected) {
        throw GzipError('Malformed GZIP: header CRC mismatch');
      }
      o += 2;
    }
    if (o + 8 > b.length) {
      throw GzipError('Malformed GZIP: truncated data');
    }
    return o;
  }

  // read decompresses a single-member GZIP file and returns its bytes.
  async function read(buffer) {
    var b = new Uint8Array(buffer);
    checkHeader(b);
    // Feed the input in small slices, on demand. A decoder may inflate a whole
    // input chunk in one step before the reader sees any of it (Chromium does),
    // so one large chunk would let a bomb expand far past the limit — and an
    // error at its trailer would then discard that output before the limit
    // was ever checked. Deflate expands at most about 1032:1, so a slice of
    // INPUT_SLICE bytes produces at most about 1 MiB beyond what was read.
    var offset = 0;
    var source = new ReadableStream({
      pull: function (controller) {
        if (offset >= b.length) {
          controller.close();
          return;
        }
        controller.enqueue(b.slice(offset, offset + INPUT_SLICE));
        offset += INPUT_SLICE;
      }
    }, { highWaterMark: 0 });
    var stream = source.pipeThrough(new DecompressionStream('gzip'));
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
        if (total > MAX_EXPANDED) {
          throw GzipError('GZIP report expands beyond ' + MAX_EXPANDED + ' bytes');
        }
        chunks.push(r.value);
      }
    } catch (e) {
      try {
        await reader.cancel();
      } catch (ignored) {
        // already errored
      }
      if (e && e.name === 'GzipError') {
        throw e;
      }
      // The browser does not say which check failed: corrupt or truncated
      // deflate data, a CRC-32 or ISIZE mismatch, or bytes after the member
      // (including a second, concatenated member).
      throw GzipError('Malformed GZIP: invalid compressed data, trailer or trailing bytes');
    }
    var out = new Uint8Array(total);
    var p = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], p);
      p += chunks[i].length;
    }
    // Backstop: the last 8 bytes must be this member's trailer. The total is
    // at most 8 MiB, so ISIZE (the size mod 2^32) equals it.
    if (u32(b, b.length - 4) !== total) {
      throw GzipError('Malformed GZIP: size mismatch');
    }
    if (u32(b, b.length - 8) !== DmarcZip.crc32(out)) {
      throw GzipError('Malformed GZIP: CRC mismatch');
    }
    return out;
  }

  return Object.freeze({
    MAX_EXPANDED: MAX_EXPANDED,
    hasSignature: hasSignature,
    read: read
  });
})();
