import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHar } from '../src/analyze.mjs';
import { compareResults, formatComparisonMarkdown, publicComparison } from '../src/compare.mjs';

const origin = 'https://private-store.example';
function calls(path, starts, { duration = 80, bytes = 120, method = 'GET' } = {}) {
  return starts.map(ms => ({
    startedDateTime: new Date(Date.UTC(2026, 0, 1) + ms).toISOString(),
    time: duration,
    request: {
      method, url: origin + path, headers: [{ name: 'Authorization', value: 'hidden-header' }],
      cookies: [{ name: 'session', value: 'hidden-cookie' }],
    },
    response: { status: 200, _transferSize: bytes, content: { text: 'hidden-body' } },
    _initiator: { type: 'script', stack: { callFrames: [{ url: origin + '/hidden-script.js', lineNumber: 14 }] } },
  }));
}
const capture = (...series) => analyzeHar({ log: { entries: series.flat() } });

test('a route still observed once confirms zero repeats after the change', () => {
  const before = capture(calls('/feed', [0, 10, 20]), calls('/health', [90]));
  const after = capture(calls('/feed', [1]), calls('/health', [100]));
  const diff = compareResults(before, after);
  assert.deepEqual(diff.coverage, { beforeRoutes: 2, afterRoutes: 2, sharedRoutes: 2, sharedResources: 2 });
  assert.deepEqual(diff.counts, { reduced: 1, increased: 0, mixed: 0, unchanged: 0, baselineOnly: 0, candidateOnly: 0, coverageChanged: 0 });
  assert.deepEqual(diff.rows, [{
    id: 'R01', method: 'GET', endpoint: origin + '/feed', state: 'reduced',
    before: { requests: 3, repeatCount: 2, overlapCount: 2, repeatBytes: 240, unknownByteCount: 0 },
    after: { requests: 1, repeatCount: 0, overlapCount: 0, repeatBytes: 0, unknownByteCount: 0 },
    repeatDelta: -2, overlapDelta: -2, byteDelta: -240,
  }]);
});

test('one-sided routes include coverage but no directional or byte deltas', () => {
  const before = capture(calls('/feed', [0, 10]), calls('/health', [20]));
  const after = capture(calls('/feed', [0, 10], { method: 'HEAD' }), calls('/health', [50]), calls('/single', [20]));
  const diff = compareResults(before, after);
  assert.deepEqual(diff.coverage, { beforeRoutes: 2, afterRoutes: 3, sharedRoutes: 1, sharedResources: 1 });
  assert.equal(diff.counts.baselineOnly, 1);
  assert.equal(diff.counts.candidateOnly, 1);
  assert.equal(diff.counts.reduced + diff.counts.increased, 0);
  assert.deepEqual(diff.rows.map(r => [r.method, r.state, r.before.requests, r.after.requests]), [
    ['HEAD', 'candidate-only', 0, 2], ['GET', 'baseline-only', 2, 0],
  ]);
  assert.ok(diff.rows.every(r => r.repeatDelta === null && r.overlapDelta === null && r.byteDelta === null));
});

test('aggregates query variants and distinct time clusters only after counting bursts', () => {
  const before = capture(calls('/lookup?q=hidden-query', [0, 20, 8000, 8010]), calls('/lookup?q=second', [22, 24]));
  const after = capture(calls('/lookup?q=second', [0, 2]), calls('/lookup?q=hidden-query', [3]));
  const diff = compareResults(before, after);
  const [row] = diff.rows;
  assert.equal(diff.rows.length, 1);
  assert.equal(row.before.requests, 6);
  assert.equal(row.before.repeatCount, 3);
  assert.equal(row.after.repeatCount, 1);
  assert.equal(row.repeatDelta, -2);
  assert.equal(row.endpoint, origin + '/lookup');
});

test('changing the full URL set on the same path withholds deltas without exposing private values', () => {
  const before = capture(calls('/items?lang=hidden-en', [0, 10, 20]));
  for (const after of [
    capture(calls('/items?lang=hidden-fr', [0])),
    capture(calls('/items?lang=hidden-en', [0]), calls('/items?lang=hidden-fr', [10])),
  ]) {
    const diff = compareResults(before, after);
    assert.equal(diff.counts.coverageChanged, 1);
    const row = diff.rows[0];
    assert.equal(row.state, 'coverage-changed');
    assert.deepEqual([row.repeatDelta, row.overlapDelta, row.byteDelta], [null, null, null]);
    for (const output of [JSON.stringify(before), JSON.stringify(after), JSON.stringify(diff),
      JSON.stringify(publicComparison(diff, { includeEndpoints: true })), formatComparisonMarkdown(diff, { includeEndpoints: true })]) {
      assert.doesNotMatch(output, /hidden-(en|fr)/);
    }
  }
});

