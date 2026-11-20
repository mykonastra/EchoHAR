import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';

const cli = fileURLToPath(new URL('../bin/echohar.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../examples/storefront.har', import.meta.url));
const afterSample = fileURLToPath(new URL('../examples/storefront.after.har', import.meta.url));
const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
const emptyHar = '{"log":{"entries":[]}}';

test('the standalone sample matches the browser demo and the CLI reports its known totals', () => {
  assert.deepEqual(JSON.parse(readFileSync(sample, 'utf8')), demoHar);
  const r = run([sample, '--format', 'json']);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.deepEqual([data.totalEntries, data.groups.length, data.repeatCount, data.overlapCount,
    data.repeatBytes], [12, 3, 5, 3, 188416]);
  assert.equal(data.groups[2].cacheCount, 1);
  assert.equal(data.groups[2].repeatBytes, 0);
  assert.equal(data.groups[2].unknownByteCount, 0);
});

function privateCapture() {
  const har = structuredClone(demoHar);
  for (const entry of har.log.entries) {
    entry.request.url = entry.request.url.replace('storefront.example', 'person:passmarker@private.example/identifying-path') + '?session=querymarker#fragmarker';
    entry.request.headers.push({ name: 'Authorization', value: 'authorizationmarker' });
    entry.request.cookies.push({ name: 'session', value: 'cookiemarker' });
    entry.response.content.text = 'bodymarker';
    entry._initiator = { type: 'script', stack: { callFrames: [
      { url: 'https://sources.private.example/secret-script.js?key=sourcemarker', lineNumber: 8 },
    ] } };
    entry.pageref = 'pagemarker';
  }
  return JSON.stringify(har);
}
test('default Markdown and JSON redact all source identifiers and content', () => {
  for (const format of ['markdown', 'json']) {
    const r = run(['-', '--format', format], privateCapture());
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /private\.example|identifying-path|api\/|marker|secret-script|2026-01-15/);
    assert.match(r.stdout, /G01/);
  }
});

test('endpoint opt-in returns only origin and path', () => {
  for (const format of ['markdown', 'json']) {
    const r = run(['-', '--include-endpoints', '--format', format], privateCapture());
    assert.equal(r.status, 0);
    assert.match(r.stdout, /private\.example\/identifying-path\/api\/recommendations/);
    assert.doesNotMatch(r.stdout, /marker|secret-script|sources\.private/);
  }
});

test('overlap gate reports success or findings separately from input errors', () => {
  const finding = run(['--demo', '--fail-on-overlap']);
  assert.equal(finding.status, 1);
  assert.match(finding.stdout, /5 repeats/);
  const clean = run(['-', '--fail-on-overlap'], '\uFEFF' + emptyHar);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /0 repeats/);
  for (const [args, input] of [
    [[], ''], [['-', '--demo'], emptyHar], [['--demo', '--format', 'csv'], ''],
    [['--demo', '--bogus'], ''], [['--demo', '--window-ms', '-1'], ''],
    [['-'], 'not JSON'], [['-'], '{}'], [[sample + '.missing'], ''],
  ]) {
    const bad = run(args, input);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /^echohar: /);
  }
  assert.equal(run(['--help']).status, 0);
});

test('narrowing the time window excludes the later cache hit', () => {
  const r = run(['--demo', '--format', 'json', '--window-ms', '1000']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).repeatCount, 4);
});

test('paired demo and exported files report the same complete comparison', () => {
  assert.deepEqual(JSON.parse(readFileSync(afterSample, 'utf8')), fixedDemoHar);
  for (const inputs of [['--demo'], [sample, afterSample]]) {
    const r = run(['--compare', ...inputs, '--fail-on-regression', '--format', 'json']);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.deepEqual([result.coverage.sharedRoutes, result.counts.reduced, result.counts.unchanged], [7, 1, 2]);
    assert.deepEqual(result.rows.map(row => row.overlapDelta), [-2, 0, 0]);
    assert.doesNotMatch(r.stdout, /storefront|recommendations|product-card/);
  }
  const backwards = run(['--compare', afterSample, sample, '--fail-on-regression']);
  assert.equal(backwards.status, 1);
  assert.match(backwards.stdout, /increased/);
});

test('coverage gaps are inconclusive under the regression gate', () => {
  const args = ['--compare', sample, '-', '--fail-on-regression', '--format', 'json'];
  const reads = structuredClone(fixedDemoHar);
  reads.log.entries = reads.log.entries.filter(e => !e.request.url.endsWith('/api/recommendations'));
  const missing = run(args, JSON.stringify(reads));
  assert.equal(missing.status, 3);
  const result = JSON.parse(missing.stdout);
  assert.equal(result.counts.baselineOnly, 1);
  assert.equal(result.rows.find(row => row.state === 'baseline-only').overlapDelta, null);
  const empty = run(args, emptyHar);
  assert.equal(empty.status, 3);
  assert.equal(JSON.parse(empty.stdout).coverage.sharedRoutes, 0);
  assert.equal(run(['--compare', sample, '-'], emptyHar).status, 0);
});

test('comparison CLI reports invalid side and rejects ambiguous sources', () => {
  const badAfter = run(['--compare', sample, '-'], 'invalid');
  assert.equal(badAfter.status, 2);
  assert.match(badAfter.stderr, /After capture/);
  assert.equal(badAfter.stdout, '');
  for (const args of [['--compare', sample], ['--compare', '-', '-'], ['--compare', '--demo', sample],
    [sample, '--fail-on-regression'], ['--compare', '--demo', '--fail-on-overlap']]) {
    assert.equal(run(args).status, 2);
  }
});
