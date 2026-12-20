// node:test coverage for the demo backend (web/ts/demo/*.ts, exercised via its
// compiled output in web/static/demo/). Run via build.sh or directly:
//   node --test web/ts/demo.test.mjs
//
// The demo files are classic worker scripts, not ES modules: they declare
// globals that importScripts() shares across one worker scope (see
// web/ts/demo/tsconfig.json). So this evaluates them as scripts in this
// process's global scope, exactly as the worker does, and then reads the
// declarations back out of it.
//
// store.js is the one file left out — it is nothing but IndexedDB, which this
// process does not have. A stub standing in for its five entry points is
// evaluated in its place, which is what lets api.js run here: everything above
// the store is then real code answering real Request objects.
//
// What is covered is the logic ported from the Go server — slugs, subject
// normalisation, address parsing, references truncation, search snippets and
// phrase matching, RFC 5322 assembly, filter evaluation — plus the endpoint
// behaviour that carries a parity rule: which folders refuse a move, what
// deleting does in Trash versus Inbox, how threads close over References, and
// the demo's own auto-reply.
//
// Parity with internal/handler and internal/repository is a contract (see the
// root AGENTS.md § Demo mode), and running the real endpoints here is what makes
// these assertions statements about the code that implements it rather than
// about a paraphrase of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function evalScript(name) {
  const file = path.resolve(__dirname, '../static/demo', name);
  vm.runInThisContext(readFileSync(file, 'utf8'), { filename: file });
}

// Evaluated in this realm rather than a fresh vm context, so the values that
// come back are ordinary arrays and objects that deepEqual can compare.
for (const name of ['phishing-data.js', 'model.js', 'text.js', 'reply.js', 'phishing.js']) evalScript(name);

// The store stub. `state` is swapped per test; saveState only has to not throw,
// and the attachment blobs live in a Map.
globalThis.__demoState = null;
globalThis.__demoBlobs = new Map();
vm.runInThisContext(`
  function withStore(fn) { return fn(globalThis.__demoState); }
  function saveState(_state) { return Promise.resolve(); }
  function invalidateState() { /* the real one drops the IndexedDB cache */ }
  function getAttachmentData(id) { return Promise.resolve(globalThis.__demoBlobs.get(id) ?? null); }
  function putAttachmentData(id, data) { globalThis.__demoBlobs.set(id, data); return Promise.resolve(); }
  function removeAttachmentData(ids) { for (const id of ids) globalThis.__demoBlobs.delete(id); return Promise.resolve(); }
`, { filename: 'store-stub.js' });

const { JSDOM } = await import('./third_party/test/jsdom.js');
const dom = new JSDOM('', { url: 'http://localhost/' });
globalThis.document = dom.window.document;
const { phishingLinks, rewritePhishingLinks } = await import('../static/util/phishinglinks.js');
globalThis.rewriteDemoLinks = async (...args) => rewritePhishingLinks(...args);
globalThis.parseDemoLinks = async body => phishingLinks(body);
evalScript('api.js');

// Pull the declarations out of the shared scope. A lexical `const` at the top
// level of a script is not a property of globalThis, so each has to be
// evaluated by name.
const {
  toSlug, uniqueSlug, normalizeSubject, stripHeaderControls, stripAngleBrackets,
  normalizeReferences, parseAddressList, parseAndFoldAddress, firstAddress,
  htmlEscape, hasExternalImages, tokenizeText, buildSnippet, phraseMatches,
  buildRawMessage, newMessageId,
  buildAutoReply, filterMatches, applyFilters,
  handleApiRequest, runScheduler,
  AUTO_REPLY_DELAY_MS, MAX_REFS_BYTES,
} = vm.runInThisContext(`({
  toSlug, uniqueSlug, normalizeSubject, stripHeaderControls, stripAngleBrackets,
  normalizeReferences, parseAddressList, parseAndFoldAddress, firstAddress,
  htmlEscape, hasExternalImages, tokenizeText, buildSnippet, phraseMatches,
  buildRawMessage, newMessageId,
  buildAutoReply, filterMatches, applyFilters,
  handleApiRequest, runScheduler,
  AUTO_REPLY_DELAY_MS, MAX_REFS_BYTES,
})`);

// ---------------------------------------------------------------------------
// Slugs — parity with repository.toSlug
// ---------------------------------------------------------------------------

test('toSlug lowercases and hyphenates', () => {
  assert.equal(toSlug('Work Stuff'), 'work-stuff');
  assert.equal(toSlug('  Spaces   everywhere  '), 'spaces-everywhere');
  assert.equal(toSlug('a---b'), 'a-b', 'separator runs collapse');
});

test('toSlug decomposes accents, leaving the combining mark as a separator', () => {
  // NFKD splits "ä" into "a" + a combining diaeresis, which is not [a-z0-9] and
  // so becomes a hyphen. Surprising, but it is exactly what repository.toSlug
  // produces, and the demo has to agree with it rather than be nicer.
  assert.equal(toSlug('Räkningar'), 'ra-kningar');
  assert.equal(toSlug('Résumés & CVs'), 're-sume-s-cvs');
});

test('toSlug falls back to "folder" when nothing survives', () => {
  assert.equal(toSlug('🎉🎉🎉'), 'folder');
  assert.equal(toSlug('---'), 'folder');
});

test('uniqueSlug appends the first free numeric suffix', () => {
  const taken = new Set(['work', 'work-2']);
  assert.equal(uniqueSlug(taken, 'work'), 'work-3');
  assert.equal(uniqueSlug(taken, 'other'), 'other');
});

// ---------------------------------------------------------------------------
// Subjects — parity with repository.normalizeSubject
// ---------------------------------------------------------------------------

test('normalizeSubject strips every stacked reply prefix', () => {
  assert.equal(normalizeSubject('Re: Fwd: Q2 Budget'), 'Q2 Budget');
  assert.equal(normalizeSubject('RE:  re: Hello'), 'Hello');
  assert.equal(normalizeSubject('SV: Möte'), 'Möte', 'the Swedish prefix too');
  assert.equal(normalizeSubject('Regarding the budget'), 'Regarding the budget',
    'a word merely starting with "re" is not a prefix');
});

// ---------------------------------------------------------------------------
// Header values — parity with service.StripHeaderControls and
// handler.normalizeReferences
// ---------------------------------------------------------------------------

test('stripHeaderControls removes CR, LF and NUL', () => {
  assert.equal(stripHeaderControls('a\r\nBcc: evil@example.com\0'), 'aBcc: evil@example.com');
});

test('stripAngleBrackets removes one surrounding pair only', () => {
  assert.equal(stripAngleBrackets('<id@host>'), 'id@host');
  assert.equal(stripAngleBrackets('id@host'), 'id@host');
  assert.equal(stripAngleBrackets('<<id@host>>'), '<id@host>');
});

test('normalizeReferences strips brackets and drops empties', () => {
  assert.equal(normalizeReferences(['<a@h>', '', 'b@h', '<c@h>']), 'a@h\nb@h\nc@h');
  assert.equal(normalizeReferences([]), '');
});

test('normalizeReferences truncates by dropping the oldest entries', () => {
  const many = Array.from({ length: 2000 }, (_, i) => `<ref-${i}-aaaaaaaaaaaaaaaaaaaa@example.com>`);
  const joined = normalizeReferences(many);
  assert.ok(Buffer.byteLength(joined) <= MAX_REFS_BYTES, 'fits the budget');
  const kept = joined.split('\n');
  assert.equal(kept[kept.length - 1], 'ref-1999-aaaaaaaaaaaaaaaaaaaa@example.com',
    'the most recent ancestor survives');
  assert.ok(!joined.includes('ref-0-'), 'the oldest is what gets dropped');
});

test('normalizeReferences handles a large list with a bounded suffix', () => {
  const joined = normalizeReferences(Array(20_000).fill('<x@y>'));
  assert.equal(joined.split('\n').length, 1000);
  assert.equal(normalizeReferences(['<old>', 'x'.repeat(MAX_REFS_BYTES + 1)]), '');
});

// ---------------------------------------------------------------------------
// Addresses — parity with service.ParseAddressList and
// repository.parseAndFoldAddress
// ---------------------------------------------------------------------------

test('parseAddressList handles display names, quotes and bare addresses', () => {
  assert.deepEqual(parseAddressList('Alice Smith <alice@example.com>'),
    [{ name: 'Alice Smith', address: 'alice@example.com' }]);
  assert.deepEqual(parseAddressList('bob@example.com'),
    [{ name: '', address: 'bob@example.com' }]);
  assert.deepEqual(parseAddressList('"Smith, Alice" <alice@example.com>, bob@example.com'),
    [
      { name: 'Smith, Alice', address: 'alice@example.com' },
      { name: '', address: 'bob@example.com' },
    ],
    'a comma inside a quoted display name does not separate');
});

test('parseAddressList rejects what the server rejects', () => {
  assert.throws(() => parseAddressList('not an address'));
  assert.throws(() => parseAddressList('alice@'));
  assert.throws(() => parseAddressList('alice@example.com, '));
});

test('parseAndFoldAddress requires a bare addr-spec and folds case', () => {
  assert.equal(parseAndFoldAddress('  Demo@Example.COM '), 'demo@example.com');
  assert.throws(() => parseAndFoldAddress('Demo User <demo@example.com>'),
    /display name/, 'an identity address may not carry a display name');
});

test('firstAddress returns null rather than throwing on junk', () => {
  assert.equal(firstAddress('nonsense'), null);
  assert.deepEqual(firstAddress('A B <a@b.example>, c@d.example'),
    { name: 'A B', address: 'a@b.example' });
});

// ---------------------------------------------------------------------------
// HTML — parity with html.EscapeString and sanitize.HasExternalImages
// ---------------------------------------------------------------------------

test('htmlEscape matches Go html.EscapeString', () => {
  assert.equal(htmlEscape(`<a href="x">&'`), '&lt;a href=&#34;x&#34;&gt;&amp;&#39;');
});

test('hasExternalImages only fires on http(s) image sources', () => {
  assert.ok(hasExternalImages('<p><img src="https://tracker.example/pixel.gif"></p>'));
  assert.ok(hasExternalImages("<img class='x' src='http://a/b.png'>"));
  assert.ok(!hasExternalImages('<img src="data:image/png;base64,AAAA">'));
  assert.ok(!hasExternalImages('<p>no images at all</p>'));
});

test('demo send joins only editor-marked HTML lines', () => {
  const html = '<p class="ql-softwrap-y">Lorem</p><p class="ql-softwrap-y">ipsum</p>'
    + '<p>dolor.</p><p>New paragraph.</p>';
  assert.equal(joinSoftWrappedHtml(html), '<p>Lorem ipsum dolor.</p><p>New paragraph.</p>');
  assert.equal(joinSoftWrappedHtml('<p class="ql-softwrap-y">one</p><!--mymail-quote--><p>quoted</p>'),
    '<p>one</p><!--mymail-quote--><p>quoted</p>');
});

// ---------------------------------------------------------------------------
// Search — parity with repository.tokenizeText, buildSnippet and the FTS5
// phrase query sanitizeFTSQuery builds
// ---------------------------------------------------------------------------

test('tokenizeText splits on non-alphanumerics and folds case', () => {
  assert.deepEqual(tokenizeText('Hello, World! 42').map((t) => t.lower),
    ['hello', 'world', '42']);
  assert.deepEqual(tokenizeText('   ').map((t) => t.lower), []);
});

test('buildSnippet marks the matched terms and elides the rest', () => {
  const body = 'The quarterly budget review is scheduled for Thursday afternoon in the main room.';
  const snippet = buildSnippet(body, 'budget');
  assert.ok(snippet.includes('**budget**'), snippet);
});

test('buildSnippet starts at the beginning when nothing matches', () => {
  const snippet = buildSnippet('one two three', 'absent');
  assert.equal(snippet, 'one two three');
  assert.ok(!snippet.startsWith('…'));
});

test('phraseMatches requires consecutive words, as an FTS5 phrase does', () => {
  const haystack = tokenizeText('the quarterly budget review');
  assert.ok(phraseMatches(haystack, ['budget', 'review']));
  assert.ok(!phraseMatches(haystack, ['budget', 'thursday']), 'not an OR');
  assert.ok(!phraseMatches(haystack, ['review', 'budget']), 'order matters');
});

test('phraseMatches treats FTS5 operator keywords as literals', () => {
  // sanitizeFTSQuery quotes the whole query, so AND/OR/NOT/NEAR never operate.
  const haystack = tokenizeText('shipping AND handling');
  assert.ok(phraseMatches(haystack, ['shipping', 'and', 'handling']));
  assert.ok(!phraseMatches(haystack, ['shipping', 'handling']));
});

// ---------------------------------------------------------------------------
// RFC 5322 assembly — parity with service.BuildMIMEMessage's structure
// ---------------------------------------------------------------------------

const RAW_FIELDS = {
  fromName: 'Demo User',
  fromAddr: 'demo@example.com',
  toAddr: 'alice@example.com',
  ccAddr: '',
  bccAddr: '',
  replyToAddr: '',
  subject: 'Hello',
  bodyText: 'Line one\nLine two',
  bodyHtml: '',
  messageId: 'abc@example.com',
  inReplyTo: '',
  references: [],
  date: new Date('2026-03-04T05:06:07Z'),
};

