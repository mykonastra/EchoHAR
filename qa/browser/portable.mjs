// Exercise the shipped file directly. The browser context stays offline.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';

const engine = process.argv[2];
const engines = { chromium, firefox, webkit };
if (!Object.hasOwn(engines, engine)) throw Error('Choose chromium, firefox or webkit.');
const repo = new URL('../../', import.meta.url);
// On Windows, WebKit intermittently returns NotFoundError for automated disk selections.
// Exercise the same file contents there. The Linux WebKit CI job uses disk paths.
const useFileBytes = process.platform === 'win32' && engine === 'webkit';
const browser = await engines[engine].launch({
  executablePath: engine === 'chromium' ? process.env.ECHOHAR_CHROME || undefined : undefined,
});

try {
  const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 850 } });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.goto(new URL('index.html', repo).href);
  await page.locator('.group-row').first().waitFor();
  assert.equal(await page.locator('#metric-repeats').innerText(), '5');
  await page.locator('#mode-compare').click();
  await page.locator('#replay-refine').click();
  await page.locator('#pair-trace-note').waitFor();
  const option = page.locator('#compare-ignore-traceparent');
  assert.equal(await option.isChecked(), false);
  await option.focus();
  await page.keyboard.press('Space');
  const route = page.locator('tr[data-state="increased"]');
  await route.waitFor();
  assert.match(await route.innerText(), /api\/posts/);
  assert.deepEqual((await route.locator('.transition').allTextContents()).slice(0, 3), ['1→2', '0→1', '0→1']);

  for (const width of [320, 375, 768, 1280]) {
    await page.setViewportSize({ width, height: 812 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Comparison overflows horizontally at ' + width + ' CSS pixels');
    assert.ok(await route.isVisible());
  }
  for (const [side, name] of [['before', 'storefront.har'], ['after', 'storefront.after.har']]) {
    const path = fileURLToPath(new URL('examples/' + name, repo));
    const input = useFileBytes ? { name, mimeType: 'application/json', buffer: await readFile(path) } : path;
    await page.locator('#' + side + '-input').setInputFiles(input);
    await page.waitForFunction(([side, name]) => document.getElementById(side + '-name').textContent === name,
      [side, name]);
  }
  await page.locator('tr[data-state="reduced"]').waitFor();
  assert.equal(await page.locator('tr[data-state="unchanged"]').count(), 2);
  const routeButton = page.locator('tr[data-state="reduced"] .route-name');
  await routeButton.click();
  const evidence = page.locator('#route-dialog');
  assert.equal(await page.locator('#evidence-side').inputValue(), 'before');
  assert.equal(await evidence.locator('.request-table tbody tr').count(), 3);
  await page.locator('#evidence-side').selectOption('after');
  assert.match(await evidence.innerText(), /1 eligible call.*0 repeat groups/);
  await page.locator('#evidence-close').click();
  assert.ok(await evidence.isHidden());
  await page.locator('#after-input').setInputFiles({
    name: 'malformed.har', mimeType: 'application/json', buffer: Buffer.from('{'),
  });
  await page.waitForFunction(() => document.getElementById('message').textContent.includes('Could not open'));
  assert.equal(await page.locator('#after-name').innerText(), 'storefront.after.har');
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  console.log(JSON.stringify({ engine, version: browser.version(), offline: true, case: 'Refine #7132',
    transitions: ['1→2', '0→1', '0→1'], widths: [320, 375, 768, 1280], import: 'ok',
    fileInput: useFileBytes ? 'Playwright file payload' : 'disk path',
    keptValidPairAfterError: true, errors, httpRequests: requests }));
} finally {
  await browser.close();
}
