import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { linkSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';

const cli = fileURLToPath(new URL('../bin/echohar.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../examples/storefront.har', import.meta.url));
const afterSample = fileURLToPath(new URL('../examples/storefront.after.har', import.meta.url));
const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
const emptyHar = '{"log":{"entries":[]}}';

test('version flags identify the installed release without needing a capture', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['-V', '--version']) {
    const result = run([flag]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, version + '\n');
    assert.equal(result.stderr, '');
  }
});

test('recorded Refine 4.58.0 and 5.0.6 captures exercise strict and trace-aware gates', () => {
  for (const [kind, options, expected] of [
    ['plain', [], 1], ['traced', [], 3], ['traced', ['--ignore-traceparent'], 1],
  ]) {
    const files = ['v4', 'v5'].map(version => fileURLToPath(
      new URL('../examples/refine-7132/' + version + '-' + kind + '.har', import.meta.url)));
    const r = run(['--compare', ...files, ...options, '--fail-on-regression', '--format', 'json']);
    assert.equal(r.status, expected, r.stderr);
    const comparison = JSON.parse(r.stdout);
    assert.equal(comparison.before.eligibleRequests, 1);
    assert.equal(comparison.after.eligibleRequests, 2);
    if (expected === 1) assert.equal(comparison.rows[0].overlapDelta, 1);
    else assert.equal(comparison.after.traceSplit, true);
    assert.doesNotMatch(r.stdout, /127\.0\.0\.1|\/api\/posts/);
  }
});

test('baseline trace ambiguity allows a candidate with a single observed call to pass', () => {
  const files = ['v5','v4'].map(version => fileURLToPath(
    new URL('../examples/refine-7132/' + version + '-traced.har', import.meta.url)));
  const result = run(['--compare', ...files, '--fail-on-regression', '--format', 'json']);
  assert.equal(result.status, 0, result.stderr);
  const comparison = JSON.parse(result.stdout);
  assert.equal(comparison.before.traceSplit, true);
  assert.equal(comparison.after.eligibleRequests, 1);
});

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
  assert.equal(clean.status, 3, clean.stderr);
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

test('single capture gate requires an eligible observation and sufficient timing', () => {
  const capture = JSON.parse(tracedCapture(2));
  capture.log.entries[0].time = -1;
  const incomplete = run(['-', '--fail-on-overlap', '--format', 'json'], JSON.stringify(capture));
  assert.equal(incomplete.status, 3, incomplete.stderr);
  const data = JSON.parse(incomplete.stdout);
  assert.equal(data.unknownOverlapCount, 1);
  assert.equal(data.groups[0].requests[1].overlapUnknown, true);
  assert.match(run(['-'], JSON.stringify(capture)).stdout, /Additional possible overlaps: 1/);
  capture.log.entries.forEach(entry => { entry.request.method = 'POST'; });
  const ineligible = run(['-', '--fail-on-overlap'], JSON.stringify(capture));
  assert.equal(ineligible.status, 3);
  assert.match(ineligible.stderr, /no eligible requests/i);
  assert.equal(run(['-'], emptyHar).status, 0);
  assert.equal(run(['-', '--fail-on-overlap'], tracedCapture(1)).status, 0);
});

test('comparison gate distinguishes unknown overlap from a confirmed increase', t => {
  const before = JSON.parse(tracedCapture(2));
  before.log.entries[0].time = 0;
  const baseline = temporaryBaseline(t, JSON.stringify(before));
  const after = structuredClone(before);
  after.log.entries[0].time = -1;
  const result = run(['--compare', baseline, '-', '--format', 'json', '--fail-on-regression'], JSON.stringify(after));
  assert.equal(result.status, 3, result.stderr);
  assert.equal(JSON.parse(result.stdout).rows[0].state, 'timing-unknown');
});