test('buildRawMessage writes the header block the headers view shows', () => {
  const raw = buildRawMessage(RAW_FIELDS, []);
  assert.ok(raw.startsWith('Date: Wed, 04 Mar 2026 05:06:07 +0000\r\n'), raw.slice(0, 80));
  assert.ok(raw.includes('Message-ID: <abc@example.com>\r\n'));
  assert.ok(raw.includes('From: Demo User <demo@example.com>\r\n'));
  assert.ok(raw.includes('To: alice@example.com\r\n'));
  assert.ok(!raw.includes('\r\nCc:'), 'an empty Cc is omitted, as on the server');
  assert.ok(raw.includes('Content-Type: text/plain; charset=utf-8\r\n'));
  assert.ok(raw.includes('\r\n\r\nLine one\r\nLine two'), 'body lines are CRLF-terminated');
});

test('buildRawMessage re-adds angle brackets to threading headers', () => {
  const raw = buildRawMessage(
    { ...RAW_FIELDS, inReplyTo: 'parent@example.com', references: ['root@example.com', 'parent@example.com'] },
    [],
  );
  assert.ok(raw.includes('In-Reply-To: <parent@example.com>\r\n'));
  assert.ok(raw.includes('References: <root@example.com> <parent@example.com>\r\n'));
});

test('buildRawMessage nests alternative inside mixed when there are attachments', () => {
  const raw = buildRawMessage(
    { ...RAW_FIELDS, bodyHtml: '<p>Hello</p>' },
    [{ filename: 'note.txt', contentType: 'text/plain', data: new TextEncoder().encode('hi') }],
  );
  assert.ok(/^Content-Type: multipart\/mixed; boundary="/m.test(raw), 'top level is mixed');
  assert.ok(raw.includes('Content-Type: multipart/alternative; boundary="'));
  assert.ok(raw.includes('Content-Disposition: attachment; filename="note.txt"'));
  assert.ok(raw.includes('Content-Transfer-Encoding: base64'));
});

test('newMessageId takes its domain from the sender', () => {
  assert.ok(newMessageId('Demo User <demo@example.com>').endsWith('@example.com'));
  assert.ok(newMessageId('').endsWith('@localhost'), 'an unparseable sender falls back');
});

// ---------------------------------------------------------------------------
// Filters — parity with lda.filterMatches and the chain in lda.Run
// ---------------------------------------------------------------------------

const INBOUND = {
  fromAddr: 'Alice Smith <alice@example.com>',
  toAddr: 'demo@example.com',
  ccAddr: 'team@example.com',
  subject: 'Q2 Budget Review',
};

function filter(overrides) {
  return {
    id: 1, position: 0, name: '', matchFrom: '', matchTo: '', matchSubject: '',
    action: 'trash', folderId: null, stop: true, ...overrides,
  };
}

test('filterMatches ANDs every non-empty criterion, case-insensitively', () => {
  assert.ok(filterMatches(INBOUND, filter({ matchFrom: 'ALICE@EXAMPLE.COM' })));
  assert.ok(filterMatches(INBOUND, filter({ matchFrom: 'alice', matchSubject: 'budget' })));
  assert.ok(!filterMatches(INBOUND, filter({ matchFrom: 'alice', matchSubject: 'invoice' })));
});

test('filterMatches checks match_to against Cc as well as To', () => {
  assert.ok(filterMatches(INBOUND, filter({ matchTo: 'team@example.com' })));
  assert.ok(!filterMatches(INBOUND, filter({ matchTo: 'nobody@example.com' })));
});

test('applyFilters stops at the first matching stop filter', () => {
  const outcome = applyFilters(INBOUND, [
    filter({ id: 1, action: 'mark_read', matchFrom: 'alice', stop: true }),
    filter({ id: 2, action: 'trash', matchFrom: 'alice', stop: true }),
  ], new Set([1, 4, 7]));
  assert.equal(outcome.folderId, 1, 'the second filter never ran');
  assert.equal(outcome.markRead, true);
});

test('applyFilters keeps going past a non-stop filter', () => {
  const outcome = applyFilters(INBOUND, [
    filter({ id: 1, action: 'mark_read', matchFrom: 'alice', stop: false }),
    filter({ id: 2, action: 'move', folderId: 100, matchFrom: 'alice', stop: true }),
  ], new Set([1, 4, 7, 100]));
  assert.equal(outcome.folderId, 100);
  assert.equal(outcome.markRead, true);
});

test('applyFilters ignores a move to a folder that no longer exists', () => {
  const outcome = applyFilters(INBOUND, [
    filter({ action: 'move', folderId: 999, matchFrom: 'alice' }),
  ], new Set([1, 4, 7]));
  assert.equal(outcome.folderId, 1, 'falls back to Inbox');
});

test('applyFilters reports a dropped message as no folder at all', () => {
  const outcome = applyFilters(INBOUND, [
    filter({ action: 'drop', matchFrom: 'alice' }),
  ], new Set([1]));
  assert.equal(outcome.folderId, null);
});

// ---------------------------------------------------------------------------
// The auto-reply — demo-only behaviour, so the assertions are about it being
// derived rather than random, and about it landing in the right thread
// ---------------------------------------------------------------------------

const SENT = {
  id: 10,
  folderId: 2,
  messageId: 'sent-1@example.com',
  inReplyTo: null,
  references: null,
  fromAddr: 'Demo User <demo@example.com>',
  toAddr: 'Alice Smith <alice@example.com>',
  subject: 'Q2 Budget Review',
  bodyText: 'Can we meet on Thursday?',
};

test('buildAutoReply comes from the recipient and goes back to the sender', () => {
  const reply = buildAutoReply(SENT, new Date('2026-03-04T05:06:07Z'));
  assert.equal(reply.fromAddr, 'Alice Smith <alice@example.com>');
  assert.equal(reply.toAddr, 'Demo User <demo@example.com>');
  assert.equal(reply.subject, 'Re: Q2 Budget Review');
});

test('buildAutoReply is a pure function of the message it answers', () => {
  const a = buildAutoReply(SENT, new Date('2026-03-04T05:06:07Z'));
  const b = buildAutoReply(SENT, new Date('2026-03-04T05:06:07Z'));
  assert.equal(a.bodyText, b.bodyText, 'the same message always gets the same reply');

  const other = buildAutoReply({ ...SENT, bodyText: 'Something else entirely' },
    new Date('2026-03-04T05:06:07Z'));
  assert.notEqual(a.bodyText, other.bodyText, 'a different message gets a different one');
});

test('buildAutoReply quotes the original and greets by first name', () => {
  const reply = buildAutoReply(SENT, new Date('2026-03-04T05:06:07Z'));
  assert.ok(reply.bodyText.startsWith('Hi Demo,'), reply.bodyText.slice(0, 40));
  assert.ok(reply.bodyText.includes('> Can we meet on Thursday?'), 'the original is quoted');
  assert.ok(reply.bodyText.includes('On 2026-03-04,'), 'with an attribution line');
});

test('buildAutoReply extends the thread it is replying to', () => {
  const reply = buildAutoReply(SENT, new Date());
  assert.equal(reply.inReplyTo, 'sent-1@example.com');
  assert.equal(reply.references, 'sent-1@example.com');

  const deeper = buildAutoReply({ ...SENT, references: 'root@example.com' }, new Date());
  assert.equal(deeper.references, 'root@example.com\nsent-1@example.com');
});

test('buildAutoReply gives up when there is no recipient to answer from', () => {
  assert.equal(buildAutoReply({ ...SENT, toAddr: '' }, new Date()), null);
  assert.equal(buildAutoReply({ ...SENT, fromAddr: '' }, new Date()), null);
});

// ---------------------------------------------------------------------------
// Endpoints — the parity rules that live in api.ts rather than in a helper
// ---------------------------------------------------------------------------

const BUILTIN_FOLDERS = [
  [1, 'Inbox', 'inbox'], [2, 'Sent', 'sent'], [3, 'Drafts', 'drafts'], [4, 'Trash', 'trash'],
  [5, 'Scheduled', 'scheduled'], [6, 'Snoozed', 'snoozed'], [7, 'Junk', 'junk'],
];

function message(overrides) {
  return {
    id: 0, folderId: 1, identityId: null, messageId: null, inReplyTo: null, references: null,
    fromAddr: 'alice@example.com', toAddr: 'demo@example.com', ccAddr: '', bccAddr: '',
    replyToAddr: '', subject: 'Subject', date: '2026-03-04T05:06:07Z', bodyText: 'Body',
    bodyHtml: '', raw: 'Message-ID: <x>\r\n\r\nBody', read: false, flagged: false,
    hasAttachments: false, hasExternalImages: false, sendAt: null, snoozedUntil: null,
    snoozeFolder: null, sendError: null, sendFailureCount: 0,
    createdAt: '2026-03-04T05:06:07Z', updatedAt: '2026-03-04T05:06:07Z', ...overrides,
  };
}

/** A fresh store with the built-in folders, one identity, and `messages`. */
function newState(messages = []) {
  return {
    blockedSenders: [],
    nextMessageId: messages.reduce((max, m) => Math.max(max, m.id + 1), 1),
    nextAttachmentId: 1,
    nextFolderId: 100,
    nextIdentityId: 2,
    nextContactId: 1,
    nextFilterId: 1,
    folders: BUILTIN_FOLDERS.map(([id, name, slug], i) => ({
      id, name, slug, position: i, createdAt: '2026-01-01T00:00:00Z',
    })),
    identities: [{
      id: 1, name: 'Demo User', address: 'demo@example.com',
      isDefault: true, position: 0, signature: '',
    }],
    contacts: [],
    filters: [],
    spamFilter: { enabled: false, scoreHeader: 'X-Spam-Score', scoreThreshold: 5 },
    messages,
    attachments: [],
    pendingReplies: [],
  };
}

/** Issues one API request against `state` and returns { status, body }. */
async function call(state, method, path, body, headers = {}) {
  globalThis.__demoState = state;
  const init = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const request = new Request('https://demo.example/api/v1' + path, init);
  const response = await handleApiRequest(path.split('?')[0], request);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text === '' ? null : (response.headers.get('Content-Type')?.includes('json')
      ? JSON.parse(text) : text),
  };
}

test('GET /folders reports each folder with its unread count', async () => {
  const state = newState([message({ id: 1 }), message({ id: 2, read: true })]);
  const res = await call(state, 'GET', '/folders');
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 7);
  assert.equal(res.body.items[0].slug, 'inbox');
  assert.equal(res.body.items[0].unread_count, 1);
  assert.equal(res.body.items[1].unread_count, 0, 'Sent is empty');
});

test('POST /folders assigns a user id, a unique slug and an appended position', async () => {
  const state = newState();
  const first = await call(state, 'POST', '/folders', { name: 'Work Stuff' });
  assert.equal(first.status, 201);
  assert.equal(first.body.id, 100, 'user folders start at 100');
  assert.equal(first.body.slug, 'work-stuff');
  assert.equal(first.body.position, 7, 'appended after the built-ins');

  const clash = await call(state, 'POST', '/folders', { name: 'Work  Stuff' });
  assert.equal(clash.body.slug, 'work-stuff-2', 'a colliding slug is suffixed');

  const dup = await call(state, 'POST', '/folders', { name: 'Work Stuff' });
  assert.equal(dup.status, 409, 'but a duplicate *name* is a conflict');
});

test('built-in folders cannot be renamed or deleted', async () => {
  const state = newState();
  assert.equal((await call(state, 'PATCH', '/folders/1', { name: 'Posteingang' })).status, 400);
  assert.equal((await call(state, 'PATCH', '/folders/1', { position: 3 })).status, 200,
    'but they can be reordered');
  assert.equal((await call(state, 'DELETE', '/folders/1')).status, 400);
});

test('deleting a user folder moves its messages to Trash', async () => {
  const state = newState([message({ id: 1, folderId: 100 })]);
  state.folders.push({ id: 100, name: 'Work', slug: 'work', position: 7, createdAt: '2026-01-01T00:00:00Z' });
  assert.equal((await call(state, 'DELETE', '/folders/100')).status, 204);
  assert.equal(state.messages[0].folderId, 4);
});

test('reorder requires every existing id exactly once', async () => {
  const state = newState();
  assert.equal((await call(state, 'PATCH', '/folders/reorder', { ids: [1, 2, 3] })).status, 400);
  assert.equal((await call(state, 'PATCH', '/folders/reorder', { ids: [1, 1, 2, 3, 4, 5, 6] })).status, 400);
  const ok = await call(state, 'PATCH', '/folders/reorder', { ids: [7, 6, 5, 4, 3, 2, 1] });
  assert.equal(ok.status, 200);
  assert.equal(state.folders.find((f) => f.id === 7).position, 0);
});

test('folder listing is newest first and paginates', async () => {
  const state = newState([
    message({ id: 1, date: '2026-01-01T00:00:00Z' }),
    message({ id: 2, date: '2026-03-01T00:00:00Z' }),
    message({ id: 3, date: '2026-02-01T00:00:00Z' }),
  ]);
  const res = await call(state, 'GET', '/folders/1/messages?limit=2');
  assert.equal(res.body.total, 3, 'total counts everything, not just the page');
  assert.deepEqual(res.body.items.map((m) => m.id), [2, 3]);
});