test('a failed or unknown response cannot replace successful coverage on the same resource', () => {
  const before = capture(calls('/items', [0, 10, 20]));
  for (const status of [500, 0, undefined, 204, 304]) {
    const after = calls('/items', [0]);
    after[0].response.status = status;
    const diff = compareResults(before, capture(after));
    const success = status === 204 || status === 304;
    assert.equal(diff.rows[0].state, success ? 'reduced' : 'coverage-changed');
    assert.equal(diff.rows[0].repeatDelta, success ? -2 : null);
  }
  const mixedStatuses = calls('/items', [0, 10]);
  mixedStatuses[1].response.status = 500;
  assert.equal(compareResults(capture(mixedStatuses), before).rows[0].state, 'increased');
});

test('unknown sizes withhold only the byte delta and known zero stays measurable', () => {
  const before = capture(calls('/unknown', [0, 5], { bytes: -1 }), calls('/zero', [50, 60], { bytes: 0 }));
  const after = capture(calls('/unknown', [0, 5]), calls('/zero', [50, 60], { bytes: 0 }));
  const diff = compareResults(before, after);
  assert.deepEqual(diff.rows.map(r => [r.state, r.byteDelta, r.repeatDelta]), [
    ['unchanged', null, 0], ['unchanged', 0, 0],
  ]);
  assert.equal(diff.before.unknownByteCount, 1);
  assert.equal(diff.after.unknownByteCount, 0);
});

test('orders increased, mixed and unchanged routes independently of source entry order', () => {
  const before = capture(calls('/mixed', [0, 10]), calls('/new', [1]), calls('/unchanged', [0, 5]));
  const after = capture(calls('/unchanged', [0, 5]), calls('/mixed', [0, 100, 200]), calls('/new', [5, 6]));
  const result = compareResults(before, after);
  assert.deepEqual(result.rows.map(r => [r.id, r.state, r.repeatDelta, r.overlapDelta]), [
    ['R01', 'increased', 1, 1], ['R02', 'mixed', 1, -1], ['R03', 'unchanged', 0, 0],
  ]);
});

test('Markdown and JSON omit routes and source metadata unless explicitly allowed', () => {
  const comparison = compareResults(capture(calls('/private-path?q=hidden-query', [0, 3])), capture(calls('/private-path?q=hidden-query', [0])));
  comparison.rows[0].before.privateFutureField = 'hidden-future';
  comparison.before.privateFutureField = 'hidden-future';
  for (const output of [formatComparisonMarkdown(comparison), JSON.stringify(publicComparison(comparison))]) {
    assert.doesNotMatch(output, /private-store|private-path|hidden-/);
    assert.match(output, /R01/);
  }
  for (const output of [formatComparisonMarkdown(comparison, { includeEndpoints: true }),
    JSON.stringify(publicComparison(comparison, { includeEndpoints: true }))]) {
    assert.match(output, /private-store\.example\/private-path/);
    assert.doesNotMatch(output, /hidden-/);
  }
  assert.deepEqual(publicComparison(comparison).coverage, { beforeRoutes: 1, afterRoutes: 1, sharedRoutes: 1, sharedResources: 1 });
  assert.match(formatComparisonMarkdown(comparison), /1 shared/);
});

test('rejects incompatible windows and missing coverage; keeps empty results valid', () => {
  const empty = capture();
  assert.throws(() => compareResults(empty, { ...empty, windowMs: 1 }), /same repeat window/);
  assert.throws(() => compareResults({ ...empty, routes: undefined }, empty), /route coverage/);
  const result = compareResults(empty, empty);
  assert.deepEqual(result.coverage, { beforeRoutes: 0, afterRoutes: 0, sharedRoutes: 0, sharedResources: 0 });
  assert.deepEqual(result.rows, []);
  assert.match(formatComparisonMarkdown(result), /Neither capture contains repeated requests/);
});
