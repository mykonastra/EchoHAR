import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHar } from '../src/analyze.mjs';
import { formatMarkdown, publicReport } from '../src/report.mjs';

const baseTime = Date.parse('2025-02-01T00:00:00Z');
function hit(ms, { url = 'https://api.example.test/feed', method = 'GET', headers = [], cookies = [],
  time = 20, status = 200, bytes = 100, extra = {} } = {}) {
  return {
    startedDateTime: new Date(baseTime + ms).toISOString(), time,
    request: { method, url, headers, cookies }, response: { status, _transferSize: bytes }, ...extra,
  };
}
function analyze(entries, options) {
  return analyzeHar({ log: { entries } }, options);
}
const pair = (name, value) => ({ name, value });

test('shareable reports retain tied-start bounds and distinguish missing evidence from a clean capture', () => {
  const tied = analyze([hit(0, { time: 0, bytes: 30 }), hit(0, { time: 50, bytes: 80 })]);
  const report = publicReport(tied);
  assert.ok(report.tiedStarts && report.ambiguousTransfer);
  assert.equal(report.groups[0].requests.filter(request => request.tiedStart).length, 2);
  const text = formatMarkdown(tied);
  assert.match(text, /at least 30 bytes/);
  assert.match(text, /0–1/);
  assert.match(formatMarkdown(analyze([hit(0, {method:'POST'})])), /insufficient evidence/);
});

test('totals report only repeats, known wire bytes and confirmed overlap', () => {
  const result = analyze([hit(0, { bytes: 9000, time: 100 }), hit(25, { time: 5, bytes: 0 }),
    hit(99, { time: -1, bytes: -1 }), hit(100, { bytes: 40, status: 304 })]);
  assert.deepEqual(result, {
    windowMs: 5000, totalEntries: 4, eligibleRequests: 4, skippedEntries: 0,
    routes: [{ method: 'GET', endpoint: 'https://api.example.test/feed', count: 4 }],
    groups: [{
      id: 'G01', method: 'GET', endpoint: 'https://api.example.test/feed', count: 4, repeatCount: 3,
      overlapCount: 2, unknownOverlapCount: 1, repeatBytes: 40, unknownByteCount: 1, cacheCount: 1, spanMs: 100,
      requests: [
        { offsetMs: 0, durationMs: 100, status: 200, bytes: 9000, cache: false },
        { offsetMs: 25, durationMs: 5, status: 200, bytes: 0, cache: false, overlap: true },
        { offsetMs: 99, durationMs: null, status: 200, bytes: null, cache: false, overlap: true },
        { offsetMs: 100, durationMs: 20, status: 304, bytes: 40, cache: true, overlapUnknown: true },
      ],
    }],
    repeatCount: 3, overlapCount: 2, unknownOverlapCount: 1, repeatBytes: 40, unknownByteCount: 1,
  });
});

test('chains by consecutive start gaps, splits independent bursts, ignores singletons', () => {
  const result = analyze([hit(2000), hit(0), hit(11), hit(391), hit(22), hit(400)], { windowMs: 11 });
  assert.deepEqual(result.groups.map(g => g.requests.map(r => r.offsetMs)), [[0, 11, 22], [0, 9]]);
  assert.equal(result.repeatCount, 3);
  assert.equal(result.eligibleRequests, 6);
});

test('query order and values participate in matching, credentials and page scope do too', () => {
  const options = [
    { url: 'https://alice:secret@api.example.test/feed?a=A&b=B' },
    { url: 'https://bob:secret@api.example.test/feed?a=A&b=B' },
    { url: 'https://alice:secret@api.example.test/feed?a=C&b=B' },
    { url: 'https://alice:secret@api.example.test/feed?b=B&a=A' },
    { method: 'HEAD' }, {}, { extra: { pageref: 'tab-one' } }, { extra: { pageref: 'tab-two' } },
  ];
  // Every call has a known page so this fixture isolates distinct private identities.
  const result = analyze(options.flatMap(opt => [0, 1].map(ms =>
    hit(ms, { ...opt, extra: { pageref: 'main', ...opt.extra } }))));
  assert.equal(result.groups.length, 8);
  assert.equal(result.repeatCount, 8);
  assert.equal(new Set(result.groups.map(g => g.id)).size, 8);
  assert.deepEqual([...new Set(result.groups.map(g => g.endpoint))], ['https://api.example.test/feed']);
  assert.doesNotMatch(JSON.stringify(result), /alice|bob|secret|tab-one|tab-two|a=A|b=B/);
});

