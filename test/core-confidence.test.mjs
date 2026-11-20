import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeHar, sameResourceCoverage } from '../src/analyze.mjs';
import { compareResults, publicComparison, formatComparisonMarkdown } from '../src/compare.mjs';

function call(fraction, { subject = 'secret-A', time = 5, headers = [], cookies = [], responseHeaders = [] } = {}) {
  return {
    startedDateTime: '2024-02-29T01:02:03.' + fraction + 'Z', time,
    request: { method: 'GET', url: 'https://site.test/item?q=' + subject, headers, cookies },
    response: { status: 200, _transferSize: 10, headers: responseHeaders },
  };
}
const analyze = (entries, options) => analyzeHar({ log: { entries } }, options);
const display = d => JSON.stringify(publicComparison(d, { includeEndpoints: true })) + formatComparisonMarkdown(d);
const field = (name, value) => ({ name, value });

test('opposing resource changes surface even when their route deltas cancel exactly', () => {
  const series = (subject, length) => Array.from({length}, (_, i) =>
    call(String(i).padStart(3, '0'), { subject }));
  const before = analyze([...series('secret-A', 3), ...series('secret-B', 1)]);
  const after = analyze([...series('secret-A', 1), ...series('secret-B', 3)]);
  const diff = compareResults(before, after);
  assert.deepEqual([diff.rows[0].state, diff.rows[0].repeatDelta, diff.rows[0].overlapDelta], ['mixed', 0, 0]);
  assert.equal(diff.counts.mixed, 1);
  assert.doesNotMatch(display(diff), /secret-[AB]/);
});

test('cross-capture representation coverage respects credentials, range and named Vary fields', () => {
  for (const name of ['Authorization', 'Proxy-Authorization', 'Cookie', 'Range', 'Accept', 'Accept-Language', 'X-Region', 'X-API-Key', 'X-Tenant', 'X-Request-Id']) {
    const responseHeaders = name === 'X-Region' ? [field('Vary', 'X-Region')] : [];
    const variants = value => ({headers: [field(name, value)], responseHeaders});
    const before = analyze([call('000', variants('variant-secret-one')), call('001', variants('variant-secret-one'))]);
    const after = analyze([call('000', variants('variant-secret-two'))]);
    assert.equal(sameResourceCoverage(before, after, 'GET', 'https://site.test/item'), false);
    const diff = compareResults(before, after);
    assert.equal(diff.rows[0].state, 'coverage-changed');
    assert.doesNotMatch(display(diff), /variant-secret|secret-A/);
  }
  const before = analyze([call('000', {cookies: [field('sid', 'sid-one')]}), call('001', {cookies: [field('sid', 'sid-one')]})]);
  const after = analyze([call('000', {cookies: [field('sid', 'sid-two')]})]);
  assert.equal(compareResults(before, after).rows[0].state, 'coverage-changed');
});

test('disjoint singleton variants cannot establish comparable coverage even with shared paths', () => {
  const diff = compareResults(analyze([call('001')]), analyze([call('001', {subject:'secret-B'})]));
  assert.equal(diff.coverage.sharedRoutes, 1);
  assert.equal(diff.coverage.sharedResources, 0);
  assert.deepEqual(diff.rows, []);
  assert.match(formatComparisonMarkdown(diff), /no comparable resource variants/i);
});

test('a comparable sibling with increasing repeats survives partial route coverage', () => {
  const before = analyze([call('000'), call('100',{subject:'secret-B'})]);
  const after = analyze([call('000'),call('001'),call('100',{subject:'secret-C'})]);
  const diff = compareResults(before, after);
  assert.equal(diff.counts.increased, 1);
  assert.equal(diff.coverage.sharedResources, 1);
  const row = diff.rows[0];
  assert.deepEqual([row.state,row.partialCoverage,row.repeatDelta,row.overlapDelta,row.byteDelta],
    ['increased',true,null,null,null]);
  assert.doesNotMatch(display(diff), /secret-[ABC]/);
  assert.match(formatComparisonMarkdown(diff), /increased on a shared variant/);
});

test('no-increase rules out a regression even though the exact overlap delta is unknown', () => {
  const before = analyze([call('000',{time:null}),call('005',{time:0})]);
  const after = analyze([call('000',{time:0}),call('005',{time:0})]);
  const comparison = compareResults(before,after);
  assert.equal(comparison.rows[0].state,'no-increase');
  assert.equal(comparison.rows[0].overlapDelta,null);
  assert.equal(publicComparison(comparison).counts.noIncrease,1);
  assert.equal(compareResults(after,before).rows[0].state,'timing-unknown');
});

test('wildcard or malformed Vary withholds conclusions; stable named variants allow direction', () => {
  for (const [responseHeaders, state] of [
    [[field('Vary', '*')], 'coverage-changed'], [[field('Vary', 'unknown field')], 'coverage-changed'],
    [[field('Vary', 'AcCepT-lAnGuAgE')], 'reduced'],
  ]) {
    const options = {headers: [field('Accept-Language', 'en')], responseHeaders};
    const diff = compareResults(analyze([call('000', options), call('001', options)]), analyze([call('000', options)]));
    assert.equal(diff.rows[0].state, state);
  }
});

