import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHar, varyFields } from '../src/analyze.mjs';
import { compareResults } from '../src/compare.mjs';

const field = (name, value) => ({ name, value });
function request(i, { headers = [], cookies = [], status = 200, page, url = 'https://store.test/list' } = {}) {
  return { startedDateTime: new Date(1700000000000 + 5 * i).toISOString(), time: 30,
    ...(page === undefined ? {} : { pageref: page }),
    request: { method: 'GET', url, headers, cookies }, response: { status, headers: [], _transferSize: 40 } };
}
const analyze = entries => analyzeHar({ log: { entries } });
const compare = (before, after) => compareResults(analyze(before), analyze(after));

test('normalizes only outer HTTP optional whitespace and retains meaningful field and cookie differences', () => {
  const row = value => [field('X-Region', value)];
  const before = [request(0, { headers: row('east') }), request(1, { headers: row('\t east  ') })];
  assert.equal(compare(before, [request(0, { headers: row('east') }), request(1, { headers: row('east') })]).rows[0].state, 'unchanged');
  for (const different of ['e ast', 'e\tast', 'EAST', 'east\u00a0']) {
    assert.equal(analyze([before[0], request(1, { headers: row(different) })]).repeatCount, 0);
  }
  assert.equal(analyze([request(0, { cookies: [field('sid', 'value ')] }),
    request(1, { cookies: [field('sid', 'value')] })]).repeatCount, 0);
  const contentLength = value => analyze([request(0, { headers: [field('Content-Length', value)] })]);
  assert.equal(contentLength('\t0 ').eligibleRequests, 1);
  assert.equal(contentLength('0\u00a0').unusableEntries, 1);
});

test('empty Vary list members do not remove comparable coverage or disable trace protection', () => {
  const header = value => [field('Vary', value)];
  assert.deepEqual(varyFields(header(' \tAccept-Encoding,, Accept-Language, ')), ['accept-encoding', 'accept-language']);
  assert.deepEqual(varyFields(header(',,\t')), []);
  assert.deepEqual(varyFields(header(',traceparent, ')), ['traceparent']);
  assert.equal(varyFields(header('Accept-Encoding, *, ')), null);
  assert.equal(varyFields(header('Accept-Encoding, bad name, ')), null);
  assert.equal(varyFields(header('Accept-Encoding\u00a0')), null);
  const a = request(0); a.response.headers = header('Accept-Encoding,');
  const b = request(0); b.response.headers = header('Accept-Encoding');
  assert.equal(compare([a], [b, { ...b, startedDateTime: request(1).startedDateTime }]).counts.increased, 1);
});

test('unknown response status cannot prove all requests failed; a recorded success resolves that coverage', () => {
  const failed = [request(0, { status: 500 }), request(1, { status: 503 })];
  for (const status of [null, '200', -1, 600]) {
    const unknown = [request(0, { status })];
    assert.equal(compare(unknown, failed).rows[0].state, 'coverage-changed');
    assert.equal(compare(failed, unknown).rows[0].state, 'coverage-changed');
    assert.equal(compare(unknown, failed).coverage.sharedResources, 0);
    for (const success of [200, 204, 304]) {
      const known = [...unknown, request(1, { status: success })];
      assert.equal(compare(known, [...known, request(2)]).rows[0].state, 'increased');
    }
  }
  assert.equal(compare([request(0, { status: 0 })], failed).rows[0].state, 'increased');
  const good = request(0);
  const other = request(1, { url: 'https://store.test/list?q=other' });
  const damaged = { ...request(0, { status: null }), request: { ...good.request, headers: null } };
  assert.equal(compare([failed[0], damaged], failed).coverage.sharedResources, 0);
  const plus = compare([failed[0], damaged, other], [...failed, other, { ...other, startedDateTime: request(2).startedDateTime }]);
  assert.equal(plus.rows[0].state, 'increased');
  assert.equal(plus.rows[0].partialCoverage, true);
});

test('page identifiers are local but changing the number or completeness of scopes can explain a repeat', () => {
  const pages = values => values.map((page, i) => request(i, { page }));
  for (const single of [[undefined, undefined], ['only', 'only']]) {
    const split = pages(['page1', 'page2']), together = pages(single);
    assert.equal(compare(split, together).rows[0].state, 'coverage-changed');
    assert.equal(compare(together, split).rows[0].state, 'coverage-changed');
    assert.equal(compare(split, together).rows[0].overlapDelta, null);
  }
  assert.equal(compare(pages(['p', 'p', 'q']), pages(['targetX', 'targetX', 'targetY'])).rows[0].state, 'unchanged');
  assert.equal(compare(pages(['p', 'p', 'q']), pages([undefined, undefined, 'q'])).rows[0].state, 'coverage-changed');
  assert.equal(compare(pages(['p', 'p']), pages([undefined, undefined, undefined])).rows[0].state, 'increased');
  const other = request(3, { url: 'https://store.test/list?region=other', page: 'other-tab' });
  const diff = compare([...pages(['p','q']), other], [...pages([undefined, undefined]), other, { ...other }]);
  assert.equal(diff.rows[0].state, 'increased');
  assert.equal(diff.rows[0].partialCoverage, true);
});
