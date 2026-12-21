// Bounded XML subset parser for the first-party DMARC renderer.
//
// A classic script: it defines one global, DmarcXml, and starts no work at
// load. It does not use DOMParser and resolves nothing external: there is no
// DTD support at all, so no entity can be declared, and only the five
// predefined entities and numeric character references are understood.
//
// Accepted: an optional XML declaration (version 1.x, encoding UTF-8 if
// given), comments, elements, quoted attributes, character data, CDATA
// sections and character references, nested at most maxDepth deep, with a
// single root element. Rejected: DOCTYPE and every other markup declaration,
// processing instructions other than the declaration, mismatched or unclosed
// tags, duplicate attributes, invalid references and characters XML forbids.
//
// The parser is event-based and asynchronous: it hands the caller start-tag,
// text and end-tag events (with local names; namespace prefixes are dropped)
// and yields to the event loop regularly so that a large report does not
// block the page.
var DmarcXml = (function () {
  'use strict';

  var YIELD_EVERY = 256 * 1024; // characters

  function XmlError(message) {
    var e = new Error(message);
    e.name = 'XmlError';
    return e;
  }

  var NAME = /[A-Za-z_:\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\uD800-\uDBFF][A-Za-z0-9_:.\-\u00B7\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u037D\u037F-\u1FFF\u200C\u200D\u203F\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\uD800-\uDFFF]*/y;
  var SPACE = /[ \t\r\n]*/y;
  var DECLARATION = /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.[0-9]+\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])([A-Za-z][A-Za-z0-9._-]*)\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\4)?[ \t\r\n]*\?>/y;
  var FORBIDDEN_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
  var REFERENCE = /&(?:(lt|gt|amp|apos|quot)|#([0-9]{1,7})|#x([0-9A-Fa-f]{1,6}));/y;
  var PREDEFINED = { lt: '<', gt: '>', amp: '&', apos: '\'', quot: '"' };

  function isXmlChar(cp) {
    return cp === 0x9 || cp === 0xa || cp === 0xd || (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);
  }

  // decode resolves character references in character data or an attribute
  // value; a bare "&" or an unknown entity is an error.
  function decode(raw) {
    if (raw.indexOf('&') < 0) {
      return raw;
    }
    var out = '';
    var pos = 0;
    for (;;) {
      var amp = raw.indexOf('&', pos);
      if (amp < 0) {
        return out + raw.slice(pos);
      }
      out += raw.slice(pos, amp);
      REFERENCE.lastIndex = amp;
      var m = REFERENCE.exec(raw);
      if (!m) {
        throw XmlError('Invalid XML: bad entity or character reference');
      }
      if (m[1]) {
        out += PREDEFINED[m[1]];
      } else {
        var cp = m[2] !== undefined ? parseInt(m[2], 10) : parseInt(m[3], 16);
        if (!isXmlChar(cp)) {
          throw XmlError('Invalid XML: reference to a forbidden character');
        }
        out += String.fromCodePoint(cp);
      }
      pos = REFERENCE.lastIndex;
    }
  }

  function localName(qname) {
    var i = qname.lastIndexOf(':');
    return i < 0 ? qname : qname.slice(i + 1);
  }

  function nextTick() {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }

  // parse reads text (a string, BOM already removed) and calls
  // handler.start(localName, attributes, depth), handler.text(string) and
  // handler.end(localName, depth). Handlers may throw to abort.
  async function parse(text, handler, maxDepth) {
    var s = text;
    if (FORBIDDEN_CHAR.test(s)) {
      throw XmlError('Invalid XML: forbidden character');
    }
    var pos = 0;
    var nextYield = YIELD_EVERY;
    var stack = [];
    var rootSeen = false;

    function name() {
      NAME.lastIndex = pos;
      var m = NAME.exec(s);
      if (!m) {
        throw XmlError('Invalid XML: expected a name');
      }
      pos = NAME.lastIndex;
      return m[0];
    }

    function space() {
      SPACE.lastIndex = pos;
      SPACE.exec(s);
      var moved = SPACE.lastIndex > pos;
      pos = SPACE.lastIndex;
      return moved;
    }

    if (s.startsWith('<?xml')) {
      DECLARATION.lastIndex = 0;
      var decl = DECLARATION.exec(s);
      if (!decl) {
        throw XmlError('Invalid XML: malformed XML declaration');
      }
      if (decl[3] !== undefined && decl[3].toLowerCase() !== 'utf-8') {
        throw XmlError('Unsupported XML encoding ' + decl[3] + ' (only UTF-8 is accepted)');
      }
      pos = DECLARATION.lastIndex;
    }

    while (pos < s.length) {
      if (pos >= nextYield) {
        nextYield = pos + YIELD_EVERY;
        await nextTick();
      }
      if (s.charCodeAt(pos) !== 0x3c) { // character data
        var lt = s.indexOf('<', pos);
        var raw = s.slice(pos, lt < 0 ? s.length : lt);
        if (raw.indexOf(']]>') >= 0) {
          throw XmlError('Invalid XML: "]]>" in character data');
        }
        if (stack.length === 0) {
          if (/[^ \t\r\n]/.test(raw)) {
            throw XmlError('Invalid XML: text outside the root element');
          }
        } else {
          handler.text(decode(raw));
        }
        pos += raw.length;
        continue;
      }
      if (s.startsWith('<!--', pos)) {
        var endComment = s.indexOf('-->', pos + 4);
        if (endComment < 0) {
          throw XmlError('Invalid XML: unterminated comment');
        }
        var body = s.slice(pos + 4, endComment);
        if (body.indexOf('--') >= 0 || body.charAt(body.length - 1) === '-') {
          throw XmlError('Invalid XML: "--" in comment');
        }
        pos = endComment + 3;
        continue;
      }
      if (s.startsWith('<![CDATA[', pos)) {
        if (stack.length === 0) {
          throw XmlError('Invalid XML: CDATA outside the root element');
        }
        var endCdata = s.indexOf(']]>', pos + 9);
        if (endCdata < 0) {
          throw XmlError('Invalid XML: unterminated CDATA section');
        }
        handler.text(s.slice(pos + 9, endCdata));
        pos = endCdata + 3;
        continue;
      }
      if (s.startsWith('<!', pos)) {
        throw XmlError('DTDs and markup declarations are not allowed');
      }
      if (s.startsWith('<?', pos)) {
        throw XmlError('Processing instructions are not allowed');
      }
      if (s.startsWith('</', pos)) {
        pos += 2;
        var closing = name();
        space();
        if (s.charAt(pos) !== '>') {
          throw XmlError('Invalid XML: malformed end tag');
        }
        pos++;
        if (stack.length === 0 || stack[stack.length - 1] !== closing) {
          throw XmlError('Invalid XML: mismatched end tag </' + closing + '>');
        }
        stack.pop();
        handler.end(localName(closing), stack.length + 1);
        continue;
      }
      // Start tag.
      pos++;
      var tag = name();
      if (stack.length === 0 && rootSeen) {
        throw XmlError('Invalid XML: more than one root element');
      }
      if (stack.length + 1 > maxDepth) {
        throw XmlError('XML nesting exceeds depth ' + maxDepth);
      }
      var attributes = Object.create(null);
      var selfClosing = false;
      for (;;) {
        var hadSpace = space();
        if (s.startsWith('/>', pos)) {
          pos += 2;
          selfClosing = true;
          break;
        }
        if (s.charAt(pos) === '>') {
          pos++;
          break;
        }
        if (!hadSpace) {
          throw XmlError('Invalid XML: malformed start tag');
        }
        var attr = name();
        space();
        if (s.charAt(pos) !== '=') {
          throw XmlError('Invalid XML: attribute without value');
        }
        pos++;
        space();
        var quote = s.charAt(pos);
        if (quote !== '"' && quote !== '\'') {
          throw XmlError('Invalid XML: unquoted attribute value');
        }
        var close = s.indexOf(quote, pos + 1);
        if (close < 0) {
          throw XmlError('Invalid XML: unterminated attribute value');
        }
        var value = s.slice(pos + 1, close);
        if (value.indexOf('<') >= 0) {
          throw XmlError('Invalid XML: "<" in attribute value');
        }
        if (Object.prototype.hasOwnProperty.call(attributes, attr)) {
          throw XmlError('Invalid XML: duplicate attribute ' + attr);
        }
        attributes[attr] = decode(value);
        pos = close + 1;
      }
      rootSeen = true;
      stack.push(tag);
      handler.start(localName(tag), attributes, stack.length);
      if (selfClosing) {
        stack.pop();
        handler.end(localName(tag), stack.length + 1);
      }
    }
    if (stack.length !== 0) {
      throw XmlError('Invalid XML: unclosed element <' + stack[stack.length - 1] + '>');
    }
    if (!rootSeen) {
      throw XmlError('Invalid XML: no root element');
    }
  }

  return Object.freeze({ parse: parse });
})();
