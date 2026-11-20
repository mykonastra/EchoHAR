import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHar } from '../src/analyze.mjs';
import { compareResults, publicComparison, formatComparisonMarkdown } from '../src/compare.mjs';

const trace = i => '00-1234567890abcdef1234567890abcdef-' + ('000000000000000' + i) + '-01';
const pair = (name, value) => ({ name, value });
function request(start, i, { headers = [], responseHeaders = [], cookies = [], url = 'https://api.example.test/items' } = {}) {
  return {
    startedDateTime: new Date(Date.UTC(2026, 10, 20) + start).toISOString(), time: 180,
    request: { method: 'GET', url, cookies, headers: [...headers, ...(i == null ? [] : [pair('TraceParent', trace(i))])] },
    response: { status: 200, _transferSize: 1000, headers: responseHeaders },
  };
}
const analyze = (entries, ignoreTraceparent = false) => analyzeHar({ log: { entries } }, { ignoreTraceparent });

test('strict mode detects splits and optional normalization groups only traceparent variants', () => {
  const calls = [request(0, 1), request(10, 2), request(20, 3)];
  const strict = analyze(calls);
  assert.equal(strict.repeatCount, 0);
  assert.equal(strict.traceSplit, true);
  const relaxed = analyze(calls, true);
  assert.equal(relaxed.ignoreTraceparent, true);
  assert.equal(relaxed.traceSplit, undefined);
  assert.deepEqual([relaxed.repeatCount, relaxed.overlapCount], [2, 2]);
  assert.equal(analyze([request(0, null), request(10, 2)]).traceSplit, true);
  assert.equal(analyze([request(0, 1), request(5001, 2)]).traceSplit, undefined);
  assert.equal(analyze([request(0, 1), request(10, 1)]).traceSplit, undefined);
  assert.throws(() => compareResults(strict, relaxed), /same traceparent/);
  const compared = compareResults(analyze(calls.slice(0, 1)), strict);
  assert.equal(publicComparison(compared).after.traceSplit, true);
  assert.match(formatComparisonMarkdown(compared), /Strict matching separated/);
  for (const result of [strict, relaxed, publicComparison(compared), formatComparisonMarkdown(compared)]) {
    assert.doesNotMatch(JSON.stringify(result), /1234567890abcdef/);
  }
});

test('normalization respects Vary traceparent and wildcard, including asymmetric or repeated Vary fields', () => {
  for (const value of ['trAceParEnt', '*', 'User-Agent, TraceParent']) {
    const opts = { responseHeaders: [pair('Vary', 'accept-encoding'), pair('vAry', value)] };
    for (const calls of [
      [request(0, 1, opts), request(10, 2, opts)],
      [request(0, 1, opts), request(10, 2)],
      [request(0, null, opts), request(10, 2)],
    ]) {
      assert.equal(analyze(calls).traceSplit, undefined);
      assert.equal(analyze(calls, true).repeatCount, 0);
    }
  }
  const accepts = { responseHeaders: [pair('Vary', 'Accept-Language')] };
  assert.equal(analyze([request(0, 1, accepts), request(10, 2, accepts)], true).repeatCount, 1);
});

test('normalization preserves authentication, cookies, range, other trace headers and URL query values', () => {
  const changes = [
    ...['Authorization', 'Cookie', 'Range', 'traceState', 'X-Request-Id'].map(name => ({ headers: [pair(name, 'new')] })),
    { cookies: [pair('session', 'session-b')] }, { url: 'https://api.example.test/items?q=private' },
  ];
  for (const change of changes) {
    const entries = [request(0, 1), request(10, 2, change)];
    assert.equal(analyze(entries).traceSplit, undefined);
    assert.equal(analyze(entries, true).repeatCount, 0);
  }
});

test('ignoring traceparent always preserves strict duplicates in a protected cohort', () => {
  for (const varyValue of ['traceparent', '*', 'not valid']) {
    const protectedResponse = {responseHeaders:[pair('vary', varyValue)]};
    for (const traceId of [null, 1]) {
      for (const calls of [
        [request(0, traceId, protectedResponse), request(1, traceId)],
        [request(0, traceId), request(1, traceId, protectedResponse)],
      ]) {
        assert.equal(analyze(calls).overlapCount, 1);
        assert.equal(analyze(calls, true).overlapCount, 1);
      }
    }
    const blocked = [request(0, 1), request(1, 2), request(2, 3, protectedResponse)];
    assert.equal(analyze(blocked, true).repeatCount, 0);
    assert.equal(analyze(blocked).traceSplit, undefined);
  }
});

test('moving a trace Vary signal between navigations cannot change cohort matching', () => {
  const records = () => [request(0,1),request(5,2),request(10,1),request(15,2)]
    .map((record,i) => ({...record,pageref: i < 2 ? 'page-a' : 'page-b'}));
  const left = records(), right = records();
  left[0].response.headers.push(pair('Vary','traceparent'));
  right[2].response.headers.push(pair('Vary','traceparent'));
  for (const har of [left,right]) {
    assert.equal(analyze(har,true).repeatCount,0);
    assert.equal(analyze(har).traceSplit,undefined);
  }
  assert.equal(compareResults(analyze(left,true),analyze(right,true)).coverage.sharedResources,2);
});