test('normalizes URL origin and ignores fragments', () => {
  const result = analyze([hit(0, { url: 'https://API.example.test:443/feed#one' }),
    hit(1, { url: 'https://api.example.test/feed#two' })]);
  assert.equal(result.repeatCount, 1);
});

test('headers are insensitive to field order and case while preserving repeated values and credentials', () => {
  const baseHeaders = [pair('Accept', 'json'), pair('Authorization', 'secret-a'), pair('Accept', 'text')];
  const reversedFields = [pair('AUTHORIZATION', 'secret-a'), pair('accept', 'json'), pair('accept', 'text')];
  const reversedValues = [pair('accept', 'text'), pair('accept', 'json'), pair('authorization', 'secret-a')];
  const differentToken = [pair('Accept', 'json'), pair('Authorization', 'secret-b'), pair('Accept', 'text')];
  const entries = [baseHeaders, reversedFields, reversedValues, differentToken].map((headers, i) => hit(i, { headers }));
  const result = analyze(entries);
  assert.equal(result.repeatCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret|authorization|Accept/i);
  assert.equal(entries[1].request.headers[0].name, 'AUTHORIZATION');
});

test('cookie pairs preserve values and order without exposing them', () => {
  const session = pair('session', 'hunter-secret');
  const preference = pair('pref', 'dark');
  const result = analyze([[session, preference], [session, preference], [preference, session],
    [pair('session', 'another'), preference]].map((cookies, i) => hit(i, { cookies })));
  assert.equal(result.repeatCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /hunter|dark|session|another/);
});

test('invalid or ineligible records are skipped without discarding useful entries', () => {
  const base = hit(0);
  const invalid = [
    null, {}, hit(0, { method: 'POST' }), hit(0, { url: 'file:///secret' }), hit(0, { url: '/relative' }),
    hit(0, { headers: [[]] }), hit(0, { cookies: null }),
    { ...base, startedDateTime: 'today' }, { ...base, startedDateTime: '2025-02-01T00:00:00' },
    { ...base, request: { ...base.request, bodySize: 12 } },
    { ...base, request: { ...base.request, postData: { text: 'secret' } } },
    hit(0, { headers: [pair('Content-Length', '20')] }), hit(0, { headers: [pair('Transfer-Encoding', 'chunked')] }),
    hit(0, { extra: { pageref: {} } }),
  ];
  const result = analyze([...invalid, hit(0), hit(10)]);
  assert.equal(result.eligibleRequests, 2);
  assert.equal(result.skippedEntries, invalid.length);
  assert.equal(result.groups[0].count, 2);
});

test('unknown size stays unknown even if HAR contains body or content sizes', () => {
  const entry = hit(0, { bytes: null, time: -1 });
  const next = hit(100);
  next.response = { bodySize: 1000, headersSize: 100, content: { size: 5000 } };
  const result = analyze([entry, next]);
  assert.equal(result.repeatBytes, 0);
  assert.equal(result.unknownByteCount, 1);
  assert.equal(result.overlapCount, 0);
  assert.equal(result.groups[0].requests[1].status, null);
});

