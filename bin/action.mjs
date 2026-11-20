// Use the exact CLI gate so a local replay and a GitHub check agree.
import { spawn } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const labels = ['clear', 'regression', 'error', 'inconclusive'];
const headings = ['No observed increase', 'Regression found', 'Input or execution error', 'Inconclusive'];
const cli = fileURLToPath(new URL('./echohar.mjs', import.meta.url));
// Each GitHub job summary step has a 1 MiB limit. Keep complete rows and leave room for the heading.
const summaryLimit = 900 * 1024;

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
    const keep = Math.min(chunk.length, summaryLimit - stored);
    if (keep) chunks.push(chunk.subarray(0, keep));
    stored += keep;
    if (keep < chunk.length) truncated = true;
  });
  const status = await new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', code => done(labels[code] ? code : 2));
  });
  let markdown = Buffer.concat(chunks).toString('utf8');
  if (truncated) {
    markdown = markdown.slice(0, markdown.lastIndexOf('\n') + 1) +
      '\nThe report exceeds the summary limit. Replay the CLI comparison to see every row.\n';
  }
  return { status, markdown };
}

let status = 2;
let markdown = '';
try {
  ({ status, markdown } = await check());
} catch (error) {
  process.stderr.write('EchoHAR: ' + error.message + '\n');
}
try {
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, '# EchoHAR · ' + headings[status] + '\n\n' + markdown + '\n', 'utf8');
  }
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, 'verdict=' + labels[status] + '\nexit_code=' + status + '\n', 'utf8');
  }
  console.log('EchoHAR: ' + headings[status]);
  process.exitCode = status;
} catch {
  process.stderr.write('EchoHAR: could not write GitHub job output files.\n');
  process.exitCode = 2;
}