test('a listing carries send_at and snoozed_until, as the summary projection does', async () => {
  // The Scheduled and Snoozed columns read these off the listing rather than
  // fetching each message, so a summary without them is a demo that silently
  // renders two empty columns. repository.summaryColumns selects both.
  const state = newState([
    message({ id: 1, folderId: 5, sendAt: '2030-04-01T09:00:00Z' }),
    message({ id: 2, folderId: 6, snoozedUntil: '2030-04-02T09:00:00Z', snoozeFolder: 1 }),
  ]);
  const scheduled = (await call(state, 'GET', '/folders/5/messages')).body.items[0];
  assert.equal(scheduled.send_at, '2030-04-01T09:00:00Z');
  assert.equal(scheduled.snoozed_until, null);

  const snoozed = (await call(state, 'GET', '/folders/6/messages')).body.items[0];
  assert.equal(snoozed.snoozed_until, '2030-04-02T09:00:00Z');
  assert.equal(snoozed.send_at, null);
});

test('a message in Trash is deleted for good, one in Inbox is moved there', async () => {
  const state = newState([message({ id: 1 }), message({ id: 2, folderId: 4 })]);
  assert.equal((await call(state, 'DELETE', '/messages/1')).status, 204);
  assert.equal(state.messages.find((m) => m.id === 1).folderId, 4);
  assert.equal((await call(state, 'DELETE', '/messages/2')).status, 204);
  assert.equal(state.messages.find((m) => m.id === 2), undefined);
});

test('PUT message read is idempotent and leaves other metadata alone', async () => {
  const state = newState([message({ id: 1, read: false, flagged: true })]);
  assert.equal((await call(state, 'PUT', '/messages/1/read')).status, 204);
  assert.equal((await call(state, 'PUT', '/messages/1/read')).status, 204);
  assert.equal(state.messages[0].read, true);
  assert.equal(state.messages[0].flagged, true);
  assert.equal((await call(state, 'PUT', '/messages/99/read')).status, 404);
});

test('Drafts, Scheduled and Snoozed refuse a delete or a move', async () => {
  for (const folderId of [3, 5, 6]) {
    const state = newState([message({ id: 1, folderId })]);
    assert.equal((await call(state, 'DELETE', '/messages/1')).status, 400, `folder ${folderId}`);
    assert.equal((await call(state, 'POST', '/messages/move', { ids: [1], folder_id: 1 })).status, 400);
  }
});

test('a bulk operation is all-or-nothing', async () => {
  const state = newState([message({ id: 1 })]);
  const res = await call(state, 'PATCH', '/messages', { ids: [1, 99], read: true });
  assert.equal(res.status, 404);
  assert.equal(state.messages[0].read, false, 'the existing message was left alone');
});

test('moving to Trash clears the scheduling fields', async () => {
  const state = newState([message({ id: 1, snoozedUntil: '2030-01-01T00:00:00Z', snoozeFolder: 1 })]);
  await call(state, 'POST', '/messages/move', { ids: [1], folder_id: 4 });
  const msg = state.messages[0];
  assert.equal(msg.snoozedUntil, null);
  assert.equal(msg.snoozeFolder, null);
});

test('mark-junk marks read; mark-not-junk returns it unread to the Inbox', async () => {
  const state = newState([message({ id: 1 })]);
  assert.equal((await call(state, 'POST', '/messages/1/mark-junk')).body.folder_id, 7);
  assert.equal(state.messages[0].read, true);
  assert.equal((await call(state, 'POST', '/messages/1/mark-not-junk')).body.folder_id, 1);
  assert.equal(state.messages[0].read, false);
  assert.equal((await call(state, 'POST', '/messages/1/mark-not-junk')).status, 400,
    'only a message in Junk can be un-junked');
});

test('snooze remembers the folder to come back to and refuses a near deadline', async () => {
  const state = newState([message({ id: 1, folderId: 100 })]);
  const soon = new Date(Date.now() + 10_000).toISOString();
  assert.equal((await call(state, 'POST', '/messages/1/snooze', { until: soon })).status, 400);

  const later = new Date(Date.now() + 3_600_000).toISOString();
  const res = await call(state, 'POST', '/messages/1/snooze', { until: later });
  assert.equal(res.status, 200);
  assert.equal(res.body.folder_id, 6);
  assert.equal(res.body.snooze_folder_id, 100);

  const cancelled = await call(state, 'DELETE', '/messages/1/snooze');
  assert.equal(cancelled.body.folder_id, 100, 'it goes back where it came from');
  assert.equal(state.messages[0].read, false);
});

test('an expired snooze is released the next time a request comes in', async () => {
  const state = newState([message({
    id: 1, folderId: 6, read: true,
    snoozedUntil: '2026-01-01T00:00:00Z', snoozeFolder: 100,
  })]);
  const changed = await runScheduler(state, Date.parse('2026-01-02T00:00:00Z'));
  assert.ok(changed);
  assert.equal(state.messages[0].folderId, 100);
  assert.equal(state.messages[0].read, false, 'and it is unread again');
});

test('a thread closes over In-Reply-To and References in both directions', async () => {
  const state = newState([
    message({ id: 1, messageId: 'a@x', subject: 'Plan' }),
    message({ id: 2, messageId: 'b@x', inReplyTo: 'a@x', references: 'a@x', subject: 'Re: Plan' }),
    message({ id: 3, messageId: 'c@x', inReplyTo: 'b@x', references: 'a@x\nb@x', subject: 'Re: Plan' }),
    message({ id: 4, messageId: 'z@x', subject: 'Unrelated' }),
  ]);
  const res = await call(state, 'GET', '/messages/2/thread');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.items.map((m) => m.id), [1, 2, 3], 'ordered oldest first');
  assert.equal(res.body.truncated, false);
});

test('a message that links to nothing falls back to same-folder subject matching', async () => {
  const state = newState([
    message({ id: 1, messageId: 'a@x', subject: 'Invoice 42' }),
    message({ id: 2, messageId: 'b@x', subject: 'Re: Invoice 42' }),
    message({ id: 3, messageId: 'c@x', subject: 'Invoice 42', folderId: 2 }),
  ]);
  const res = await call(state, 'GET', '/messages/1/thread');
  assert.deepEqual(res.body.items.map((m) => m.id), [1, 2], 'the Sent copy is not pulled in');
});

test('search matches a phrase and excludes Drafts, Scheduled and Junk by default', async () => {
  const state = newState([
    message({ id: 1, subject: 'Budget review', bodyText: 'the quarterly budget review' }),
    message({ id: 2, folderId: 3, subject: 'Budget review', bodyText: 'draft' }),
    message({ id: 3, folderId: 7, subject: 'Budget review', bodyText: 'junk' }),
    message({ id: 4, subject: 'Unrelated', bodyText: 'nothing here' }),
  ]);
  const res = await call(state, 'GET', '/messages/search?q=budget%20review');
  assert.deepEqual(res.body.items.map((m) => m.id), [1]);
  assert.ok(res.body.items[0].snippet.includes('**budget**'));

  const scoped = await call(state, 'GET', '/messages/search?q=budget&folder_id=3');
  assert.deepEqual(scoped.body.items.map((m) => m.id), [2], 'an explicit folder overrides that');
});

test('search rejects an empty query', async () => {
  assert.equal((await call(newState(), 'GET', '/messages/search?q=%20%20')).status, 400);
});

// The demo's SEARCH_SORTS is hand-maintained against openapi.yaml — worker code
// takes no imports, so it cannot read the generated union the way api/client.ts
// does. That is what this closes, and it is the direction the demo's own comment
// admits nothing covered: a sort *added* to the schema and not to the demo.
//
// The enum is read out of web/ts/api/types.ts, which build.sh regenerates from
// openapi.yaml immediately before these tests run, so the schema is the source
// either way. Then each value is driven through the real endpoint, mirroring
// TestSearchSortsCoverTheEnum on the Go side: a value the demo does not know is
// a 400 where the server answers 200.
test('the demo accepts every sort in the openapi enum', async () => {
  const types = readFileSync(path.resolve(__dirname, 'api/types.ts'), 'utf8');
  const m = types.match(/\n\s*sort\?: ([^;]+);/);
  assert.ok(m, 'no sort parameter found in the generated types — did openapi.yaml change?');
  const sorts = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  assert.ok(sorts.length >= 3, `expected the sort enum, got ${JSON.stringify(sorts)}`);

  const state = newState([message({ id: 1, bodyText: 'the needle is here' })]);
  for (const sort of sorts) {
    const res = await call(state, 'GET', `/messages/search?q=needle&sort=${sort}`);
    assert.equal(res.status, 200, `demo rejected sort=${sort}, which the schema allows`);
  }
});

// The date orderings are the half of the search sort that is NOT a divergence:
// relevance stands in for bm25, but these mirror SearchSort.orderBy exactly,
// ascending-id tiebreak included. The bodies differ in how well they match so a
// sort that was ignored would come back in relevance order and fail.
test('search sorts by date in both directions, tiebreaking on id like the server', async () => {
  const state = newState([
    message({ id: 1, subject: 'needle', bodyText: 'needle', date: '2026-01-01T00:00:00Z' }),
    message({ id: 2, subject: 'x', bodyText: 'needle', date: '2026-02-01T00:00:00Z' }),
    message({ id: 3, subject: 'x', bodyText: 'needle', date: '2026-02-01T00:00:00Z' }),
    message({ id: 4, subject: 'x', bodyText: 'needle', date: '2026-03-01T00:00:00Z' }),
  ]);
  const ids = async (query) =>
    (await call(state, 'GET', '/messages/search?q=needle' + query)).body.items.map((m) => m.id);

  assert.deepEqual(await ids('&sort=date_desc'), [4, 2, 3, 1]);
  assert.deepEqual(await ids('&sort=date_asc'), [1, 2, 3, 4]);
  // Ties keep ascending id under both, so a page boundary inside one lands in
  // the same place either way: id 2 leads the pair in the desc order above.
  assert.deepEqual(await ids('&sort=date_desc&limit=2&offset=1'), [2, 3], 'paging a tie is stable');
  assert.deepEqual(
    await ids('&sort=relevance'), await ids(''),
    'absent and explicit relevance are the same request',
  );
  // Sorting orders the filtered set rather than replacing the filter.
  assert.deepEqual(await ids('&sort=date_asc&date_to=2026-02-15T00%3A00%3A00Z'), [1, 2, 3]);

  // ogen validates sort against the schema's enum before the handler runs, so
  // unlike from_addr/to_addr a blank value is rejected rather than defaulted.
  for (const bad of ['subject', '']) {
    assert.equal(
      (await call(state, 'GET', `/messages/search?q=needle&sort=${bad}`)).status, 400,
      `sort=${JSON.stringify(bad)}`,
    );
  }
});

test('search refines on from_addr and to_addr the way repository.SearchMessages does', async () => {
  const state = newState([
    message({
      id: 1, fromAddr: '"Alice Andersson" <alice@example.com>', toAddr: 'demo@example.com',
      bodyText: 'the needle is here',
    }),
    message({
      id: 2, fromAddr: 'bob@other.example', toAddr: 'team@example.com',
      ccAddr: 'demo@example.com', bodyText: 'the needle is here',
    }),
  ]);
  const ids = async (query) =>
    (await call(state, 'GET', '/messages/search?q=needle' + query)).body.items.map((m) => m.id);

  assert.deepEqual(await ids(''), [1, 2], 'unfiltered');
  assert.deepEqual(await ids('&from_addr=alice%40example.com'), [1]);
  assert.deepEqual(await ids('&from_addr=ALICE'), [1], 'case-insensitive');
  assert.deepEqual(await ids('&from_addr=Andersson'), [1], 'the display name is part of from_addr');
  assert.deepEqual(await ids('&to_addr=team%40'), [2], 'matches the To header');
  assert.deepEqual(await ids('&to_addr=demo%40example.com'), [1, 2], 'and the Cc header');
  assert.deepEqual(await ids('&from_addr=bob&to_addr=demo%40example.com'), [2], 'ANDed');
  assert.deepEqual(await ids('&from_addr=carol'), [], 'no match');
  assert.deepEqual(await ids('&from_addr='), [1, 2], 'a blank value is no filter');
  assert.deepEqual(await ids('&to_addr=%20%20'), [1, 2], 'and so is whitespace only');
  assert.deepEqual(await ids('&to_addr=t%25m%40'), [], 'LIKE wildcards are literals');

  const tooLong = await call(state, 'GET', `/messages/search?q=needle&from_addr=${'a'.repeat(201)}`);
  assert.equal(tooLong.status, 400, 'over the maxLength the server rejects with 400');
});

