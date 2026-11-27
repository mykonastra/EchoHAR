// Two test runs of the same ticket widget, each served from its own ephemeral port.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const parent = resolve(process.argv[2] || tmpdir());
await mkdir(parent, { recursive: true });
const folder = await mkdtemp(join(parent, 'echohar-tickets-'));
const cli = fileURLToPath(new URL('../../bin/echohar.mjs', import.meta.url));
const endpoint = '/api/availability?section=balcony';
const servers = [];
const recordings = [];
const browser = await chromium.launch({ executablePath: process.env.ECHOHAR_CHROME || undefined });
try {
  for (const [side, copies] of [['before', 1], ['after', 3]]) {
    let receipts = 0;
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.url === endpoint) {
        receipts++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        setTimeout(() => res.end('{"remaining":2}'), 160);
      } else if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<link rel="icon" href="data:,"><h1>Tickets</h1><button>Check availability</button><output></output><script>' +
          'document.querySelector("button").onclick = async () => {' +
          'const data = await Promise.all(Array.from({length:' + copies + '}, () => fetch(' + JSON.stringify(endpoint) + ').then(r=>r.json())));' +
          'document.querySelector("output").textContent = data[0].remaining + " balcony tickets";};</script>');
      } else res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // Keep the first server open so the OS cannot reuse its port for the second.
    servers.push(server);
    const origin = 'http://127.0.0.1:' + server.address().port;
    const filename = side + '.har.zip';
    const context = await browser.newContext({ recordHar: { path: join(folder, filename), content: 'attach' } });
    try {
      const page = await context.newPage();
      await page.goto(origin);
      await page.getByRole('button', { name: 'Check availability' }).click();
      await page.getByText('2 balcony tickets', { exact: true }).waitFor();
      recordings.push({ side, filename, origin, receipts, visible: await page.locator('output').innerText() });
      assert.equal(receipts, copies);
    } finally { await context.close(); }
  }
  function comparison(before, after, paired, expected) {
    const args = ['--compare', join(folder, before.filename), join(folder, after.filename), '--format', 'json', '--fail-on-regression'];
    if (paired) args.push('--pair-local-ports');
    const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(run.status, expected, run.stderr);
    assert.doesNotMatch(run.stdout + run.stderr, /127\.0\.0\.1|availability|balcony/);
    return { exitCode: run.status, report: JSON.parse(run.stdout) };
  }
  const [before, after] = recordings;
  assert.notEqual(before.origin, after.origin);
  const strict = comparison(before, after, false, 3);
  const paired = comparison(before, after, true, 1);
  const reverse = comparison(after, before, true, 0);
  assert.equal(strict.report.coverage.sharedResources, 0);
  const row = paired.report.rows.find(r => r.state === 'increased');
  assert.deepEqual([row.before.requests, row.after.requests, row.repeatDelta, row.overlapDelta], [1, 3, 2, 2]);
  await writeFile(join(folder, 'receipts.json'), JSON.stringify({ browser: browser.version(), recordings, strict, paired, reverse }, null, 2));
  console.log('Both pages showed 2 balcony tickets. API requests: 1 → 3. Strict / paired / reversed exits: 3 / 1 / 0.');
  console.log('Recordings and receipts: ' + folder);
} finally {
  await browser.close();
  await Promise.all(servers.map(s => new Promise((done, fail) => s.close(err => err ? fail(err) : done()))));
}
