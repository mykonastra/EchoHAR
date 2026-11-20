import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    [demo, fixed, 'maybe', 2, 'error'],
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
    assert.doesNotMatch(report, /127\.0\.0\.1|storefront\.example|\/api\/|\.har\b/);
    await rm(out); await rm(summary);
  }
});