// The server folds with unicode_lower() (see repository/sqlfunc.go) precisely so
// it agrees with toLowerCase() here; SQLite's built-in lower() is ASCII-only and
// would have made these two disagree.
test('search folds non-ASCII addresses the way the server does', async () => {
  const state = newState([
    message({
      id: 1, fromAddr: '"Åsa Öberg" <asa@example.com>', toAddr: '"Émile Ünger" <emile@example.com>',
      bodyText: 'the needle is here',
    }),
  ]);
  const ids = async (query) =>
    (await call(state, 'GET', '/messages/search?q=needle' + query)).body.items.map((m) => m.id);

  assert.deepEqual(await ids('&from_addr=' + encodeURIComponent('Åsa')), [1], 'as stored');
  assert.deepEqual(await ids('&from_addr=' + encodeURIComponent('åsa')), [1], 'lowercased');
  assert.deepEqual(await ids('&from_addr=' + encodeURIComponent('ÅSA ÖBERG')), [1], 'uppercased');
  assert.deepEqual(await ids('&to_addr=' + encodeURIComponent('émile ünger')), [1], 'to lowercased');
});

test('the message body is served as a document with its own CSP', async () => {
  const state = newState([message({ id: 1, bodyHtml: '<p>hi</p>' })]);
  const res = await call(state, 'GET', '/messages/1/body');
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('<body><p>hi</p></body>'));
  assert.match(res.headers.get('Content-Security-Policy'), /img-src data:;/);
  assert.match(res.headers.get('Content-Security-Policy'), /; sandbox allow-popups allow-popups-to-escape-sandbox allow-downloads$/);
  // The policy is repeated inside the document: the page has to hand this to
  // the iframe as srcdoc (a sandboxed iframe's navigation never reaches a
  // service worker), and the headers do not survive that.
  assert.ok(res.body.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`),
    res.body.slice(0, 200));

  const external = await call(state, 'GET', '/messages/1/body?external=1');
  assert.match(external.headers.get('Content-Security-Policy'), /img-src https: data:;/);
  assert.ok(external.body.includes("img-src https: data:;"), 'the meta copy tracks it');
});

test('headers come from raw, and a draft has none', async () => {
  const state = newState([
    message({ id: 1, raw: 'Subject: Hi\r\nFrom: a@b\r\n\r\nbody text' }),
    message({ id: 2, folderId: 3, raw: null }),
  ]);
  const res = await call(state, 'GET', '/messages/1/headers');
  assert.equal(res.body, 'Subject: Hi\r\nFrom: a@b');
  assert.equal((await call(state, 'GET', '/messages/2/headers')).status, 404);
  assert.deepEqual((await call(state, 'GET', '/messages/2/raw')).body, {},
    'the raw download answers {} for a draft instead of 404');
});

test('sending stores the message in Sent and queues a reply', async () => {
  const state = newState();
  const res = await call(state, 'POST', '/messages/send', {
    to_addr: 'Alice Smith <alice@example.com>',
    subject: 'Hello',
    body_text: 'Hi there',
    body_html: '<p class="ql-softwrap-y">Hi</p><p>there</p>',
  });
  assert.equal(res.status, 201);

  const sent = state.messages.find((m) => m.id === res.body.id);
  assert.equal(sent.folderId, 2);
  assert.equal(sent.read, true);
  assert.ok(sent.messageId.endsWith('@example.com'), 'a Message-ID is assigned');
  assert.ok(sent.raw.includes('Subject: Hello'), 'and an RFC 5322 source is built');
  assert.equal(sent.fromAddr, 'demo@example.com', 'From comes from the default identity');
  assert.equal(sent.bodyHtml, '<p>Hi there</p>');

  assert.deepEqual(state.contacts.map((c) => c.address), ['alice@example.com'],
    'the recipient becomes a contact');
  assert.equal(state.pendingReplies.length, 1);
  // date is second-resolution (as the DB column is) while dueAt is a
  // millisecond clock reading, so the gap is the delay give or take a second.
  const gap = state.pendingReplies[0].dueAt - Date.parse(sent.date);
  assert.ok(gap >= AUTO_REPLY_DELAY_MS && gap < AUTO_REPLY_DELAY_MS + 1000, `gap was ${gap}`);
});

test('the queued reply arrives in the Inbox once its delay has passed', async () => {
  const state = newState();
  const res = await call(state, 'POST', '/messages/send', {
    to_addr: 'Alice Smith <alice@example.com>',
    subject: 'Q2 Budget Review',
    body_text: 'Can we meet on Thursday?',
  });

  const before = state.messages.length;
  assert.equal(await runScheduler(state, Date.now()), false, 'nothing is due yet');
  assert.equal(state.messages.length, before);

  assert.equal(await runScheduler(state, Date.now() + AUTO_REPLY_DELAY_MS), true);
  const reply = state.messages.find((m) => m.id !== res.body.id && m.folderId === 1);
  assert.ok(reply !== undefined, 'a reply landed in the Inbox');
  assert.equal(reply.subject, 'Re: Q2 Budget Review');
  assert.equal(reply.read, false);
  assert.equal(reply.inReplyTo, state.messages[0].messageId, 'threaded to what it answers');
  assert.equal(state.pendingReplies.length, 0, 'and it is only delivered once');
});

test('the reply runs through the filter chain like any inbound message', async () => {
  const state = newState();
  state.filters.push(filter({ id: 1, action: 'move', folderId: 100, matchFrom: 'alice@example.com' }));
  state.folders.push({ id: 100, name: 'Work', slug: 'work', position: 7, createdAt: '2026-01-01T00:00:00Z' });

  await call(state, 'POST', '/messages/send', { to_addr: 'alice@example.com', subject: 'Hi' });
  await runScheduler(state, Date.now() + AUTO_REPLY_DELAY_MS);
  const reply = state.messages.find((m) => m.folderId === 100);
  assert.ok(reply !== undefined, 'the filter routed it out of the Inbox');
});

test('a send more than 60 s out is scheduled rather than sent', async () => {
  const state = newState();
  const sendAt = new Date(Date.now() + 3_600_000).toISOString();
  const res = await call(state, 'POST', '/messages/send', {
    to_addr: 'alice@example.com', subject: 'Later', send_at: sendAt,
  });
  assert.equal(res.status, 202);
  const msg = state.messages[0];
  assert.equal(msg.folderId, 5);
  assert.equal(msg.raw, null, 'it has no source until it is actually sent');
  assert.equal(state.pendingReplies.length, 0, 'and no reply is queued yet');

  // A send_at inside the threshold goes out immediately instead.
  const soon = await call(newState(), 'POST', '/messages/send', {
    to_addr: 'alice@example.com', subject: 'Now', send_at: new Date(Date.now() + 5_000).toISOString(),
  });
  assert.equal(soon.status, 201);
});

test('a scheduled message goes out when its time comes', async () => {
  const state = newState();
  const sendAt = new Date(Date.now() + 3_600_000).toISOString();
  await call(state, 'POST', '/messages/send', {
    to_addr: 'alice@example.com', subject: 'Later', send_at: sendAt,
  });
  assert.equal(await runScheduler(state, Date.parse(sendAt) + 1000), true);
  assert.equal(state.messages[0].folderId, 2);
  assert.equal(state.messages[0].sendAt, null);
  assert.equal(state.pendingReplies.length, 1, 'and now its reply is queued');
});

test('cancelling a scheduled message returns it to Drafts', async () => {
  const state = newState([message({ id: 1, folderId: 5, sendAt: '2030-01-01T00:00:00Z' })]);
  const res = await call(state, 'DELETE', '/scheduled/1');
  assert.equal(res.body.folder_id, 3);
  assert.equal(state.messages[0].sendAt, null);
  assert.equal((await call(state, 'DELETE', '/scheduled/1')).status, 404, 'and only once');
});

test('a draft is a message with no raw, and PUT replaces it wholesale', async () => {
  const state = newState();
  const created = await call(state, 'POST', '/drafts', {
    to_addr: 'alice@example.com', subject: 'Draft', body_text: 'text', cc_addr: 'bob@example.com',
  });
  assert.equal(created.status, 201);
  const draft = state.messages[0];
  assert.equal(draft.folderId, 3);
  assert.equal(draft.raw, null);
  assert.equal(draft.fromAddr, 'demo@example.com', 'from_addr comes from the default identity');

  await call(state, 'PUT', `/drafts/${created.body.id}`, { subject: 'Only the subject' });
  assert.equal(draft.ccAddr, '', 'an omitted field is cleared, not preserved');
  assert.equal(draft.toAddr, '');
});

test('sending a draft moves it to Sent and it is no longer a draft', async () => {
  const state = newState();
  const created = await call(state, 'POST', '/drafts', {
    to_addr: 'alice@example.com', subject: 'Ready', body_text: 'go',
  });
  const res = await call(state, 'POST', `/drafts/${created.body.id}/send`);
  assert.equal(res.status, 201);
  assert.equal(state.messages[0].folderId, 2);
  assert.equal((await call(state, 'POST', `/drafts/${created.body.id}/send`)).status, 404);
});

test('an immediate draft send is dated now, not when the draft was written', async () => {
  // handler.executeSend inserts a new row with Date: now and deletes the draft,
  // so an old draft must not land far down a Sent list ordered by date — nor
  // disagree with the Date: header of the source built for it.
  const state = newState([message({
    id: 1, folderId: 3, raw: null, toAddr: 'alice@example.com', subject: 'Old',
    date: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
  })]);
  const before = Date.now();
  assert.equal((await call(state, 'POST', '/drafts/1/send')).status, 201);

  const sent = state.messages[0];
  assert.ok(Date.parse(sent.date) >= before - 1000, `date was ${sent.date}`);
  assert.ok(sent.raw.includes(`Date: ${rfc1123ZOf(sent.date)}`),
    'and the RFC 5322 source agrees with it');
});

/** The Date: header form buildRawMessage writes, for the assertion above. */
function rfc1123ZOf(timestamp) {
  const d = new Date(timestamp);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${months[d.getUTCMonth()]} ` +
    `${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

test('a scheduled send keeps the date it was composed with', async () => {
  // The scheduler and /scheduled/{id}/send both UPDATE in place on the server,
  // so unlike the immediate path they must leave `date` alone. send_at has to
  // be in the future or the scheduler delivers it before the handler is reached.
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const scheduled = () => newState([message({
    id: 1, folderId: 5, raw: null, toAddr: 'alice@example.com',
    sendAt: future, date: '2026-01-01T00:00:00Z',
  })]);

  const sentByUser = scheduled();
  assert.equal((await call(sentByUser, 'POST', '/scheduled/1/send')).status, 200);
  assert.equal(sentByUser.messages[0].folderId, 2);
  assert.equal(sentByUser.messages[0].date, '2026-01-01T00:00:00Z');

  const sentByScheduler = scheduled();
  assert.equal(await runScheduler(sentByScheduler, Date.parse(future) + 1000), true);
  assert.equal(sentByScheduler.messages[0].folderId, 2);
  assert.equal(sentByScheduler.messages[0].date, '2026-01-01T00:00:00Z');
});

test('a rejected draft leaves nothing behind', async () => {
  // The server does the insert and the attachment copy in one transaction, so a
  // bad source_message_id must not leave a half-built draft in the store.
  const state = newState();
  const res = await call(state, 'POST', '/drafts', { subject: 'Forward', source_message_id: 99 });
  assert.equal(res.status, 400);
  assert.equal(state.messages.length, 0);
});

test('forwarding copies the source message attachments into the draft', async () => {
  const state = newState([message({ id: 1, hasAttachments: true })]);
  state.attachments.push({ id: 7, messageId: 1, filename: 'quote.txt', contentType: 'text/plain', size: 2 });
  globalThis.__demoBlobs.set(7, new TextEncoder().encode('hi').buffer);

  const res = await call(state, 'POST', '/drafts', { subject: 'Fwd: x', source_message_id: 1 });
  assert.equal(res.status, 201);
  const copied = state.attachments.filter((a) => a.messageId === res.body.id);
  assert.equal(copied.length, 1);
  assert.notEqual(copied[0].id, 7, 'the copy gets its own id');
  assert.equal(copied[0].filename, 'quote.txt');
  assert.equal(state.messages.find((m) => m.id === res.body.id).hasAttachments, true);
});

test('a draft with no recipient at all cannot be sent', async () => {
  const state = newState();
  const created = await call(state, 'POST', '/drafts', { subject: 'Nobody' });
  assert.equal((await call(state, 'POST', `/drafts/${created.body.id}/send`)).status, 400);
});

test('identities: the first is the default, and the last cannot be deleted', async () => {
  const state = newState();
  assert.equal((await call(state, 'DELETE', '/identities/1')).status, 400);

  const second = await call(state, 'POST', '/identities', {
    name: 'Other', address: 'Other@Example.COM', is_default: true,
  });
  assert.equal(second.status, 201);
  assert.equal(second.body.address, 'other@example.com', 'the address is casefolded');
  assert.equal(state.identities.find((i) => i.id === 1).isDefault, false, 'the old default stepped down');

  const dup = await call(state, 'POST', '/identities', { name: 'Dup', address: 'other@example.com' });
  assert.equal(dup.status, 409);
  assert.equal((await call(state, 'POST', '/identities', { name: 'Bad', address: 'A <a@b.example>' })).status, 400);
});

test('deleting the default identity promotes the next one and clears its drafts', async () => {
  const state = newState([message({ id: 1, folderId: 3, identityId: 1, fromAddr: 'demo@example.com' })]);
  await call(state, 'POST', '/identities', { name: 'Other', address: 'other@example.com' });
  assert.equal((await call(state, 'DELETE', '/identities/1')).status, 204);
  assert.equal(state.identities[0].isDefault, true);
  assert.equal(state.messages[0].identityId, null);
  assert.equal(state.messages[0].fromAddr, '');
});

test('contacts sort named first and filter on either field', async () => {
  const state = newState();
  await call(state, 'POST', '/contacts', { address: 'zoe@example.com', name: 'Zoe' });
  await call(state, 'POST', '/contacts', { address: 'anon@example.com' });
  await call(state, 'POST', '/contacts', { address: 'amy@example.com', name: 'Amy' });

  const all = await call(state, 'GET', '/contacts');
  assert.deepEqual(all.body.items.map((c) => c.address),
    ['amy@example.com', 'zoe@example.com', 'anon@example.com']);

  const byName = await call(state, 'GET', '/contacts?q=zo');
  assert.deepEqual(byName.body.items.map((c) => c.address), ['zoe@example.com']);
  const byAddress = await call(state, 'GET', '/contacts?q=anon');
  assert.deepEqual(byAddress.body.items.map((c) => c.address), ['anon@example.com']);
});

test('a move filter may only target Inbox, Trash, Junk or a user folder', async () => {
  const state = newState();
  for (const folderId of [2, 3, 5, 6]) {
    const res = await call(state, 'POST', '/filters', {
      action: 'move', folder_id: folderId, match_from: 'a@b',
    });
    assert.equal(res.status, 400, `folder ${folderId} must be rejected`);
  }
  assert.equal((await call(state, 'POST', '/filters', { action: 'move', match_from: 'a@b' })).status, 400,
    'move without a folder is rejected too');
  assert.equal((await call(state, 'POST', '/filters', { action: 'trash', match_from: 'a@b' })).status, 201);
  assert.equal((await call(state, 'POST', '/filters', { action: 'trash' })).status, 400,
    'a filter that matches nothing is rejected');
});

test('the spam filter settings round-trip and are validated', async () => {
  const state = newState();
  const res = await call(state, 'PUT', '/spam-filter', {
    enabled: true, score_header: 'X-Spam-Score', score_threshold: 4.5, trusted_checker_host: 'checker',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await (await call(state, 'GET', '/spam-filter')).body, {
    enabled: true, score_header: 'X-Spam-Score', score_threshold: 4.5, trusted_checker_host: 'checker',
  });
  assert.equal((await call(state, 'PUT', '/spam-filter', {
    enabled: true, score_header: 'X', score_threshold: 5, trusted_checker_host: 'invalid host',
  })).status, 400);
  assert.equal((await call(state, 'PUT', '/spam-filter', {
    enabled: true, score_header: '', score_threshold: 1,
  })).status, 400);
  assert.equal((await call(state, 'PUT', '/spam-filter', {
    enabled: true, score_header: 'X', score_threshold: -1,
  })).status, 400);
});

test('an unknown route is a 404 in the API error shape', async () => {
  const res = await call(newState(), 'GET', '/nonexistent');
  assert.equal(res.status, 404);
  assert.equal(typeof res.body.error, 'string');
});


test('demo message authentication stays unknown without scanner evidence', async () => {
  const state = newState();
  state.messages = [message({ id: 1 })];
  state.spamFilter.trustedCheckerHost = 'checker';
  const res = await call(state, 'GET', '/messages/1');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.sender_authentication, { dmarc: 'unknown', dkim_aligned: false, spf: 'unknown' });
});

// Read-time warning parity, including the page's real document parser. The
// service-worker/page MessageChannel transport is checked in a browser.
test('demo exposes the seven warning kinds of a well-formed sender and stable document link details', async () => {
  const state = newState([message({ id: 1, fromAddr: '"boss@company.org" <user@pаypal.com>',
    senderAuthentication: { dmarc: 'fail', dkim_aligned: false, spf: 'fail' },
    replyToAddr: 'x@evil.org', bodyHtml: '<a>skip</a><!-- <a>fake</a> --><a href="https://evil.org?a=1&amp;b=2">https://<b>paypal.com</b></a>' })]);
  state.identities[0].address = 'own@paypal.com';
  state.attachments.push({ id: 1, messageId: 1, filename: 'invoice.pdf.exe', contentType: 'application/octet-stream', size: 1 });
  const { status, body } = await call(state, 'GET', '/messages/1');
  assert.equal(status, 200);
  assert.deepEqual(body.warnings.map(w => w.kind), ['auth_fail', 'display_name_address', 'lookalike_domain', 'reply_to_mismatch', 'first_time_sender', 'deceptive_link', 'risky_attachment']);
  assert.deepEqual(body.warnings[0].failed_checks, ['dmarc', 'dkim_alignment', 'spf']);
  assert.equal(body.warnings[2].domain, 'pаypal.com');
  assert.equal(body.warnings[2].punycode, 'xn--pypal-4ve.com');
  assert.equal(body.warnings[2].resembles, 'paypal.com');
  assert.equal(body.warnings[5].link_index, 1);
  assert.equal(body.warnings[5].text, 'https://paypal.com');
  assert.equal(body.warnings[5].href, 'https://evil.org?a=1&b=2');
});

test('demo flags a sender that is not exactly one mailbox, like Go', async () => {
  for (const fromAddr of ['', 'Bank Security', '"ceo@bank.com" <x y@attacker.example>', 'x@evil.com, Bank <ceo@bank.com>',
    '"ceo@bank.com" <x..y@evil.com>', 'x@evil..com', '.x@evil.com', 'x.@evil.com', 'x@.evil.com', 'x@evil.com.']) {
    const state = newState([message({ id: 1, fromAddr, senderAuthentication: { dmarc: 'pass', dkim_aligned: true, spf: 'pass' } })]);
    state.identities[0].address = 'x@evil.com';
    assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings.map(w => w.kind), ['malformed_sender'], fromAddr);
  }
});

test('demo flags a format character in the sender address, like Go', async () => {
  for (const fromAddr of ['PayPal <\u202Emoc.lapyap@ecivres>', 'service\u200B@paypal.com']) {
    const state = newState([message({ id: 1, fromAddr })]);
    assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings.map(w => w.kind), ['malformed_sender', 'first_time_sender'], fromAddr);
  }
});

test('demo sent history is independent of contacts and survives sent-message deletion', async () => {
  const state = newState([message({ id: 1, fromAddr: 'Straße@example.org' })]);
  state.contacts.push({ id: 1, address: 'strasse@example.org', name: 'Known contact' });
  assert.equal((await call(state, 'GET', '/messages/1')).body.warnings[0].kind, 'first_time_sender');
  const sent = await call(state, 'POST', '/messages/send', { to_addr: 'other@example.org', bcc_addr: 'STRASSE@example.org', subject: 'Hello', body_text: 'Hi' });
  assert.equal(sent.status, 201);
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  state.messages = state.messages.filter(m => m.id !== sent.body.id);
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
});

test('demo treats registrable-domain subdomains, ordinary link text and IDNs like Go', async () => {
  const state = newState([message({ id: 1, fromAddr: 'a@mail.example.co.uk', replyToAddr: 'b@reply.example.co.uk',
    bodyHtml: '<a href="https://login.example.co.uk">www.example.co.uk</a><a href="https://other.org">Read more</a>' })]);
  state.sentTo = ['a@mail.example.co.uk'];
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  state.messages[0].fromAddr = 'a@bücher.de'; state.messages[0].replyToAddr = ''; state.messages[0].bodyHtml = '';
  state.sentTo.push('a@bücher.de');
  const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].kind, 'lookalike_domain');
  assert.equal(warnings[0].domain, 'bücher.de');
  assert.equal(warnings[0].resembles, undefined);
});

// Mirrors TestCompatibilityCharacterSenderDomain: compatibility characters map
// to plain ASCII under IDNA, and must neither hide the IDN nor fold onto the
// address they imitate.
test('demo flags sender domains written with compatibility characters like Go', async () => {
  for (const [from, domain, resembles] of [
    ['bob@ban\u212A.com', 'ban\u212A.com', 'bank.com'],
    ['ceo@bu\u017Fine\u017F\u017F.com', 'bu\u017Fine\u017F\u017F.com', 'business.com'],
    ['bob@ｂａｎｋ.com', 'ｂａｎｋ.com', 'bank.com'],
    ['bob@\u{1D41B}\u{1D41A}\u{1D427}\u{1D424}.com', '\u{1D41B}\u{1D41A}\u{1D427}\u{1D424}.com', 'bank.com'],
  ]) {
    const state = newState([message({ id: 1, fromAddr: `Bob <${from}>` })]);
    state.sentTo = ['bob@bank.com', 'ceo@business.com'];
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    assert.deepEqual(warnings.map(w => w.kind), ['lookalike_domain', 'first_time_sender'], from);
    assert.equal(warnings[0].domain, domain);
    assert.equal(warnings[0].punycode, resembles);
    assert.equal(warnings[0].resembles, resembles);
  }
});

test('demo exempts outgoing and own authenticated mail and revokes evidence on checker changes', async () => {
  for (const folderId of [2, 3, 5]) {
    const state = newState([message({ id: 1, folderId })]);
    assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  }
  const state = newState([message({ id: 1, fromAddr: 'demo@example.com', senderAuthentication: { dmarc: 'pass', dkim_aligned: true, spf: 'pass' } })]);
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  const changed = await call(state, 'PUT', '/spam-filter', { enabled: false, score_header: 'X-Spam-Score', score_threshold: 5, trusted_checker_host: 'new-checker' });
  assert.equal(changed.status, 200);
  assert.equal((await call(state, 'GET', '/messages/1')).body.warnings[0].kind, 'first_time_sender');
});

test('demo link analysis reports overflow, disables unchecked links, and recognizes IP/punycode hrefs', async () => {
  const state = newState([message({ id: 1, bodyHtml: '<a href="https://[2001:db8::1]">click</a><a href="https://xn--bcher-kva.de">click</a>' })]);
  const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
  assert.equal(warnings.filter(w => w.kind === 'deceptive_link').length, 2);
  assert.equal(warnings.find(w => w.punycode)?.domain, 'bücher.de');
  const links = phishingLinks('<a href="https://evil.org">example.com</a>'.repeat(1001));
  assert.equal(links.length, 1001);
  assert.equal(links[1000].Index, 1000);
  const bodyHtml = '<a href="https://a.example/"></a>'.repeat(1000)
    + '<a href="https://evil.example/login">paypal.com</a>';
  const overflow = newState([message({ id: 1, bodyHtml })]);
  const detail = (await call(overflow, 'GET', '/messages/1')).body;
  assert.ok(detail.warnings.some(w => w.kind === 'too_many_links'));
  const served = await call(overflow, 'GET', '/messages/1/body');
  assert.ok(!served.body.includes('#/link/1/1000'));
  assert.ok(!served.body.includes('href="https://evil.example/login"'));
});


test('demo page parses worker RPC links in an inert document', async () => {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousStorage = globalThis.sessionStorage;
  let listener;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: {
    controller: {}, register: async () => ({}),
    addEventListener: (name, fn) => { if (name === 'message') listener = fn; },
  } } });
  globalThis.sessionStorage = dom.window.sessionStorage;
  try {
    const { startDemoBackend } = await import('../static/demo-client.js');
    await startDemoBackend();
    let response;
    listener({ data: { type: 'mymail-demo:parse-links', body: '<a>skip</a><a href="https://evil.org">example.<b>com</b></a>' }, ports: [{ postMessage: data => { response = data; } }] });
    assert.deepEqual(response, [{ Index: 0, Text: 'skip', Href: '' }, { Index: 1, Text: 'example.com', Href: 'https://evil.org' }]);
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else delete globalThis.navigator;
    globalThis.sessionStorage = previousStorage;
  }
});

test('demo worker requests link parsing over a real MessageChannel', async () => {
  const source = readFileSync(path.resolve(__dirname, '../static/demo-sw.js'), 'utf8');
  let hasClient = true;
  const context = vm.createContext({
    importScripts: () => {}, MessageChannel, setTimeout, clearTimeout,
    self: { addEventListener: () => {}, clients: { matchAll: async () => hasClient ? [{ postMessage: (_request, ports) => { ports[0].close(); } }, {
      postMessage: (request, ports) => { assert.equal(request.type, 'mymail-demo:parse-links'); ports[0].postMessage(phishingLinks(request.body)); ports[0].close(); },
    }] : [] } },
  });
  vm.runInContext(source, context);
  const parse = vm.runInContext('parseDemoLinks', context);
  const result = await parse('<a href="https://evil.org">example.com</a>');
  assert.equal(result[0].Index, 0);
  assert.equal(result[0].Text, 'example.com');
  hasClient = false;
  await assert.rejects(parse('<a>test</a>'), /no demo page/);
});

test('demo checks every Reply-To mailbox and only actual punycode labels', async () => {
  const state = newState([message({ id: 1, fromAddr: 'a@example.com', replyToAddr: 'b@mail.example.com, thief@evil.org', bodyHtml: '<a href="https://prefix-xn--ordinary.com">click</a>' })]);
  state.sentTo = ['a@example.com'];
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, [{ kind: 'reply_to_mismatch', address: 'thief@evil.org' }]);
});

test('demo warns on double extensions and active document content types', () => {
  const { demoAttachmentRisk } = vm.runInThisContext('({ demoAttachmentRisk })');
  for (const name of ['invoice.exe.pdf', 'report.final.pdf', 'archive.tar.gz']) assert.equal(demoAttachmentRisk(name, 'application/octet-stream'), 'double_extension');
  assert.equal(demoAttachmentRisk('download', 'text/html; charset=utf-8'), 'executable_content_type');
  assert.equal(demoAttachmentRisk('macro.docm', 'application/octet-stream'), 'executable_extension');
});

test('demo matches Go for numeric IP URLs and non-URL filename/version text', async () => {
  for (const href of ['http://3232235777/', 'http://0x7f.1/', 'http://127.1/', 'http://0177.0.0.1/']) {
    const state = newState([message({ id: 1, bodyHtml: `<a href="${href}">click</a>` })]); state.sentTo = ['alice@example.com'];
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    assert.equal(warnings.length, 1); assert.equal(warnings[0].kind, 'deceptive_link');
  }
  for (const text of ['report.pdf', 'v1.2', '3.14']) {
    const state = newState([message({ id: 1, bodyHtml: `<a href="https://example.com">${text}</a>` })]); state.sentTo = ['alice@example.com'];
    assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  }
  for (const fromAddr of ['"St.John Smith" <john@example.com>', '"Example.com Support" <noreply@mail.example.com>']) {
    const state = newState([message({ id: 1, fromAddr })]); state.sentTo = [firstAddress(fromAddr).address];
    assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  }
});

test('demo checks registrable skeletons and Windows attachment suffixes', async () => {
  const state = newState([message({ id: 1, fromAddr: 'user@paypa1.com' })]); state.sentTo = ['user@paypa1.com', 'bob@mail.paypal.com'];
  // Exact correspondence suppresses a resemblance claim for this known domain.
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings, []);
  state.sentTo = ['bob@mail.paypal.com'];
  const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
  assert.equal(warnings[0].resembles, 'paypal.com');
  const { demoAttachmentRisk } = vm.runInThisContext('({ demoAttachmentRisk })');
  assert.equal(demoAttachmentRisk('invoice.exe.', 'application/octet-stream'), 'executable_extension');
});

test('demo and Go recognize bare domains under wildcard-only ICANN suffixes', async () => {
  for (const text of ['mybank.com.kh', 'bank.com.np', 'account.bank.ck']) {
    const state = newState([message({ id: 1, bodyHtml: `<a href="https://evil.org">${text}</a>` })]); state.sentTo = ['alice@example.com'];
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    assert.equal(warnings.length, 1, text); assert.equal(warnings[0].kind, 'deceptive_link', text);
  }
});

test('demo served bodies wrap only deceptive links without changing stored HTML', async () => {
  const original = '<a>skip</a><a href="https://example.com">example.com</a><a href="https://evil.org/path" target="_blank" rel="noopener noreferrer">example.com</a>';
  const state = newState();
  globalThis.__demoState = state;
  // Use the existing message factory so all detail/scheduler fields are valid.
  const msg = message({ id: 42, folderId: 1, bodyHtml: original });
  state.messages.push(msg);
  const response = await handleApiRequest('/messages/42/body', new Request('https://demo.example/api/v1/messages/42/body'));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /#\/link\/42\/2/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.equal(msg.bodyHtml, original);
});

test('explicit contacts promote, preserve trust, and suppress only first-time warnings', async () => {
  const state = newState([message({ id: 1, fromAddr: 'friend@example.org',
    senderAuthentication: { dmarc: 'fail', dkim_aligned: false, spf: 'unknown' } })]);
  state.contacts.push({ id: 1, address: 'friend@example.org', name: 'Collected' });
  state.nextContactId = 2;
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings.map(w => w.kind), ['auth_fail', 'first_time_sender']);
  const promoted = await call(state, 'POST', '/contacts', { address: 'FRIEND@example.org', name: '' });
  assert.equal(promoted.status, 201);
  assert.equal(promoted.body.id, 1);
  assert.equal(promoted.body.name, 'Collected');
  assert.equal(promoted.body.explicit, true);
  assert.equal((await call(state, 'POST', '/contacts', { address: 'friend@example.org' })).status, 409);
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings.map(w => w.kind), ['auth_fail']);
  await call(state, 'DELETE', '/contacts/1');
  state.contacts.push({ id: 2, address: 'friend@example.org', name: '' });
  const edited = await call(state, 'PUT', '/contacts/2', { address: 'friend@example.org', name: '' });
  assert.equal(edited.body.explicit, true);
  assert.deepEqual((await call(state, 'GET', '/messages/1')).body.warnings.map(w => w.kind), ['auth_fail']);
  state.messages[0].fromAddr = 'attacker@exarnple.org';
  assert.equal((await call(state, 'GET', '/messages/1')).body.warnings.find(w => w.kind === 'lookalike_domain').resembles, 'example.org');
});

test('demo automatic contact collection protects explicit names and provenance', () => {
  const upsert = vm.runInThisContext('upsertContact');
  const state = newState();
  upsert(state, 'AUTO@example.org', '');
  assert.equal(state.contacts[0].explicit ?? false, false);
  upsert(state, 'auto@example.org', 'Collected name');
  assert.equal(state.contacts[0].name, 'Collected name');
  state.contacts[0].name = '';
  state.contacts[0].explicit = true;
  upsert(state, 'auto@example.org', 'Receipt name');
  assert.equal(state.contacts[0].explicit, true);
  assert.equal(state.contacts[0].name, '');
  state.contacts = [];
  upsert(state, 'auto@example.org', 'Recollected');
  assert.equal(state.contacts[0].explicit ?? false, false);
});

test('demo contact promotion applies a nonempty supplied name', async () => {
  const state = newState();
  state.contacts.push({ id: 1, address: 'friend@example.org', name: 'Collected' });
  const promoted = await call(state, 'POST', '/contacts', { address: 'FRIEND@example.org', name: 'Chosen' });
  assert.equal(promoted.status, 201);
  assert.equal(promoted.body.id, 1);
  assert.equal(promoted.body.explicit, true);
  assert.equal(promoted.body.name, 'Chosen');
});

test('demo replies delivered to Junk do not collect or update sender contacts', () => {
  const deliver = vm.runInThisContext('deliverDueReplies');
  for (const existing of [undefined, false, true]) {
    const state = newState([message({ id: 1, folderId: 2, fromAddr: 'demo@example.com',
      toAddr: 'Sender <sender@example.com>', subject: 'Hello' })]);
    state.filters.push({ id: 1, name: 'Junk replies', matchFrom: 'sender@example.com', matchTo: '', matchSubject: '', position: 0, action: 'move', folderId: 7, stop: true });
    state.pendingReplies.push({ sourceMessageId: 1, dueAt: 0 });
    if (existing !== undefined) state.contacts.push({ id: 1, address: 'sender@example.com', name: '', explicit: existing });
    assert.equal(deliver(state, Date.now()), true);
    assert.equal(state.messages.at(-1).folderId, 7);
    if (existing === undefined) assert.deepEqual(state.contacts, []);
    else {
      assert.equal(state.contacts.length, 1);
      assert.equal(state.contacts[0].name, '');
      assert.equal(state.contacts[0].explicit, existing);
    }
  }
});

test('self-send keeps Sent and received copies with the same Message-ID', async () => {
  const state = newState();
  const result = await call(state, 'POST', '/messages/send', {
    to_addr: 'demo@example.com', subject: 'To myself', body_text: 'Remember this',
  });
  assert.equal(result.status, 201);
  const sent = state.messages.find(m => m.id === result.body.id);
  const received = state.messages.find(m => m.folderId === 1);
  assert.ok(received);
  assert.notEqual(received.id, sent.id);
  assert.equal(received.messageId, sent.messageId);
  assert.equal(received.bodyText, sent.bodyText);
  assert.equal(received.read, false);
});

test('Bcc self-delivery hides Bcc and collects the sender contact', async () => {
  const state = newState();
  state.identities.push({ id: 2, name: 'Sender', address: 'sender@example.com',
    isDefault: false, position: 1, signature: '' });
  await call(state, 'POST', '/messages/send', {
    identity_id: 2, to_addr: 'other@example.com', bcc_addr: 'demo@example.com',
    subject: 'Private self-copy', body_text: 'Hello',
  });
  const received = state.messages.find(m => m.folderId === 1);
  assert.ok(received);
  assert.equal(received.bccAddr, '');
  assert.doesNotMatch(received.raw, /^Bcc:/m);
  assert.ok(state.contacts.some(c => c.address === 'sender@example.com'));
  assert.equal(received.createdAt, received.updatedAt);
});

test('scheduled self-delivery copies attachments and uses the delivery timestamp', async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const state = newState([message({
    id: 1, folderId: 5, identityId: 1, fromAddr: 'demo@example.com',
    toAddr: 'demo@example.com', sendAt: future, raw: null, hasAttachments: true,
  })]);
  state.attachments.push({ id: 1, messageId: 1, filename: 'note.txt', contentType: 'text/plain', size: 2 });
  state.nextAttachmentId = 2;
  const data = new TextEncoder().encode('hi').buffer;
  globalThis.__demoBlobs.set(1, data);
  const deliveredAt = Date.parse(future) + 1000;
  await runScheduler(state, deliveredAt);
  const sent = state.messages.find(m => m.folderId === 2);
  const received = state.messages.find(m => m.folderId === 1);
  assert.ok(received);
  assert.equal(received.messageId, sent.messageId);
  assert.equal(Date.parse(received.createdAt), Math.floor(deliveredAt / 1000) * 1000);
  assert.equal(received.date, received.createdAt);
  const attachment = state.attachments.find(a => a.messageId === received.id);
  assert.ok(attachment);
  assert.notEqual(attachment.id, 1);
  assert.equal(attachment.filename, 'note.txt');
  assert.deepEqual(globalThis.__demoBlobs.get(attachment.id), data);
  await call(state, 'DELETE', '/messages/1');
  assert.deepEqual(globalThis.__demoBlobs.get(attachment.id), data, 'received attachment survives deleting Sent');
});

test('subject fallback bounds Unicode subjects before stripping prefixes', async () => {
  for (const [subject, expected] of [
    ['😀'.repeat(500), 2],
    ['😀'.repeat(501), 1],
    ['the '.repeat(4000), 1],
    ['Re: '.repeat(1000) + 'hello', 1],
  ]) {
    const state = newState([
      message({ id: 1, messageId: 'a@x', subject }),
      message({ id: 2, messageId: 'b@x', subject }),
    ]);
    const res = await call(state, 'GET', '/messages/1/thread');
    assert.equal(res.body.items.length, expected);
  }
});

test('attachment risk matches normalized download names, including legacy rows', () => {
  const { demoAttachmentRisk, contentDisposition } = vm.runInThisContext('({ demoAttachmentRisk, contentDisposition })');
  for (const name of ['invoice.e\nxe', 'invoice.exe\0', 'invoice.exe"', 'invoice.e"xe', 'invoice.e\\xe', '=?utf-8?b?aW52b2ljZS5leGU=?=', 'invoice.e\u202exe', 'invoice.=?utf-8?q?ex?= =?utf-8?q?e?=']) {
    const header = contentDisposition(name);
    const saved = decodeURIComponent(header.split("UTF-8''")[1]);
    assert.equal(saved, 'invoice.exe');
    assert.equal(demoAttachmentRisk(name, 'application/octet-stream'), 'executable_extension');
    assert.equal(demoAttachmentRisk(saved, 'application/octet-stream'), 'executable_extension');
  }
});

 test('legacy filename decoder rejects malformed words like Go', () => {
   const { normalizeAttachmentName } = vm.runInThisContext('({ normalizeAttachmentName })');
   for (const name of ['=?utf-8?q?bad=xx?=', '=?utf-8?b?Z Xhl?=', '=?utf-8?b?ZXhlLg?=']) assert.equal(normalizeAttachmentName(name), name);
   assert.equal(normalizeAttachmentName('=?us-ascii?q?=FF?='), '\ufffd');
   assert.equal(normalizeAttachmentName('\0\u202e\\/"'), '');
 });

test('nested encoded filename words finish decoding before separator removal', () => {
  const { normalizeAttachmentName } = vm.runInThisContext('({ normalizeAttachmentName })');
  let name = 'invoice.exe';
  for (let i = 0; i < 10; i++) name = '=?utf-8?b?' + Buffer.from(name).toString('base64') + '?=';
  assert.equal(normalizeAttachmentName(name), 'invoice.exe');
});

// Mirrors the repository regression: ranking applies before the result limit.
test('contact search ranks exact addresses, saved contacts and sent history before inbound names', async () => {
  const state = newState();
  state.contacts = [
    { id: 1, address: 'bob@corp.com.evil.example', name: 'bob@corp.com', explicit: false },
    { id: 2, address: 'sent@example.com', name: 'bob@corp.com', explicit: false },
    { id: 3, address: 'bob@corp.com', name: 'Z Bob', explicit: true },
  ];
  state.sentTo = ['sent@example.com'];
  const ranked = await call(state, 'GET', '/contacts?q=BOB@CORP.COM&limit=1');
  assert.equal(ranked.body.total, 3);
  assert.deepEqual(ranked.body.items.map(c => c.address), ['bob@corp.com']);
  const prefix = await call(state, 'GET', '/contacts?q=bob');
  assert.deepEqual(prefix.body.items.map(c => c.id), [3, 2, 1]);
});

test('thread lookup prefers ordinary copies over colliding Junk or Trash mail', async () => {
  for (const folderId of [4, 7]) {
    const state = newState([
      message({ id: 1, messageId: 'collision@x', subject: 'Plant', folderId }),
      message({ id: 2, messageId: 'collision@x', subject: 'Genuine' }),
      message({ id: 3, messageId: 'reply@x', inReplyTo: 'collision@x', subject: 'Reply' }),
    ]);
    const res = await call(state, 'GET', '/messages/3/thread');
    assert.deepEqual(res.body.items.map((m) => m.id), [2, 3]);
  }
});

// Exercise the real fetch listener; Node cannot construct mode:navigate
// Requests, so only the browser-owned request fields are represented here.
test('demo worker refuses mutating API navigations before dispatch', async () => {
  let listener;
  const calls = [];
  const context = vm.createContext({
    importScripts: () => {}, URL, Response,
    handleApiRequest: (path, request) => { calls.push([path, request]); return Promise.resolve(new Response('ok')); },
    self: {
      registration: { scope: 'https://demo.example/mail/' },
      addEventListener: (name, fn) => { if (name === 'fetch') listener = fn; },
    },
  });
  vm.runInContext(readFileSync(path.resolve(__dirname, '../static/demo-sw.js'), 'utf8'), context);
  const dispatch = request => {
    let response;
    listener({ request, respondWith: value => { response = Promise.resolve(value); } });
    return response;
  };
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const contentType of ['text/plain', 'multipart/form-data', 'application/json']) {
      const response = await dispatch({ url: 'https://demo.example/mail/api/v1/contacts', method,
        mode: 'navigate', referrer: '', headers: new Headers({ 'Content-Type': contentType }) });
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('Content-Type'), 'application/json');
      assert.equal(typeof (await response.json()).error, 'string');
    }
  }
  assert.equal(calls.length, 0, 'rejected requests never reach storage or the scheduler');
  for (const method of ['GET', 'HEAD']) {
    assert.equal((await dispatch({ url: 'https://demo.example/mail/api/v1/contacts', method, mode: 'navigate' })).status, 200);
  }
  for (const contentType of ['application/json', 'multipart/form-data']) {
    assert.equal((await dispatch({ url: 'https://demo.example/mail/api/v1/drafts', method: 'POST',
      mode: 'cors', headers: new Headers({ 'Content-Type': contentType }) })).status, 200);
  }
  assert.equal(calls.length, 4);
  assert.equal(dispatch({ url: 'https://demo.example/mail/', method: 'POST', mode: 'navigate' }), undefined);
  assert.equal(dispatch({ url: 'https://other.example/mail/api/v1/contacts', method: 'POST', mode: 'navigate' }), undefined);
});

test('demo JSON endpoints require a JSON media type', async () => {
  const state = newState([]);
  globalThis.__demoState = state;
  for (const contentType of [null, 'text/plain', 'application/jsonp', 'application/x-www-form-urlencoded']) {
    const response = await handleApiRequest('/contacts', new Request('https://demo.example/api/v1/contacts', {
      method: 'POST', headers: contentType ? { 'Content-Type': contentType } : {},
      body: JSON.stringify({ address: 'attacker@evil.example', name: 'Attacker' }),
    }));
    assert.equal(response.status, 400);
  }
  assert.equal(state.contacts.length, 0);
  for (const contentType of ['application/json', 'Application/JSON; charset=utf-8']) {
    const response = await handleApiRequest('/contacts', new Request('https://demo.example/api/v1/contacts', {
      method: 'POST', headers: { 'Content-Type': contentType },
      body: JSON.stringify({ address: contentType === 'application/json' ? 'friend@example.com' : 'other@example.com', name: 'Friend' }),
    }));
    assert.equal(response.status, 201);
  }
});

test('sender filters ignore display names and enforce mailbox and domain boundaries', () => {
  for (const [fromAddr, matchFrom, want] of [
    ['Boss <boss@trusted.com>', 'BOSS@TRUSTED.COM', true],
    ['attacker@evil.com, boss@trusted.com', 'boss@trusted.com', false],
    ['boss@Key.com', 'boss@key.com', false],
    ['boss@İ.com', 'boss@i.com', false],
    ['"boss@trusted.com" <attacker@evil.com>', 'boss@trusted.com', false],
    ['boss@trusted.com.evil.com', 'boss@trusted.com', false],
    ['"boss@trusted.com"@evil.com', 'boss@trusted.com', false],
    ['user@sub.trusted.com', '@trusted.com', true],
    ['user@trusted.com.evil.com', 'trusted.com', false],
    ['user@nottrusted.com', 'trusted.com', false],
    ['Other <user@evil.com>', 'Other', false],
    ['"boss@trusted.com" <attacker x@evil.com>', 'boss@trusted.com', false],
  ]) {
    assert.equal(filterMatches({ ...INBOUND, fromAddr }, filter({ matchFrom })), want, fromAddr);
  }
});


test('body Fetch Metadata guard mirrors the server', async () => {
  const state = newState([message({ id: 1, bodyHtml: '<p>private body</p>' })]);
  for (const [site, dest, expected] of [
    ['same-origin', 'iframe', 200], ['same-origin', 'empty', 200],
    ['cross-site', 'document', 403], ['cross-site', 'iframe', 403],
    ['cross-site', 'empty', 403], ['same-origin', 'document', 403],
    ['same-site', 'document', 403], ['none', 'document', 403],
  ]) {
    for (const query of ['', '?external=1']) {
      const response = await call(state, 'GET', '/messages/1/body' + query, undefined,
        { 'Sec-Fetch-Site': site, 'Sec-Fetch-Dest': dest });
      assert.equal(response.status, expected, `${site} ${dest} ${query}`);
      if (expected === 403) assert.ok(!JSON.stringify(response.body).includes('private body'));
    }
  }
});

test('demo flags oversized link hosts before Unicode analysis', async () => {
  for (const host of ['a'.repeat(64) + '.com', ('a'.repeat(63) + '.').repeat(3) + 'b'.repeat(62), 'a'.repeat(10000) + '.com']) {
    const state = newState([message({ id: 1, bodyHtml: '<a href="https://' + host + '">click</a>' })]);
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    const lookalike = warnings.find(w => w.kind === 'lookalike_domain');
    assert.equal(lookalike?.domain, host);
    assert.equal(lookalike?.resembles, undefined);
    assert.equal(warnings.find(w => w.kind === 'deceptive_link')?.link_index, 0);
  }
});

test('demo bounds oversized header domains and preserves prose link text', async () => {
  const host = Array.from({ length: 30000 }, (_, i) => String.fromCodePoint(0x4e00 + i % 20000)).join('') + '.com';
  for (const [fields, kind] of [
    [{ replyToAddr: 'y@' + host }, 'reply_to_mismatch'],
    [{ fromAddr: '"' + host + '" <x@example.com>' }, 'display_name_address'],
    [{ fromAddr: 'x@' + host, replyToAddr: 'y@example.com' }, 'lookalike_domain'],
  ]) {
    const state = newState([message({ id: 1, ...fields })]);
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    assert.ok(warnings.some(w => w.kind === kind), kind);
  }
  for (const text of ['A'.repeat(70), 'Quarterly_Report_2026_Final_Version_Approved_by_Board_of_Directors.pdf']) {
    const state = newState([message({ id: 1, bodyHtml: '<a href="https://example.com/doc">' + text + '</a>' })]);
    const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
    assert.ok(!warnings.some(w => w.kind === 'deceptive_link'), text);
  }
});

test('demo oversized Unicode hosts retain raw spelling and deduplicate case', async () => {
  const host = 'É'.repeat(1000) + '.COM';
  const state = newState([message({ id: 1, bodyHtml: '<a href="https://' + host + '">click</a><a href="https://' + host.toLowerCase() + '">click</a>' })]);
  const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
  const lookalikes = warnings.filter(w => w.kind === 'lookalike_domain');
  assert.equal(lookalikes.length, 1);
  assert.equal(lookalikes[0].domain, host.toLowerCase());
});

test('demo normalizes visible domain claims before link and display-name checks', async () => {
  const claims = ['paypal.com'];
  for (const c of ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202c', '\u2066', '\u061c', '\u180e', '\ufeff', '\u2060', '\u00ad']) {
    claims.push('paypal.com' + c, 'pay' + c + 'pal.com', c + 'paypal.com');
  }
  for (const c of ['\u3002', '\uff0e', '\uff61', '\u2024', '\ufe52']) claims.push('paypal' + c + 'com');
  for (const claim of claims) {
    for (const text of [claim, 'https://' + claim + '/login']) {
      const state = newState([message({ id: 1, fromAddr: 'x@evil.example',
        bodyHtml: '<a href="https://evil.example/login">' + text + '</a>' })]);
      const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
      const deceptive = warnings.find(w => w.kind === 'deceptive_link');
      assert.ok(deceptive, JSON.stringify(text));
      assert.equal(deceptive.text, text);
      assert.equal(deceptive.href, 'https://evil.example/login');
      state.messages[0].bodyHtml = '<a href="https://login.paypal.com">' + text + '</a>';
      assert.ok(!(await call(state, 'GET', '/messages/1')).body.warnings.some(w => w.kind === 'deceptive_link'));
    }
    for (const domain of ['evil.example', 'paypal.com']) {
      const state = newState([message({ id: 1, fromAddr: '"' + claim + ' Support" <x@' + domain + '>' })]);
      const warnings = (await call(state, 'GET', '/messages/1')).body.warnings;
      assert.equal(warnings.some(w => w.kind === 'display_name_address'), domain === 'evil.example', JSON.stringify(claim));
    }
  }
});

test('thread reference budget truncates safely without losing direct replies', async () => {
  const messages = [message({ id: 1, messageId: 'victim@x', subject: 'Budget' })];
  for (let i = 0; i < 40; i++) {
    messages.push(message({ id: i + 2, messageId: `child${i}@x`, inReplyTo: 'victim@x',
      references: Array.from({ length: 998 }, (_, j) => `junk${i}-${j}@x`).join('\n') }));
  }
  const res = await call(newState(messages), 'GET', '/messages/1/thread');
  assert.equal(res.status, 200);
  assert.equal(res.body.items.length, 41);
  assert.equal(res.body.truncated, true);
});

test('write request size limits match the server contract', async () => {
  const state = newState();
  for (const [field, value] of [
    ['body_text', 'a'.repeat(8388609)], ['body_html', 'a'.repeat(8388609)],
    ['in_reply_to', 'a'.repeat(999)], ['references', Array(1001).fill('id')],
    ['references', ['a'.repeat(999)]],
  ]) {
    assert.equal((await call(state, 'POST', '/drafts', { [field]: value })).status, 400, field);
  }
  for (const [field, value] of [['name', 'a'.repeat(201)], ['address', 'a'.repeat(255)]]) {
    assert.equal((await call(state, 'POST', '/identities', {
      name: 'Test', address: 'test@example.com', [field]: value,
    })).status, 400, field);
  }
  for (const path of ['/folders/reorder', '/filters/reorder', '/identities/reorder']) {
    assert.equal((await call(state, 'PATCH', path, { ids: Array(1001).fill(1) })).status, 400);
  }
});

test('demo multipart routes reject more than 100 attachments', async () => {
  for (const [method, path] of [
    ['POST', '/messages/send-with-attachments'], ['POST', '/drafts-with-attachments'],
    ['PUT', '/drafts-with-attachments/123'],
  ]) {
    globalThis.__demoState = newState();
    const form = new FormData();
    form.append('message', JSON.stringify({ to_addr: 'test@example.com' }));
    for (let i = 0; i < 101; i++) form.append('attachments', new Blob(['test']), 'test.txt');
    const response = await handleApiRequest(path, new Request(`https://demo.example/api/v1${path}`, {
      method, body: form,
    }));
    assert.equal(response.status, 400, path);
  }
});

