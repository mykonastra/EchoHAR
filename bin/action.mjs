// Use the exact CLI gate so a local replay and a GitHub check agree.
import { spawn } from 'node:child_process';
import { appendFile, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const labels = ['clear', 'regression', 'error', 'inconclusive'];
const headings = ['No observed increase', 'Regression found', 'Input or execution error', 'Inconclusive'];
const cli = fileURLToPath(new URL('./echohar.mjs', import.meta.url));
const captureLimit = 900 * 1024;
const stepLimit = 1024 * 1024;
const truncationNote = Buffer.from('\nThe report exceeds the summary limit. Replay the CLI comparison to see every row.\n');

async function check() {
  const before = env.INPUT_BEFORE;
  const after = env.INPUT_AFTER;
  if (!before?.trim() || !after?.trim()) throw Error('Provide both before and after HAR paths.');
  const ignore = (env.INPUT_IGNORE_TRACEPARENT ?? 'false').trim().toLowerCase();
  if (!['true', 'false'].includes(ignore)) throw Error('ignore_traceparent must be true or false.');
  const workspace = env.GITHUB_WORKSPACE || process.cwd();
  const args = [cli, '--compare', '--fail-on-regression', '--window-ms', env.INPUT_WINDOW_MS ?? '5000'];
  if (ignore === 'true') args.push('--ignore-traceparent');
  args.push('--', resolve(workspace, before), resolve(workspace, after));
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const chunks = [];
  let stored = 0;
  let truncated = false;
  child.stdout.on('data', chunk => {
    const keep = Math.min(chunk.length, captureLimit - stored);
    if (keep) chunks.push(chunk.subarray(0, keep));
    stored += keep;
    if (keep < chunk.length) truncated = true;
  });
  const status = await new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', code => done(labels[code] ? code : 2));
  });
  return { status, report: Buffer.concat(chunks), truncated };
}

async function writeSummary(path, status, report, truncated) {
  const file = await open(path, 'a');
  try {
    const { size } = await file.stat();
    const heading = Buffer.from((size ? '\n' : '') + '# EchoHAR · ' + headings[status] + '\n\n');
    const available = stepLimit - size - heading.length;
    if (available < 0) {
      process.stderr.write('EchoHAR: the GitHub step summary has no room for this report.\n');
      return;
    }
    const parts = [heading];
    if (!truncated && report.length <= available) parts.push(report);
    else if (available >= truncationNote.length) {
      const prefix = report.subarray(0, available - truncationNote.length);
      parts.push(prefix.subarray(0, prefix.lastIndexOf(10) + 1), truncationNote);
    } else process.stderr.write('EchoHAR: the GitHub step summary has room only for the verdict.\n');
    await file.writeFile(Buffer.concat(parts));
  } finally {
    await file.close();
  }
}

let status = 2;
let report = Buffer.alloc(0);
let truncated = false;
try {
  ({ status, report, truncated } = await check());
} catch (error) {
  process.stderr.write('EchoHAR: ' + error.message + '\n');
}
if (status === 2 && !report.length) {
  report = Buffer.from('Check the action inputs and the step log. Provide two distinct readable capture files from the same scenario.\n');
}
try {
  if (env.GITHUB_STEP_SUMMARY) {
    await writeSummary(env.GITHUB_STEP_SUMMARY, status, report, truncated);
  }
} catch {
  process.stderr.write('EchoHAR: could not write the GitHub step summary.\n');
  status = 2;
}
try {
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, 'verdict=' + labels[status] + '\nexit_code=' + status + '\n', 'utf8');
  }
  console.log('EchoHAR: ' + headings[status]);
  process.exitCode = status;
} catch {
  process.stderr.write('EchoHAR: could not write GitHub step outputs.\n');
  process.exitCode = 2;
}
