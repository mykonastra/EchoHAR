import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { checkBrowserUi } from './ui-checks.mjs';

const fixture = fileURLToPath(new URL('../../examples/live/server.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../bin/echohar.mjs', import.meta.url));
const endpoint = '/api/products/field-notes';

async function capture(browser, origin, mode, path) {
  const content = path.endsWith('.zip') ? 'attach' : 'omit';
  const context = await browser.newContext({ recordHar: { path, content } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.locator('#mode').selectOption(mode);
    await page.getByRole('button', { name: 'Load product' }).press('Enter');
    await page.locator('#product').waitFor({ state: 'visible' });
    assert.deepEqual(errors, []);
    return await page.locator('#product').innerText();
  } finally {
    await context.close(); // Persist the HAR before invoking the CLI.
  }
}

function compare(before, after, format, expectedExit) {
  const result = spawnSync(process.execPath, [
    cli, '--compare', before, after, '--format', format, '--fail-on-regression',
  ], { encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit, result.stderr);
  assert.doesNotMatch(result.stdout, /127\.0\.0\.1|field-notes|storefront\.js|before\.har|after\.har/i);
  return result.stdout;
}

async function inspectPair(browser, before, after) {
  const context = await browser.newContext({ offline: true });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('../../index.html#compare', import.meta.url).href);
    await page.locator('#before-input').setInputFiles(before);
    await page.waitForFunction(name => document.querySelector('#before-name').textContent === name, basename(before));
    assert.ok(await page.getByRole('button', { name: 'Copy comparison' }).isDisabled());
    await page.locator('#after-input').setInputFiles(after);
    const reduced = page.locator('tr[data-state="reduced"]');
    await reduced.waitFor();
    assert.match(await reduced.innerText(), /field-notes/);
    const values = await reduced.locator('.transition').allTextContents();
    assert.deepEqual(values.slice(0, 3), ['3→1', '2→0', '2→0']);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function inspectRefineCapture(browser) {
  const context = await browser.newContext({ offline: true });
  try {
    const page = await context.newPage();
    await page.goto(new URL('../../index.html#compare', import.meta.url).href);
    for (const [side, version] of [['before', 'v4'], ['after', 'v5']]) {
      const name = version + '-traced.har';
      await page.locator('#' + side + '-input').setInputFiles(fileURLToPath(
        new URL('../../examples/refine-7132/' + name, import.meta.url)));
      await page.waitForFunction(([side, name]) => document.getElementById(side + '-name').textContent === name,
        [side, name]);
    }
    assert.ok(await page.locator('#pair-trace-note').isVisible());
    await page.locator('#compare-ignore-traceparent').check();
    const row = page.locator('tr[data-state="increased"]');
    await row.waitFor();
    assert.match(await row.innerText(), /\/api\/posts/);
    assert.deepEqual((await row.locator('.transition').allTextContents()).slice(0, 3),
      ['1→2', '0→1', '0→1']);
  } finally {
    await context.close();
  }
}

const directory = await mkdtemp(join(tmpdir(), 'echohar-browser-'));
const before = join(directory, 'before.har');
const after = join(directory, 'after.har');
const beforeZip = before + '.zip';
const afterZip = after + '.zip';
let browser;
let receipts = 0;
const server = spawn(process.execPath, [fixture, '0'], {
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const stopped = once(server, 'close');
const lines = createInterface({ input: server.stdout });
lines.on('line', line => { if (line === 'GET ' + endpoint) receipts++; });
try {
  const ready = once(lines, 'line', { signal: AbortSignal.timeout(10_000) });
  const [line] = await Promise.race([
    ready, stopped.then(([code]) => { throw Error('Storefront exited during startup: ' + code); }),
  ]);
  const origin = /^Storefront listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
  assert.ok(origin, 'Expected a loopback storefront URL.');
  browser = await chromium.launch({ executablePath: process.env.ECHOHAR_CHROME || undefined });

  let firstProduct;
  for (const [mode, path, expectedCalls] of [['before', before, 3], ['after', after, 1]]) {
    const priorReceipts = receipts;
    const product = await capture(browser, origin, mode, path);
    assert.match(product, /^Field Notes\s+\$12\.00 · In stock$/);
    if (mode === 'before') firstProduct = product;
    else assert.equal(product, firstProduct);
    assert.equal(receipts - priorReceipts, expectedCalls, 'Unexpected server receipt count.');
    const { log } = JSON.parse(await readFile(path, 'utf8'));
    assert.ok(log.entries.every(entry => new URL(entry.request.url).origin === origin));
    const hits = log.entries.filter(entry => entry.request.url === origin + endpoint);
    assert.equal(hits.length, expectedCalls);
    assert.ok(hits.every(entry => entry.request.method === 'GET' && entry.response.status === 200));
  }
  const forward = JSON.parse(compare(before, after, 'json', 0));
  assert.equal(forward.rows.length, 1);
  const row = forward.rows[0];
  assert.equal(row.state, 'reduced');
  assert.deepEqual([row.before.requests, row.after.requests], [3, 1]);
  assert.deepEqual([row.repeatDelta, row.overlapDelta], [-2, -2]);
  assert.match(compare(before, after, 'markdown', 0), /R01/);
  const reverse = JSON.parse(compare(after, before, 'json', 1));
  assert.equal(reverse.rows[0].state, 'increased');
  await inspectPair(browser, before, after);
  const oldCount = receipts;
  assert.equal(await capture(browser, origin, 'before', beforeZip), firstProduct);
  assert.equal(receipts - oldCount, 3);
  assert.equal(await capture(browser, origin, 'after', afterZip), firstProduct);
  assert.equal(receipts - oldCount, 4);
  const archived = JSON.parse(compare(beforeZip, afterZip, 'json', 0));
  assert.equal(archived.rows.find(row => row.state === 'reduced').overlapDelta, -2);
  compare(afterZip, beforeZip, 'markdown', 1);
  await inspectPair(browser, beforeZip, afterZip);
  await inspectRefineCapture(browser);
  await checkBrowserUi(browser);
  console.log('Browser check passed. Same product, 3 → 1 GETs, 2 → 0 overlaps in the offline UI. Forward gate 0, reverse gate 1.');
} finally {
  try {
    await browser?.close();
  } finally {
    lines.close();
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await stopped;
    for (const path of [before, after, beforeZip, afterZip]) await rm(path, { force: true });
    await rmdir(directory);
  }
}