// Checks output parity for the Go regression payload. jsdom's template parser
// does not model host-document quirks mode, so this cannot detect removal of the
// helper's explicit standards-mode document ownership. The real demo host page
// already has a doctype; that ownership is defensive hardening.
test('demo link analysis and rewriting match standards-mode message output', () => {
  const body = '<a>skip</a><p><a href="https://evil.example/">paypal.com<table><tr><td> more</td></tr></table></a></p><a href="https://evil.example/next">example.com</a>';
  const links = phishingLinks(body);
  assert.deepEqual(links.map(l => [l.Index, l.Text]), [[0, 'skip'], [1, 'paypal.com'], [2, 'example.com']]);
  const result = rewritePhishingLinks(body, 42, [1, 2], '/');
  const rendered = new JSDOM('<!DOCTYPE html>' + result).window.document;
  assert.equal(rendered.compatMode, 'CSS1Compat');
  assert.deepEqual(Array.from(rendered.querySelectorAll('a'), a => [a.textContent, a.getAttribute('href')]),
    [['skip', null], ['paypal.com', '/#/link/42/1'], ['example.com', '/#/link/42/2']]);
});

// Blocked senders mirror the API and Phase 1 delivery, with user filters applied afterwards.
test('blocked senders API validates, preserves duplicates and supports literal search and delete', async () => {
  const state = newState();
  const first = await call(state, 'POST', '/blocked-senders', { address: 'ALICE@example.com' });
  assert.equal(first.status, 201);
  assert.equal(first.body.address, 'alice@example.com');
  assert.equal(first.body.source_message_id, null);
  const again = await call(state, 'POST', '/blocked-senders', { address: 'alice@example.com' });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, first.body);
  for (const address of ['not email', 'Name <a@example.com>', 'demo@example.com', 'x'.repeat(255) + '@example.com']) {
    assert.equal((await call(state, 'POST', '/blocked-senders', { address })).status, 400, address);
  }
  assert.equal((await call(state, 'GET', '/blocked-senders?q=ALICE')).body.total, 1);
  assert.equal((await call(state, 'GET', '/blocked-senders?q=%25')).body.total, 0);
  assert.equal((await call(state, 'GET', '/blocked-senders?q=' + 'a'.repeat(501))).status, 400);
  assert.equal((await call(state, 'DELETE', `/blocked-senders/${first.body.id}`)).status, 204);
  assert.equal((await call(state, 'DELETE', `/blocked-senders/${first.body.id}`)).status, 404);
});