test('marks explicit disk/memory cache and revalidation, independent of transfer size', () => {
  const entries = [hit(0, { extra: { _fromCache: 'disk' } }), hit(1), hit(2), hit(3, { status: 304 }),
    hit(4, { bytes: 0 }), hit(5, { status: 0 })];
  entries[1].response._fromMemoryCache = true;
  entries[2].response._fetchedViaServiceWorker = true;
  const group = analyze(entries).groups[0];
  assert.equal(group.cacheCount, 3);
  assert.deepEqual(group.requests.map(r => r.cache), [true, true, false, true, false, false]);
  assert.equal(group.requests.at(-1).status, 0);
});

test('sorts by repeat bytes, repeat count and chronological first start', () => {
  const series = (path, bytes, starts) => starts.map(ms => hit(ms, { url: 'https://x.test/' + path, bytes }));
  const result = analyze([...series('late', 20, [9, 10]), ...series('early', 20, [1, 2]),
    ...series('more', 10, [4, 5, 6]), ...series('large', 99, [5, 6])]);
  assert.deepEqual(result.groups.map(g => g.endpoint.split('/').at(-1)), ['large', 'more', 'early', 'late']);
  assert.deepEqual(result.groups.map(g => g.id), ['G01', 'G02', 'G03', 'G04']);
});

test('empty captures, window 0, and malformed top-level inputs', () => {
  assert.deepEqual(analyze([]).groups, []);
  assert.equal(analyze([hit(1), hit(0), hit(0)], { windowMs: 0 }).repeatCount, 1);
  for (const windowMs of [NaN, -1, Infinity, 0.5, '100']) {
    assert.throws(() => analyze([], { windowMs }), /windowMs/);
  }
  for (const har of [null, {}, { log: {} }, { log: { entries: 'secret' } }]) {
    assert.throws(() => analyzeHar(har), /log\.entries/);
  }
});

test('local initiators contain only HTTP source path and one-based line, independent of matching', () => {
  const url = 'https://user:private-password@cdn.example.test/assets/cart.js?token=private-key#private-hash';
  const frames = [{ url: 'chrome-extension://private-extension/script', lineNumber: 0 },
    { url, lineNumber: 0, functionName: 'private-function' }];
  const direct = { type: 'script', stack: {callFrames: frames} };
  const asyncParent = { type: 'script', stack: {callFrames: [], parent: {
    callFrames: [{url: 'http://cdn.example.test:8080/app.js', lineNumber: 20}],
  }} };
  const parser = { type: 'parser', url: 'https://app.example.test/cart?user=private#private-anchor', lineNumber: 12 };
  const bareLocation = { type: 'parser', url, lineNumber: -1 };
  const entries = [direct, asyncParent, parser, bareLocation].map((_initiator, i) => hit(i, {extra: {_initiator}}));
  const result = analyze(entries);
  assert.equal(result.groups.length, 1);
  assert.equal(result.overlapCount, 3);
  assert.deepEqual(result.groups[0].requests.map(r => r.initiator), [
    'https://cdn.example.test/assets/cart.js:1', 'http://cdn.example.test:8080/app.js:21',
    'https://app.example.test/cart:13', 'https://cdn.example.test/assets/cart.js',
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|user|functionName|callFrames/);
});

test('omits missing, unsafe or excessively nested initiators without changing timing results', () => {
  let nested = {callFrames: [{url: 'https://x.test/a.js'}]};
  for (let i = 0; i < 15; i++) nested = {parent: nested};
  const initiators = [
    undefined, { type: 'script', stack: nested },
    { type: 'script', stack: { callFrames: [{url: 'data:text/plain,unsafe'}, {url: 'file:///private'},
      {url: 'blob:https://x.test/fake'}, {url: '/private'}, {url: 'https://x.test/' + 'a'.repeat(3000)}] }},
    { type: 'parser', url: 'javascript:secret()', lineNumber: 0 },
    { type: 'other', url: 'https://x.test/not-a-parser.js' },
  ];
  const entries = initiators.map((_initiator, i) => hit(i * 3, {extra: {_initiator}}));
  const control = initiators.map((_, i) => hit(i * 3));
  assert.deepEqual(analyze(entries), analyze(control));
});