test('malformed observations make a clean gate inconclusive; confirmed findings take precedence', t => {
  const baseline = temporaryBaseline(t, tracedCapture(1));
  for (const [count, expected] of [[1, 3], [2, 1]]) {
    const capture = JSON.parse(tracedCapture(count));
    capture.log.entries.push({ ...capture.log.entries[0], startedDateTime: 'invalid' });
    for (const args of [['-', '--fail-on-overlap'], ['--compare', baseline, '-', '--fail-on-regression']]) {
      const result = run([...args, '--format', 'json'], JSON.stringify(capture));
      assert.equal(result.status, expected, result.stderr);
      const data = JSON.parse(result.stdout);
      assert.equal((data.after ?? data).unusableEntries, 1);
    }
  }
});

test('an overlap-only gate accepts known sequential calls separated only by traceparent', () => {
  const capture = JSON.parse(tracedCapture(2, { trace: true }));
  capture.log.entries[0].time = 5;
  const result = run(['-', '--format', 'json', '--fail-on-overlap'], JSON.stringify(capture));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).traceSplit, true);
});

test('missing page references respect possible timing and independently confirmed increases', t => {
  const partial = JSON.parse(tracedCapture(2));
  const [first] = partial.log.entries;
  first.pageref = 'private-pane-marker';
  const bounded = structuredClone(partial);
  bounded.log.entries[0].time = 5;
  const confirmed = structuredClone(partial);
  confirmed.log.entries.push({ ...first, startedDateTime: '2026-01-01T00:00:00.020Z' });
  for (const [capture, code] of [[partial, 3], [bounded, 0], [confirmed, 1]]) {
    const check = run(['-', '--fail-on-overlap', '--format', 'json'], JSON.stringify(capture));
    assert.equal(check.status, code, check.stderr);
    const report = JSON.parse(check.stdout);
    assert.equal(report.unassignedPageEntries, 1);
    assert.equal(Boolean(report.pageOverlapUncertain), code !== 0);
    if (code === 3) assert.match(check.stderr, /missing page references/i);
    assert.doesNotMatch(check.stdout + check.stderr, /private-pane-marker|private\.example|account/);
  }

  const shared = structuredClone(first);
  shared.request.url = 'https://private.example/search';
  partial.log.entries.push(shared);
  const complete = structuredClone(partial);
  complete.log.entries[1].pageref = 'another-pane-marker';
  for (const [left, right] of [[partial, complete], [complete, partial]]) {
    const before = temporaryBaseline(t, JSON.stringify(left));
    const check = run(['--compare', before, '-', '--fail-on-regression', '--format', 'json'], JSON.stringify(right));
    assert.equal(check.status, 3, check.stderr);
    assert.match(check.stderr, /missing page references/i);
    assert.equal(JSON.parse(check.stdout).coverage.sharedResources, 1);
    assert.doesNotMatch(check.stdout + check.stderr, /pane-marker|private\.example|account|search/);
  }
  const before = temporaryBaseline(t, JSON.stringify(complete));
  partial.log.entries.push({ ...shared, startedDateTime: '2026-01-01T00:00:00.020Z' });
  const increase = run(['--compare', before, '-', '--fail-on-regression', '--format', 'json'], JSON.stringify(partial));
  assert.equal(increase.status, 1, increase.stderr);
  assert.equal(JSON.parse(increase.stdout).counts.increased, 1);
});

test('validates the file side of a comparison before waiting on an open stdin', async t => {
  for (const args of [['--compare', '-', sample + '.missing'], ['--compare', sample + '.missing', '-']]) {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const [code] = await once(child, 'close', { signal: AbortSignal.timeout(5000) });
    assert.equal(code, 2);
  }
});

test('a consumer closing the output pipe keeps the CLI gate exit code', async () => {
  for (const [args, expected] of [[['--demo'], 0], [['--demo', '--fail-on-overlap'], 1]]) {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    child.stdout.destroy();
    const [code] = await once(child, 'close');
    assert.equal(code, expected, stderr);
    assert.doesNotMatch(stderr, /EPIPE|Unhandled/);
  }
});