test('mark junk blocks and not junk unblocks, without moving other messages', async () => {
  const state = newState([message({ id: 1, fromAddr: 'Alice <ALICE@example.com>' }), message({ id: 2 })]);
  const junk = await call(state, 'POST', '/messages/1/mark-junk');
  assert.equal(junk.status, 200);
  assert.equal(junk.body.blocked_sender, 'alice@example.com');
  assert.equal(state.messages[1].folderId, 1);
  assert.equal(state.blockedSenders[0].source_message_id, 1);
  const undo = await call(state, 'POST', '/messages/1/mark-not-junk');
  assert.equal(undo.body.blocked_sender, 'alice@example.com');
  assert.deepEqual(state.blockedSenders, []);
});

test('junk actions skip own and ambiguous senders, and generic moves do not block', async () => {
  for (const fromAddr of ['demo@example.com', 'alice@example.com, other@example.com', 'not email']) {
    const state = newState([message({ id: 1, fromAddr })]);
    const result = await call(state, 'POST', '/messages/1/mark-junk');
    assert.equal(result.status, 200);
    assert.equal(result.body.blocked_sender, undefined);
    assert.deepEqual(state.blockedSenders, []);
  }
  const state = newState([message({ id: 1 })]);
  assert.equal((await call(state, 'POST', '/messages/move', { ids: [1], folder_id: 7 })).status, 200);
  assert.deepEqual(state.blockedSenders, []);
});

