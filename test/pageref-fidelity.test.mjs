import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHar } from '../src/analyze.mjs';
import { compareResults } from '../src/compare.mjs';

const origin = 'https://checkout.example';
const starts = [0, 5, 16000, 16005];
const recorded = (start, page, { duration = 80, path = '/api/seats', method = 'GET' } = {}) => ({
  startedDateTime: new Date(1700000000000 + start).toISOString(), time: duration,
  ...(page === undefined ? {} : { pageref: page }),
  request: { method, url: origin + path, headers: [], cookies: [] },
  response: { status: 200, headers: [], _transferSize: 64 },
});
const analyze = (entries, pages) => analyzeHar({ log: { entries, pages } });
const withPages = tags => starts.map((start, i) => recorded(start, tags[i]));
const trusted = { id: 'checkout' };

test('partial page references cannot create a directional change or a timeline for unknown visits', () => {
  const dispersed = analyze(withPages(['checkout', undefined, 'checkout', undefined]), [trusted]);
  const adjacent = analyze(withPages(['checkout', 'checkout', undefined, undefined]), [trusted]);
  for (const capture of [dispersed, adjacent]) {
    assert.equal(capture.eligibleRequests, 4);
    assert.equal(capture.routes[0].count, 4);
    assert.equal(capture.unassignedPageEntries, 2);
    assert.equal(capture.pageOverlapUncertain, true);
  }
  assert.deepEqual([dispersed.repeatCount, dispersed.overlapCount, dispersed.groups.length], [0, 0, 0]);
  assert.deepEqual([adjacent.repeatCount, adjacent.overlapCount, adjacent.groups.length], [1, 1, 1]);
  assert.deepEqual(adjacent.groups[0].requests.map(r => r.offsetMs), [0, 5]);
  for (const [left, right] of [[dispersed, adjacent], [adjacent, dispersed]]) {
    const report = compareResults(left, right);
    assert.equal(report.coverage.sharedResources, 0);
    assert.equal(report.rows[0].state, 'coverage-changed');
    assert.deepEqual([report.rows[0].repeatDelta, report.rows[0].overlapDelta, report.rows[0].byteDelta],
      [null, null, null]);
  }
});

test('an independent private variant still proves a regression despite partial page attribution', () => {
  const partial = withPages(['checkout', undefined, 'checkout', undefined]);
  const extra = t => recorded(t, 'checkout', { path: '/api/seats?region=west' });
  const report = compareResults(analyze([...partial, extra(0)]), analyze([...partial, extra(0), extra(5)]));
  assert.equal(report.coverage.sharedResources, 1);
  assert.equal(report.rows[0].state, 'increased');
  assert.equal(report.rows[0].partialCoverage, true);
  assert.equal(report.rows[0].overlapDelta, null);
});

test('test physical overlap only within a matching resource, timing burst and potential page assignment', () => {
  for (const entries of [
    [recorded(0, 'named'), recorded(6000, undefined)],
    [recorded(0, 'named', { duration: 0 }), recorded(0, undefined, { duration: 0 })],
    [recorded(0, 'named'), recorded(2, undefined, { path: '/other' })],
    [recorded(0, 'one'), recorded(5, 'two'), recorded(600, undefined, { duration: 0 })],
  ]) {
    const result = analyze(entries);
    assert.equal(result.unassignedPageEntries, 1);
    assert.equal(result.overlapCount, 0);
    assert.equal(result.pageOverlapUncertain, undefined);
  }
  assert.equal(analyze([recorded(0, undefined, { duration: -1 }), recorded(5, 'named')]).pageOverlapUncertain, true);
  assert.equal(analyze([recorded(0, 'a', { duration: 9000 }), recorded(4500, 'a', { duration: 0 }),
    recorded(7000, undefined, { duration: 0 })]).pageOverlapUncertain, true);
  assert.equal(analyze([recorded(0, 'a', { duration: 9000 }), recorded(4500, 'b', { duration: 0 }),
    recorded(7000, undefined, { duration: 0 })]).pageOverlapUncertain, undefined);
});

test('empty, whitespace and null page references have the same meaning as an omitted reference', () => {
  for (const blank of [undefined, null, '', ' \t ']) {
    const before = analyze(withPages(['a', blank, 'a', blank]), [trusted]);
    const after = analyze(withPages(['a', 'a', blank, blank]), [trusted]);
    assert.deepEqual([before.unassignedPageEntries, after.unassignedPageEntries, after.unusableEntries], [2, 2, undefined]);
    assert.deepEqual([before.overlapCount, after.overlapCount, before.pageOverlapUncertain], [0, 1, true]);
    assert.equal(compareResults(before, after).rows[0].state, 'coverage-changed');
  }
  assert.equal(analyze(withPages([null, '', ' ', undefined])).overlapCount, 2);
  assert.equal(analyze([recorded(0, ' a'), recorded(1, 'a')]).overlapCount, 0);
  assert.equal(analyze([recorded(0, {})]).unusableEntries, 1);
});

test('fully unnamed exports support one scope, and an explicit second page or another referenced method changes the evidence', () => {
  const entries = [recorded(0), recorded(5)];
  for (const declared of [undefined, [], [trusted]]) {
    const result = analyze(entries, declared);
    assert.equal(result.overlapCount, 1);
    assert.equal(result.unassignedPageEntries, undefined);
  }
  for (const result of [analyze(entries, [trusted, { id: 'invoice' }]),
    analyze([...entries, recorded(12, 'invoice', { method: 'POST' })])]) {
    assert.equal(result.eligibleRequests, 2);
    assert.equal(result.unassignedPageEntries, 2);
    assert.equal(result.pageOverlapUncertain, true);
    assert.equal(result.overlapCount, 0);
  }
});

test('check every partial assignment of two separated bursts against explicit page completions', () => {
  // Within each of these two pairs, a second call is an overlapping repeat
  // exactly when the pair has the same page. The pairs are 16 seconds apart.
  const scopes = [undefined, 'a', 'b'];
  const pages = [{ id: 'a' }, { id: 'b' }];
  for (const first of scopes) for (const second of scopes)
    for (const third of scopes) for (const fourth of scopes) {
      const partial = [first, second, third, fourth];
      const entries = withPages(partial);
      const proven = Number(first !== undefined && first === second) + Number(third !== undefined && third === fourth);
      let max = 0;
      for (let assignment = 0; assignment < 16; assignment++) {
        const filled = partial.map((page, i) => page ?? (assignment & (1 << i) ? 'a' : 'b'));
        max = Math.max(max, Number(filled[0] === filled[1]) + Number(filled[2] === filled[3]));
      }
      for (const order of [entries, [...entries].reverse()]) {
        const result = analyze(order, pages);
        assert.equal(result.overlapCount, proven);
        assert.equal(result.repeatCount, proven);
        assert.equal(Boolean(result.pageOverlapUncertain), max > proven);
      }
    }
});