test('closing the diagnostic pipe preserves input and inconclusive exit codes', async () => {
  for (const [args, expected] of [[[sample + '.missing'], 2], [['-', '--fail-on-overlap'], 3]]) {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const closed = once(child, 'close');
    child.stdout.resume();
    child.stderr.destroy();
    child.stdin.end(emptyHar);
    const [code] = await closed;
    assert.equal(code, expected);
  }
});

test('regression gate rejects a shared file or hard link and permits distinct identical files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'echohar-file-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = join(dir, 'private-base.har');
  const alias = join(dir, 'private-alias.har');
  const equal = join(dir, 'private-fresh.har');
  const content = tracedCapture(1);
  writeFileSync(before, content);
  writeFileSync(equal, content);
  linkSync(before, alias);
  for (const duplicate of [before, alias]) {
    const result = run(['--compare', before, duplicate, '--fail-on-regression']);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /two distinct capture files/i);
    assert.doesNotMatch(result.stderr, /private-|\.har/);
  }
  assert.equal(run(['--compare', before, alias]).status, 0);
  assert.equal(run(['--compare', before, equal, '--fail-on-regression']).status, 0);
});

test('supports option-like Unicode file names and UTF-8 BOM; rejects corrupt UTF-8', t => {
  const dir = mkdtempSync(join(tmpdir(), 'echohar-cli-'));
  const name = '--抓包 sample.har';
  const path = join(dir, name);
  t.after(() => { rmSync(path, { force: true }); rmdirSync(dir); });
  writeFileSync(path, '\uFEFF' + tracedCapture(1));
  const fileResult = spawnSync(process.execPath, [cli, '--format', 'json', '--', name], { cwd: dir, encoding: 'utf8' });
  assert.equal(fileResult.status, 0, fileResult.stderr);
  assert.equal(JSON.parse(fileResult.stdout).eligibleRequests, 1);
  const broken = Buffer.concat([Buffer.from('{"ignored":"'), Buffer.from([255]), Buffer.from('","log":{"entries":[]}}')]);
  const corrupt = run(['-'], broken);
  assert.equal(corrupt.status, 2);
  assert.equal(corrupt.stdout, '');
  assert.match(corrupt.stderr, /UTF-8/);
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

function tracedCapture(count, { lang = 'en', trace = false, status = 200 } = {}) {
  const entries = Array.from({ length: count }, (_, index) => {
    const span = (index + 1).toString(16).padStart(16, '0');
    const value = '00-' + 'c'.repeat(32) + '-' + span + '-01';
    return {
      startedDateTime: new Date(Date.UTC(2026, 0, 1) + index * 10).toISOString(), time: 100,
      request: { method: 'GET', url: 'https://private.example/account?lang=' + lang,
        headers: trace ? [{ name: 'traceparent', value }] : [] },
      response: { status, _transferSize: 90 },
    };
  });
  return JSON.stringify({ log: { entries } });
}

function temporaryBaseline(t, content) {
  const dir = mkdtempSync(join(tmpdir(), 'echohar-cli-'));
  const path = join(dir, 'baseline.har');
  t.after(() => { rmSync(path, { force: true }); rmdirSync(dir); });
  writeFileSync(path, content);
  return path;
}

test('pairing loopback ports is explicit, gated and private for both files and stdin', t => {
  const recording = (n, origin) => tracedCapture(n).replaceAll('https://private.example', origin);
  const before = temporaryBaseline(t, recording(1, 'http://localhost:32101'));
  const candidate = recording(3, 'http://localhost:32102');
  const args = ['--compare', before, '-', '--format', 'json', '--fail-on-regression'];
  assert.equal(run(args, candidate).status, 3);
  const paired = run([...args, '--pair-local-ports'], candidate);
  assert.equal(paired.status, 1, paired.stderr);
  const report = JSON.parse(paired.stdout);
  assert.equal(report.pairedLocalPorts, true);
  assert.equal(report.rows[0].overlapDelta, 2);
  assert.doesNotMatch(paired.stdout + paired.stderr, /localhost|32101|32102|account|lang=/);
  const reverse = run(['--compare','-',before,'--pair-local-ports','--fail-on-regression'], candidate);
  assert.equal(reverse.status, 0, reverse.stderr);
  for (const origin of ['http://localhost:32101', 'http://127.0.0.1:32102', 'https://private.example']) {
    const invalid = run([...args,'--pair-local-ports'], recording(3,origin));
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /one loopback origin/);
    assert.doesNotMatch(invalid.stderr, /localhost|32101|32102|private\.example/);
  }
  assert.equal(run(['--demo','--pair-local-ports']).status, 2);
  assert.equal(run(['--compare','--demo','--pair-local-ports']).status, 2);
  assert.equal(run(['-', '--pair-local-ports'],candidate).status, 2);
});

test('traceparent split is inconclusive until the operator selects trace-insensitive matching', t => {
  const traced = tracedCapture(3, { trace: true });
  const baseline = temporaryBaseline(t, tracedCapture(1));
  for (const args of [['-', '--fail-on-overlap'], ['--compare', baseline, '-', '--fail-on-regression']]) {
    const strict = run([...args, '--format', 'json'], traced);
    assert.equal(strict.status, 3, strict.stderr);
    const strictData = JSON.parse(strict.stdout);
    assert.equal((strictData.after ?? strictData).traceSplit, true);
    const review = run([...args, '--ignore-traceparent', '--format', 'json'], traced);
    assert.equal(review.status, 1, review.stderr);
    const reviewedData = JSON.parse(review.stdout);
    const stats = reviewedData.after ?? reviewedData;
    assert.equal(stats.overlapCount, 2);
    assert.equal(stats.ignoreTraceparent, true);
    assert.doesNotMatch(strict.stdout + review.stdout, /private\.example|account\?|cccccccccccccccc/);
  }
  for (const args of [['-'], ['--compare', baseline, '-']]) {
    const ungated = run(args, traced);
    assert.equal(ungated.status, 0);
    assert.match(ungated.stdout, /--ignore-traceparent/);
    assert.doesNotMatch(ungated.stdout, /private\.example|account\?|cccccccccccccccc/);
  }
});

test('different query resource or loss of a successful response cannot pass the comparison gate', t => {
  const baseline = temporaryBaseline(t, tracedCapture(3));
  const args = ['--compare', baseline, '-', '--format', 'json', '--fail-on-regression'];
  for (const candidate of [tracedCapture(1, { lang: 'fr' }), tracedCapture(1, { status: 500 })]) {
    const check = run(args, candidate);
    assert.equal(check.status, 3, check.stderr);
    const result = JSON.parse(check.stdout);
    assert.equal(result.counts.coverageChanged, 1);
    assert.deepEqual(result.rows.map(r => [r.state, r.repeatDelta, r.overlapDelta, r.byteDelta]),
      [['coverage-changed', null, null, null]]);
    assert.doesNotMatch(check.stdout + check.stderr, /private\.example|account|lang=|baseline\.har/);
  }
});

test('a confirmed overlap or regression takes precedence over trace ambiguity on another route', t => {
  const extraRoute = count => JSON.parse(tracedCapture(count, { trace: true })).log.entries.map(entry =>
    ({ ...entry, request: { ...entry.request, url: 'https://private.example/another' } }));
  const input = count => JSON.stringify({ log: { entries: [
    ...JSON.parse(tracedCapture(count)).log.entries, ...extraRoute(count),
  ] } });
  const before = temporaryBaseline(t, input(1));
  for (const args of [['--fail-on-overlap', '-'], ['--compare', before, '-', '--fail-on-regression']]) {
    const result = run([...args, '--format', 'json'], input(2));
    assert.equal(result.status, 1, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal((data.after ?? data).traceSplit, true);
  }
});