test('blocked auto-replies go to Junk before filters, skip contacts, and unblock restores Inbox', async () => {
  for (const action of ['', 'move', 'drop']) {
    const source = message({ id: 1, folderId: 2, fromAddr: 'demo@example.com', toAddr: 'alice@example.com' });
    const state = newState([source]);
    await call(state, 'POST', '/blocked-senders', { address: 'ALICE@example.com' });
    if (action) state.filters = [{ id: 1, matchFrom: 'alice@example.com', matchTo: '', matchSubject: '', action, folderId: 1, stop: true }];
    state.pendingReplies = [{ sourceMessageId: 1, dueAt: Date.now() - 1000 }];
    await call(state, 'GET', '/folders');
    if (action === 'drop') { assert.equal(state.messages.length, 1); continue; }
    const reply = state.messages[1];
    assert.equal(reply.folderId, action === 'move' ? 1 : 7);
    if (action === '') {
      assert.equal(state.contacts.length, 0);
      await call(state, 'POST', `/messages/${reply.id}/mark-not-junk`);
      state.pendingReplies = [{ sourceMessageId: 1, dueAt: Date.now() - 1000 }];
      await call(state, 'GET', '/folders');
      assert.equal(state.messages[2].folderId, 1);
    }
  }
});

test('own identities use Unicode identity equivalence and identity changes remove existing blocks', async () => {
  const state = newState([message({ id: 1, folderId: 2, fromAddr: 'Me <ME@EXÄMPLE.SE>' })]);
  assert.equal((await call(state, 'POST', '/identities', { address: 'me@exämple.se' })).status, 201);
  assert.equal((await call(state, 'POST', '/blocked-senders', { address: 'ME@EXÄMPLE.SE' })).status, 400);
  const junk = await call(state, 'POST', '/messages/1/mark-junk');
  assert.equal(junk.status, 200);
  assert.equal(junk.body.blocked_sender, undefined);
  assert.equal(state.blockedSenders.length, 0);
  assert.equal((await call(state, 'POST', '/blocked-senders', { address: 'SECOND@EXÄMPLE.SE' })).status, 201);
  const second = await call(state, 'POST', '/identities', { address: 'second@exämple.se' });
  assert.equal(second.status, 201);
  assert.equal(state.blockedSenders.length, 0);
  assert.equal((await call(state, 'POST', '/blocked-senders', { address: 'THIRD@EXÄMPLE.SE' })).status, 201);
  assert.equal((await call(state, 'PUT', `/identities/${second.body.id}`, { address: 'third@exämple.se' })).status, 200);
  assert.equal(state.blockedSenders.length, 0);
});

