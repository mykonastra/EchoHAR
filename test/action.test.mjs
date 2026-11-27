import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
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

test('a detached diagnostic log does not turn an action configuration error into a regression', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'outputs');
  const child = spawn(process.execPath, [action], { stdio: ['ignore','ignore','pipe'],
    env: { ...process.env, GITHUB_WORKSPACE: workspace, INPUT_BEFORE: '', INPUT_AFTER: fixed,
      GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir,'summary') } });
  child.stderr.destroy();
  const [code] = await once(child, 'close');
  assert.equal(code, 2);
  assert.equal(await readFile(out,'utf8'), 'verdict=error\nexit_code=2\n');
});

test('Action preserves an inconclusive verdict for a capture with a missing page reference', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar-page-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = JSON.parse(await readFile(join(workspace, demo), 'utf8'));
  const [first, second] = sample.log.entries;
  first.pageref = second.pageref = 'private-pane-marker';
  second.request.url = 'https://private.example/hidden-path';
  const capture = { log: { entries: [first, second] } };
  await writeFile(join(dir, 'before.har'), JSON.stringify(capture));
  delete second.pageref;
  await writeFile(join(dir, 'after.har'), JSON.stringify(capture));
  const output = join(dir, 'outputs');
  const summary = join(dir, 'summary');
  const result = spawnSync(process.execPath, [action], { encoding: 'utf8',
    env: { ...process.env, GITHUB_WORKSPACE: dir, INPUT_BEFORE: 'before.har', INPUT_AFTER: 'after.har',
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(await readFile(output, 'utf8'), 'verdict=inconclusive\nexit_code=3\n');
  const report = await readFile(summary, 'utf8');
  assert.match(report, /# EchoHAR · Inconclusive/);
  assert.match(report, /missing a page reference/i);
  assert.doesNotMatch(report + result.stderr, /private-pane-marker|private\.example|hidden-path/);
});

test('Action port pairing preserves previous outputs and reports the same redacted gate', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'echohar-local-job-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir,'outputs'), summary = join(dir,'summary');
  for (const [name, port, count] of [['before.har',32001,1],['after.har',32002,3]]) {
    const entries = Array.from({length:count}, (_,i) => ({
      startedDateTime: new Date(Date.UTC(2026, 0, 1)+10*i).toISOString(), time: 100,
      request:{method:'GET',url:'http://localhost:'+port+'/hidden-path',headers:[]},
      response:{status:200,_transferSize:12}
    }));
    await writeFile(join(dir,name),JSON.stringify({log:{entries}}));
  }
  for (const [flag, prefix, code, verdict] of [
    ['false','prior=已录制',3,'inconclusive'],
    ['true','prior=已录制\r\n',1,'regression'],
    ['wrong','prior=value\n',2,'error'],
  ]) {
    await writeFile(out,prefix);
    await writeFile(summary,'');
    const result = spawnSync(process.execPath,[action],{cwd:dir,encoding:'utf8',env:{...process.env,
      INPUT_BEFORE:'before.har',INPUT_AFTER:'after.har',INPUT_PAIR_LOCAL_PORTS:flag,GITHUB_WORKSPACE:dir,
      GITHUB_OUTPUT:out,GITHUB_STEP_SUMMARY:summary}});
    assert.equal(result.status,code,result.stderr);
    const separator=prefix.endsWith('\n')?'':'\n';
    assert.equal(await readFile(out,'utf8'),prefix+separator+'verdict='+verdict+'\nexit_code='+code+'\n');
    assert.doesNotMatch((await readFile(summary,'utf8'))+result.stderr+result.stdout,/localhost|hidden-path|3200[12]/);
  }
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
