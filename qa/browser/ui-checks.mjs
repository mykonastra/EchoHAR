import assert from 'node:assert/strict';

const start = Date.UTC(2026, 0, 1);

function capture({ groups = 1, perGroup = 2, transfer = 30, duration = 40 } = {}) {
  const entries = Array.from({ length: groups * perGroup }, (_, i) => ({
    startedDateTime: new Date(start + i * 10).toISOString(), time: duration,
    request: { method: 'GET', url: 'https://store.example/orders/' + Math.floor(i / perGroup) + '?buyer=private', headers: [], cookies: [] },
    response: { status: 200, _transferSize: transfer },
  }));
  return { log: { entries } };
}

function payload(name, contents) {
  return { name, mimeType: 'application/json', buffer: Buffer.isBuffer(contents) ? contents : Buffer.from(JSON.stringify(contents)) };
}

async function loaded(page, selector, name) {
  await page.waitForFunction(([selector, name]) => document.querySelector(selector)?.textContent === name, [selector, name]);
}

async function upload(page, name, har) {
  await page.locator('#file-input').setInputFiles(payload(name, har));
  await loaded(page, '#capture-name', name);
}

export async function checkBrowserUi(browser, appUrl = new URL('../../index.html', import.meta.url).href) {
  const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 840 } });
  try {
    const page = await context.newPage();
    const errors = [], remote = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
    await page.addInitScript(() => {
      // Exercise the manual fallback and a pending file read without touching the OS clipboard.
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error('Clipboard blocked'); } } });
      document.execCommand = () => false;
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        if (this.name === 'unavailable.har') throw new DOMException('Unavailable file handle', 'NotFoundError');
        if (this.name === 'slow.har') await new Promise(resolve => { window.finishRead = resolve; });
        return read.call(this);
      };
    });
    await page.goto(appUrl);
    const node = selector => page.locator(selector);
    await node('#copy-report').click();
    const manual = node('#manual-copy');
    assert.ok(await manual.isVisible());
    assert.match(await manual.inputValue(), /5000 ms/);
    assert.ok(await manual.evaluate(field => document.activeElement === field && field.selectionEnd === field.value.length));
    await node('#window-select').selectOption('1000');
    assert.ok(await manual.isHidden());
    assert.equal(await manual.inputValue(), '');

    await upload(page, 'missing.har', capture({ transfer: null, duration: -1 }));
    assert.equal(await node('#metric-bytes').innerText(), 'Unknown');
    assert.equal(await node('#metric-overlap').innerText(), '0–1');
    assert.equal(await node('.bar.uncertain').count(), 1);
    assert.match(await node('#timing-note').innerText(), /missing/i);
    await upload(page, 'known-zero.har', capture({ transfer: 0, duration: 0 }));
    assert.match(await node('#metric-bytes').textContent(), /^0\s*B$/);
    assert.equal(await node('#metric-overlap').innerText(), '0');
    await node('#file-input').setInputFiles(payload('corrupt.har', Buffer.concat([
      Buffer.from('{"log":{"entries":[]},"label":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ])));
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('Could not open'));
    assert.match(await node('#message').innerText(), /UTF-8 JSON HAR/);
    assert.equal(await node('#capture-name').innerText(), 'known-zero.har');
    await node('#file-input').setInputFiles(payload('unavailable.har', capture()));
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('Could not read this file'));
    assert.match(await node('#message').innerText(), /Select the file again or choose a local copy/);
    assert.equal(await node('#capture-name').innerText(), 'known-zero.har');
    assert.equal(await node('#metric-overlap').innerText(), '0');
    assert.ok(await node('#copy-report').isEnabled());

    await node('#file-input').setInputFiles(payload('slow.har', capture()));
    await page.waitForFunction(() => typeof window.finishRead === 'function');
    assert.ok(await node('#copy-report').isDisabled());
    await upload(page, 'latest.har', capture({ groups: 34, perGroup: 48 }));
    await page.evaluate(() => window.finishRead());
    assert.equal(await node('#capture-name').innerText(), 'latest.har');
    assert.ok(await node('#copy-report').isEnabled());
    await node('#more-groups').press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.group), 'G31');
    await node('.pagination button').nth(1).press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Next');
    assert.ok((await node('.request-table tbody tr').first().innerText()).includes('#16'));

    await page.goto(appUrl + '#refine');
    await loaded(page, '#pair-title', 'Refine #7132');
    assert.ok(await node('#pair-trace-note').isVisible());
    assert.equal(await node('#compare-ignore-traceparent').isChecked(), false);
    await node('#compare-ignore-traceparent').press('Space');
    const increased = node('tr[data-state="increased"]');
    await increased.waitFor();
    for (const side of ['before','after']) {
      await node('#' + side + '-input').setInputFiles(payload('unavailable.har', capture()));
      await page.waitForFunction(side => document.querySelector('#message').textContent.includes('Could not read the ' + side + ' capture'), side);
      assert.match(await node('#message').innerText(), /Select the file again or choose a local copy/);
      assert.equal(await node('#pair-title').innerText(), 'Refine #7132');
      assert.ok(await increased.isVisible());
      assert.ok(await node('#copy-report').isEnabled());
    }
    await node('#after-input').setInputFiles(payload('bad-schema.har', {log:{entries:'invalid'}}));
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('Could not open the after capture'));
    assert.match(await node('#message').innerText(), /UTF-8 JSON HAR/);
    assert.ok(await increased.isVisible());
    assert.match(await increased.innerText(), /R01/);
    assert.match(await increased.innerText(), /\/api\/posts/);
    await node('#copy-report').click();
    assert.doesNotMatch(await manual.inputValue(), /\/api\/posts|127\.0\.0\.1/);
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 840 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await increased.isVisible());
    }
    await node('#before-input').setInputFiles(payload('my-capture.har', capture()));
    await loaded(page, '#before-name', 'my-capture.har');
    assert.ok(await node('#copy-report').isDisabled());
    assert.equal(await node('#after-name').innerText(), 'No capture selected');
    await node('#mode-inspect').click();
    await node('#mode-compare').click();
    assert.equal(await node('#before-name').innerText(), 'my-capture.har');
    assert.deepEqual(errors, []);
    assert.deepEqual(remote, []);
  } finally {
    await context.close();
  }
}