// ---------------------------------------------------------------------------
// Browser renderers — parity with internal/handler/renderers.go against an
// empty registry (the demo has no renderers; spec/REQUIREMENTS.md § Demo Mode)
// ---------------------------------------------------------------------------

const REPORT_RAW = 'From: reports@example.com\r\nTo: me@example.com\r\nSubject: Report Domain\r\n\r\nbody';

test('GET /renderers is an empty registry', async () => {
  const res = await call(newState(), 'GET', '/renderers');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, []);
});

test('a use_renderer filter is rejected as unregistered; renderer_id needs that action', async () => {
  const state = newState();
  for (const body of [
    { match_from: 'a@b', action: 'use_renderer', renderer_id: 'dmarc' },
    { match_from: 'a@b', action: 'use_renderer' },
    { match_from: 'a@b', action: 'trash', renderer_id: 'dmarc' },
  ]) {
    assert.equal((await call(state, 'POST', '/filters', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(state.filters.length, 0);
  const ok = await call(state, 'POST', '/filters', { match_from: 'a@b', action: 'trash', renderer_id: null });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.renderer_id, null, 'filters report renderer_id');
});

test('message detail reports renderer_id and renderer_eligible', async () => {
  const state = newState([
    message({ id: 1, rendererId: 'gone' }),
    message({ id: 2, folderId: 3, raw: null }),
    message({ id: 3, folderId: 5 }),
    message({ id: 4, raw: null }),
    message({ id: 5, folderId: 4 }),
  ]);
  const detail = async (id) => (await call(state, 'GET', `/messages/${id}`)).body;
  assert.equal((await detail(1)).renderer_id, 'gone');
  assert.equal((await detail(1)).renderer_eligible, true);
  assert.equal((await detail(2)).renderer_id, null);
  for (const id of [2, 3, 4]) assert.equal((await detail(id)).renderer_eligible, false, `message ${id}`);
  assert.equal((await detail(5)).renderer_eligible, true, 'Trash is eligible');
});

test('PUT /messages/{id}/renderer rejects every identifier and clears on any message', async () => {
  const state = newState([message({ id: 1, rendererId: 'old' }), message({ id: 2, folderId: 3, raw: null, rendererId: 'old' })]);
  assert.equal((await call(state, 'PUT', '/messages/1/renderer', { renderer_id: 'dmarc' })).status, 400);
  assert.equal((await call(state, 'PUT', '/messages/1/renderer', {})).status, 400, 'renderer_id is required');
  assert.equal((await call(state, 'PUT', '/messages/99/renderer', { renderer_id: 'dmarc' })).status, 400,
    'registration is checked before existence, as on the server');
  assert.equal(state.messages[0].rendererId, 'old');
  const cleared = await call(state, 'PUT', '/messages/2/renderer', { renderer_id: null });
  assert.equal(cleared.status, 204, 'clearing ignores eligibility');
  assert.equal(cleared.body, null);
  assert.equal(state.messages[1].rendererId, null);
  assert.equal((await call(state, 'PUT', '/messages/99/renderer', { renderer_id: null })).status, 404);
});

test('reapply-renderers validates every message before changing any', async () => {
  const state = newState([
    message({ id: 1, rendererId: 'old', raw: REPORT_RAW }),
    message({ id: 2, folderId: 3, raw: null }),
    message({ id: 3, folderId: 5, raw: REPORT_RAW }),
    message({ id: 4, raw: 'not a header line\r\n\r\nbody' }),
  ]);
  const post = (ids) => call(state, 'POST', '/messages/reapply-renderers', { ids });
  for (const [ids, status] of [
    [[], 400], [['1'], 400], [[1, 99], 404], [[1, 2], 400], [[1, 3], 400], [[1, 4], 400],
    [Array(1001).fill(1), 400],
  ]) {
    assert.equal((await post(ids)).status, status, JSON.stringify(ids).slice(0, 40));
    assert.equal(state.messages[0].rendererId, 'old', 'a rejected request changes nothing');
  }
  const ok = await post(Array(1000).fill(1));
  assert.equal(ok.status, 204, 'duplicates count toward the cap but are evaluated once');
  assert.equal(state.messages[0].rendererId, null, 'no renderer filter clears the selection');
});

test('reapply-renderers applies only renderer actions, from the stored raw headers', async () => {
  // Filters can only gain a use_renderer action by import into the store; the
  // identifier is stored even though nothing is registered, as on the server.
  const state = newState([
    message({ id: 1, raw: REPORT_RAW, fromAddr: 'other@unrelated.example', subject: 'stored' }),
    message({ id: 2, raw: 'From: x@unrelated.example\r\nSubject: hi\r\n\r\nb', rendererId: 'old',
      fromAddr: 'reports@example.com', subject: 'Report Domain' }),
  ]);
  state.folders.push({ id: 100, name: 'Reports', slug: 'reports', position: 9, createdAt: '2026-01-01T00:00:00Z' });
  state.filters.push(
    filter({ id: 1, position: 0, matchFrom: 'example.com', action: 'move', folderId: 100, stop: false }),
    filter({ id: 2, position: 1, matchFrom: 'example.com', action: 'mark_read', stop: false }),
    filter({ id: 3, position: 2, matchSubject: 'report domain', action: 'use_renderer', rendererId: 'dmarc', stop: false }),
  );
  assert.equal((await call(state, 'POST', '/messages/reapply-renderers', { ids: [1, 2] })).status, 204);
  assert.equal(state.messages[0].rendererId, 'dmarc', 'matched on the raw From and Subject, not the columns');
  assert.equal(state.messages[1].rendererId, null);
  assert.equal(state.messages[0].folderId, 1, 'move is not executed');
  assert.equal(state.messages[0].read, false, 'mark_read is not executed');

  // A matching drop clears the selection, whatever its stop flag, and keeps the mail.
  state.filters.push(filter({ id: 4, position: 3, matchFrom: 'reports@example.com', action: 'drop', stop: false }));
  assert.equal((await call(state, 'POST', '/messages/reapply-renderers', { ids: [1] })).status, 204);
  assert.equal(state.messages[0].rendererId, null);
  assert.equal(state.messages.length, 2);

  // A stopping rule before the renderer rule is a boundary.
  state.filters.splice(3, 1);
  state.filters[1].stop = true;
  await call(state, 'POST', '/messages/reapply-renderers', { ids: [1] });
  assert.equal(state.messages[0].rendererId, null);
  state.filters[1].stop = false;
  await call(state, 'POST', '/messages/reapply-renderers', { ids: [1] });
  assert.equal(state.messages[0].rendererId, 'dmarc');

  // Several From fields match no sender criterion, as in lda.senderMatches.
  state.messages[0].raw = 'From: reports@example.com\r\nFrom: reports@example.com\r\nSubject: Report Domain\r\n\r\nb';
  state.filters[2].matchSubject = '';
  state.filters[2].matchFrom = 'reports@example.com';
  await call(state, 'POST', '/messages/reapply-renderers', { ids: [1] });
  assert.equal(state.messages[0].rendererId, null);
});

test('applyFilters reports the last matching renderer, and none for a drop', () => {
  const msg = { fromAddr: 'a@example.com', toAddr: '', ccAddr: '', subject: 's' };
  const r = (id, rendererId, stop = false) => filter({ id, action: 'use_renderer', rendererId, matchFrom: 'example.com', stop });
  assert.equal(applyFilters(msg, [r(1, 'one'), r(2, 'two')], new Set([1])).rendererId, 'two');
  assert.equal(applyFilters(msg, [r(1, 'one', true), r(2, 'two')], new Set([1])).rendererId, 'one');
  assert.equal(applyFilters(msg, [r(1, 'one'), filter({ id: 2, action: 'drop', matchFrom: 'example.com', stop: false })],
    new Set([1])).rendererId, undefined);
});
