import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const action = fileURLToPath(new URL('../bin/action.mjs', import.meta.url));
const workspace = fileURLToPath(new URL('..', import.meta.url));
const demo = 'examples/storefront.har';
const fixed = 'examples/storefront.after.har';
const oldTrace = 'examples/refine-7132/v4-traced.har';
const newTrace = 'examples/refine-7132/v5-traced.har';

test('GitHub wrapper preserves the CLI verdict, writes redacted summaries and structured outputs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar action '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [before, after, ignore, status, verdict] of [
    [demo, fixed, 'false', 0, 'clear'], [fixed, demo, 'false', 1, 'regression'],
    [oldTrace, newTrace, 'false', 3, 'inconclusive'], [oldTrace, newTrace, 'true', 1, 'regression'],
    [demo, 'missing file.har', 'false', 2, 'error'], ['', fixed, 'false', 2, 'error'],
    [demo, fixed, 'maybe', 2, 'error'], [demo, demo, 'false', 2, 'error'],
  ]) {
    const out = join(dir, 'outputs');
    const summary = join(dir, 'summary');
    const result = spawnSync(process.execPath, [action], { cwd: dir, encoding: 'utf8',
      env: { ...process.env, INPUT_BEFORE: before, INPUT_AFTER: after, INPUT_IGNORE_TRACEPARENT: ignore,
        INPUT_WINDOW_MS: '5000', GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary } });
    assert.equal(result.status, status, result.stderr);
    assert.equal(await readFile(out, 'utf8'), 'verdict=' + verdict + '\nexit_code=' + status + '\n');
    const report = await readFile(summary, 'utf8');
    assert.match(report, /# EchoHAR/);
    if (status !== 2) assert.match(report, /Capture comparison/);
    else assert.match(report, /Check the action inputs and the step log/);
    assert.doesNotMatch(report, /127\.0\.0\.1|storefront\.example|\/api\/|\.har\b/);
    await rm(out); await rm(summary);
  }
});

test('unwritable step summary still emits a structured error through the independent output file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'outputs');
  const result = spawnSync(process.execPath, [action], { encoding: 'utf8',
    env: { ...process.env, INPUT_BEFORE: demo, INPUT_AFTER: fixed, GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: dir } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not write the GitHub step summary/);
  assert.equal(await readFile(out, 'utf8'), 'verdict=error\nexit_code=2\n');
});

test('appending a report respects the step limit including pre-existing UTF-8 bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary');
  const out = join(dir, 'outputs');
  const limit = 1024 * 1024;
  const prefix = Buffer.from('文'.repeat(Math.floor((limit - 512) / 3)));
  await writeFile(summary, prefix);
  const result = spawnSync(process.execPath, [action], { encoding: 'utf8',
    env: { ...process.env, INPUT_BEFORE: fixed, INPUT_AFTER: demo, GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary } });
  assert.equal(result.status, 1, result.stderr);
  const bytes = await readFile(summary);
  assert.ok(bytes.length <= limit);
  assert.ok(bytes.subarray(0, prefix.length).equals(prefix));
  const tail = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(prefix.length));
  assert.match(tail, /^\n# EchoHAR · Regression found/);
  assert.match(tail, /Replay the CLI comparison/);
  assert.equal(await readFile(out, 'utf8'), 'verdict=regression\nexit_code=1\n');
});
