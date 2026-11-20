import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const folder = fileURLToPath(new URL('.', import.meta.url));
const cli = fileURLToPath(new URL('../../../bin/echohar.mjs', import.meta.url));
const require = createRequire(import.meta.url);
const postPath = '/api/posts';
const versions = ['v4', 'v5'];

async function buildFixture(version) {
  const alias = 'refine-' + version;
  const { outputFiles } = await build({
    absWorkingDir: folder,
    entryPoints: ['app.jsx'],
    alias: { '@refinedev/core': alias },
    bundle: true, write: false, platform: 'browser',
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  // Refine does not export its manifest. npm installs the two explicit aliases side by side.
  const manifest = JSON.parse(await readFile(join(folder, 'node_modules', alias, 'package.json'), 'utf8'));
  const fromRefine = createRequire(require.resolve(alias));
  return {
    script: outputFiles[0].text,
    packages: { refine: manifest.version, reactQuery: fromRefine('@tanstack/react-query/package.json').version },
  };
}

async function record(browser, origin, directory, run) {
  const name = run.version + '-' + run.tracing + '.har';
  const harPath = join(directory, name);
  const context = await browser.newContext({
    serviceWorkers: 'block',
    recordHar: { path: harPath, urlFilter: origin + postPath, content: 'omit' },
  });
  let visibleText;
  let blockedExternalRequests = 0;
  try {
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      blockedExternalRequests++;
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    const heading = page.getByRole('heading', { name: 'Same post', exact: true });
    await heading.waitFor({ state: 'visible', timeout: 10_000 });
    visibleText = await heading.innerText();
    await page.waitForLoadState('networkidle');
    assert.deepEqual(errors, []);
  } finally {
    await context.close(); // Finalize the HAR before checking it against the server.
  }
  const { log } = JSON.parse(await readFile(harPath, 'utf8'));
  const expected = run.version === 'v4' ? 1 : 2;
  assert.equal(run.receipts.length, expected, 'Unexpected server request count for ' + name);
  assert.equal(log.entries.length, expected, 'Unexpected HAR request count for ' + name);
  const observedHeaders = log.entries.map(({ request, response }) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, origin + postPath);
    assert.equal(response.status, 200);
    return request.headers.find(h => h.name.toLowerCase() === 'traceparent')?.value ?? null;
  });
  assert.deepEqual(observedHeaders.sort(), run.receipts.map(r => r.traceparent).sort());
  if (run.tracing === 'traced') {
    assert.ok(observedHeaders.every(Boolean));
    assert.equal(new Set(observedHeaders).size, expected);
  } else {
    assert.ok(observedHeaders.every(value => value === null));
  }
  return { har: name, visibleText, serverReceipts: run.receipts, harEntries: log.entries.length,
    statuses: log.entries.map(entry => entry.response.status), blockedExternalRequests };
}

function compare(directory, tracing, ignoreHeader, expectedCode) {
  const args = [cli, '--compare', '--format', 'json', '--fail-on-regression'];
  if (ignoreHeader) args.push('--ignore-traceparent');
  for (const version of versions) args.push(join(directory, version + '-' + tracing + '.har'));
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr);
  const { before, after } = JSON.parse(result.stdout);
  assert.deepEqual([before.eligibleRequests, after.eligibleRequests], [1, 2]);
  const repeats = [before.repeatCount, after.repeatCount];
  const overlaps = [before.overlapCount, after.overlapCount];
  assert.deepEqual(repeats, [0, expectedCode === 1 ? 1 : 0]);
  assert.deepEqual(overlaps, repeats);
  if (expectedCode === 3) assert.equal(after.traceSplit, true);
  return { tracing, ignoreTraceparent: ignoreHeader, exitCode: result.status,
    repeats, overlaps };
}

if (process.argv.length > 3) throw Error('Usage: npm run record -- [existing-output-parent]');
const directory = await mkdtemp(join(resolve(process.argv[2] || tmpdir()), 'echohar-refine-'));
console.log('Recording in ' + directory);
const fixtures = new Map();
for (const version of versions) fixtures.set(version, await buildFixture(version));

let run;
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' || !run) return res.writeHead(404).end();
  if (req.url === postPath) {
    run.receipts.push({ method: req.method, path: req.url, traceparent: req.headers.traceparent ?? null });
    await delay(250);
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[{"id":1,"title":"Same post"}]');
  }
  if (req.url === '/app.js') {
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(fixtures.get(run.version).script);
  }
  if (req.url === '/') {
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<!doctype html><link rel="icon" href="data:,"><body data-tracing="' + run.tracing + '">' +
      '<div id="root"></div><script src="/app.js"></script></body>'
    );
  }
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.ECHOHAR_CHROME || undefined });
  const captures = [];
  for (const tracing of ['plain', 'traced']) {
    for (const version of versions) {
      run = { version, tracing, receipts: [] };
      captures.push(await record(browser, origin, directory, run));
    }
  }
  const comparisons = [compare(directory, 'plain', false, 1), compare(directory, 'traced', false, 3),
    compare(directory, 'traced', true, 1)];
  const evidence = {
    node: process.version, chromium: browser.version(), playwright: require('playwright-core/package.json').version,
    react: require('react/package.json').version, reactDom: require('react-dom/package.json').version,
    esbuild: require('esbuild/package.json').version,
    packages: Object.fromEntries(versions.map(version => [version, fixtures.get(version).packages])),
    captures, comparisons,
  };
  await writeFile(join(directory, 'receipts.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  console.log('Same post in all four runs. GET counts 1, 2, 1, 2. CLI exit codes 1, 3, 1.');
} finally {
  try {
    await browser?.close();
  } finally {
    await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
  }
}