test('changing response order cannot move repeats between Vary schemas for the same request', () => {
  const series = (rules, encoding = 'gzip') => rules.map((vary, i) => call(String(i).padStart(3, '0'), {
    headers: [field('Accept-Encoding', encoding),field('Accept-Language','en')],
    responseHeaders: vary ? [field('Vary', vary)] : [],
  }));
  const before = analyze(series(['', 'Accept-Encoding']));
  const after = analyze(series(['Accept-Encoding', '']));
  for (const [left,right] of [[before,after],[after,before]]) {
    const comparison = compareResults(left,right);
    assert.equal(comparison.coverage.sharedResources,1);
    assert.equal(comparison.rows[0].state,'unchanged');
    assert.deepEqual([comparison.rows[0].repeatDelta,comparison.rows[0].overlapDelta],[0,0]);
  }
  const split = analyze(series(['Accept-Encoding','Accept-Language','']));
  const combined = analyze(series(['','ACCEPT-LANGUAGE, accept-encoding','']));
  assert.equal(compareResults(split,combined).rows[0].state,'unchanged');
  assert.equal(compareResults(split,before).rows[0].state,'coverage-changed');
  const both = analyze([...series(['', 'Accept-Encoding']), ...series(['Accept-Encoding'],'br')]);
  const changed = analyze([...series(['Accept-Encoding','']), ...series(['Accept-Encoding','Accept-Encoding'],'br')]);
  assert.equal(compareResults(both,changed).rows[0].state,'increased');
});

test('unbounded Vary poisons only that request signature; sibling increases remain provable', () => {
  const base = call('000');
  const wildcard = call('001', {responseHeaders:[field('Vary','*')]});
  const sibling = call('002', {subject:'secret-B'});
  for (const [a,b] of [[base,wildcard],[wildcard,base]]) {
    const left = analyze([a,b,sibling]);
    const right = analyze([a,b,sibling,call('003', {subject:'secret-B'})]);
    const diff = compareResults(left,right);
    assert.equal(diff.coverage.sharedResources,1);
    assert.deepEqual([diff.rows[0].state,diff.rows[0].partialCoverage,diff.rows[0].repeatDelta],['increased',true,null]);
  }
});

test('unknown overlap is bounded and cannot mask a provable increase', () => {
  const uncertain = analyze([call('000', {time: -1}), call('001'), call('002')]);
  assert.equal(uncertain.overlapCount, 1);
  assert.equal(uncertain.unknownOverlapCount, 1);
  const known = analyze([call('000'), call('001'), call('002')]);
  const sameCount = compareResults(uncertain, known);
  assert.equal(sameCount.rows[0].state, 'timing-unknown');
  assert.equal(sameCount.rows[0].overlapDelta, null);
  assert.equal(sameCount.counts.timingUnknown, 1);
  const certain = analyze([call('000'), call('001'), call('002'), call('003')]);
  const increase = compareResults(uncertain, certain);
  assert.equal(increase.rows[0].state, 'increased');
  assert.equal(increase.rows[0].overlapDelta, null);
  assert.equal(increase.rows[0].repeatDelta, 1);
  assert.equal(analyze([call('000'), call('001',{time:-1})]).unknownOverlapCount, undefined);
});

test('time ordering, end boundaries and repeat windows preserve fractional starts to nanoseconds', () => {
  const separated = analyze([call('000600000', {time: 0.2}), call('000100000', {time: 0.5})]);
  assert.equal(separated.overlapCount, 0);
  assert.deepEqual(separated.groups[0].requests.map(r => r.offsetMs), [0, 0.5]);
  assert.equal(analyze([call('000000000'), call('001000001')], {windowMs: 1}).groups.length, 0);
  assert.equal(analyze([call('000000000'), call('001000000')], {windowMs: 1}).groups.length, 1);
  assert.equal(analyze([call('000000000', {time: 0.0000003}), call('000000000')]).overlapCount, 1);
  assert.equal(analyze([call('000000000', {time: 0.000001}), call('000000001')]).overlapCount, 0);
  const date = value => ({ ...call('000'), startedDateTime: value });
  const result = analyze([
    date('2023-02-29T00:00:00Z'), date('2024-02-30T00:00:00Z'), date('2024-02-29T24:00:00.0001Z'),
    date('2024-02-29T00:00:00.0000000001Z'), date('2024-02-29T00:00:00.9999999990Z'),
  ]);
  assert.equal(result.eligibleRequests, 1);
});

test('a trace split changes an overlap budget only when the spans can also overlap', () => {
  const traced = (ms, id, time) => call(ms, {time, headers: [field('traceparent', id)]});
  const original = traced('000', 'trace-A', 3);
  const sequential = analyze([original, traced('003', 'trace-B', 5)]);
  assert.equal(sequential.traceSplit, true);
  assert.equal(sequential.traceOverlapSplit, undefined);
  assert.equal(analyze([original, traced('002', 'trace-B', 5)]).traceOverlapSplit, true);
  assert.equal(analyze([traced('000', 'trace-A', -1), traced('003', 'trace-B', 5)]).traceOverlapSplit, true);
  assert.equal(analyze([original, traced('003', 'trace-B', 5)], {windowMs: 1}).traceSplit, undefined);
});

test('unusable input is counted separately from intentional method, local scheme, and body exclusions', () => {
  const good = call('000');
  const req = fields => ({ request: { ...good.request, ...fields } });
  const excluded = [req({method:'POST'}), req({url:'file:///local'}), req({bodySize:1}), req({postData:{text:'data'}}),
    req({headers:[field('Content-Length','7')]})];
  const malformed = [null, {}, req({url:'relative/path'}), req({}), req({bodySize:'oops'}),
    {...good, request:{...good.request, headers:[field('content-length','invalid')]}},
    {...good, request:{...good.request, cookies:'unreadable'}}];
  const result = analyze([good, ...excluded, ...malformed]);
  assert.equal(result.eligibleRequests, 1);
  assert.equal(result.skippedEntries, excluded.length + malformed.length);
  assert.equal(result.unusableEntries, malformed.length);
  assert.equal(analyze(excluded).unusableEntries, undefined);
  assert.equal(publicComparison(compareResults(result,result)).before.unusableEntries, malformed.length);
});
