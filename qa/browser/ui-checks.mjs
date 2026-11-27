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

async function checkPageAssignments(page, appUrl) {
  await page.goto('about:blank');
  await page.goto(appUrl);
  const node = selector => page.locator(selector);
  const fixture = (assigned, independentCalls) => {
    const har = capture({ perGroup: 4, duration: 80 });
    const offsets = [0, 5, 16000, 16005];
    har.log.entries.forEach((entry, i) => {
      entry.startedDateTime = new Date(start + offsets[i]).toISOString();
      if (assigned.includes(i)) entry.pageref = 'checkout';
    });
    for (let i = 0; i < independentCalls; i++) {
      const extra = structuredClone(har.log.entries[0]);
      extra.startedDateTime = new Date(start + i * 5).toISOString();
      extra.request.url = 'https://store.example/orders/0?region=independent';
      har.log.entries.push(extra);
    }
    return har;
  };
  const before = fixture([0,2], 1);
  await upload(page, 'partial-before.har', before);
  assert.equal(await node('#metric-overlap').innerText(), '0');
  assert.match(await node('#input-note').innerText(), /page for 2 eligible requests/);
  assert.match(await node('#input-note').innerText(), /Additional overlaps are possible/);
  assert.match(await node('#group-list').innerText(), /No confirmed repeat groups/);
  await node('#mode-compare').click();
  const replaceAfter = async (name, candidate) => {
    await node('#after-input').setInputFiles(payload(name, candidate));
    await loaded(page, '#after-name', name);
  };
  await replaceAfter('partial-after.har', fixture([0,1], 1));
  const uncertain = node('tr[data-state="coverage-changed"]');
  assert.equal(await uncertain.count(), 1);
  assert.equal(await uncertain.locator('.transition').count(), 0);
  assert.match(await node('#coverage-note').innerText(), /2 before, 2 after/);
  assert.equal(await node('#pair-metrics .transition').count(), 0);
  await uncertain.locator('.route-name').click();
  assert.equal(await node('#evidence-timeline tbody tr').count(), 2);
  assert.match(await node('#evidence-warning').innerText(), /confirmed groups only/);
  await node('#evidence-side').selectOption('before');
  assert.match(await node('#evidence-timeline').innerText(), /No confirmed repeat group on this side/);
  await node('#evidence-close').click();
  await replaceAfter('partial-independent.har', fixture([0,1], 2));
  const independent = node('tr[data-state="increased"]');
  assert.match(await independent.innerText(), /Increased on shared variant/);
  assert.equal(await independent.locator('.transition').count(), 0);
  await node('#pair-demo').click();
  assert.doesNotMatch(await node('#coverage-note').innerText(), /recorded page/);
}

async function checkLocalComparison(page, appUrl) {
  await page.goto('about:blank');
  await page.goto(appUrl);
  const node = selector => page.locator(selector);
  const recording = (port, count) => {
    const har = capture({ perGroup: count });
    har.log.entries.forEach((entry, i) => {
      entry.request.url = 'http://127.0.0.1:' + port + '/catalog?item=private-query';
      const spanId = (i + 1).toString(16).padStart(16, '0');
      entry.request.headers = [{ name: 'traceparent', value: '00-0123456789abcdef0123456789abcdef-' + spanId + '-01' }];
      entry._initiator = { type: 'script', stack: { callFrames: [{
        url: 'https://app.example/' + (i ? 'widget' : 'screen') + '/index.js?secret=private-source', lineNumber: 24,
      }] } };
    });
    return har;
  };
  await upload(page, 'baseline.har', recording(3101, 2));
  await node('#inspect-ignore-traceparent').check();
  await node('#window-select').selectOption('10000');
  await node('#mode-compare').click();
  await loaded(page, '#before-name', 'baseline.har');
  assert.ok(await node('#compare-ignore-traceparent').isChecked());
  assert.equal(await node('#pair-window').inputValue(), '10000');
  assert.ok(await node('#local-ports-option').isHidden());
  await node('#after-input').setInputFiles(payload('candidate.har', recording(3202, 3)));
  await loaded(page, '#after-name', 'candidate.har');
  assert.ok(await node('#local-ports-option').isVisible());
  assert.match(await node('#local-ports-note').innerText(), /127\.0\.0\.1:3101.*127\.0\.0\.1:3202/);
  const ports = node('#pair-local-ports');
  assert.equal(await ports.isChecked(), false);
  assert.equal(await node('tr[data-state="increased"]').count(), 0);
  await ports.press('Space');
  const row = node('tr[data-state="increased"]');
  await row.waitFor();
  assert.match(await row.locator('.route-origin').innerText(), /3101.*3202/);
  await row.locator('button').press('Enter');
  assert.equal(await node('#evidence-side').inputValue(), 'after');
  const timeline = node('#evidence-timeline');
  assert.match(await timeline.locator('.detail-host').first().innerText(), /:3202/);
  assert.equal(await timeline.locator('tbody tr').count(), 3);
  await timeline.locator('summary').nth(1).press('Enter');
  const location = timeline.locator('details[open] code');
  assert.equal(await location.innerText(), 'https://app.example/widget/index.js:25');
  await node('#evidence-side').selectOption('before');
  assert.match(await timeline.locator('.detail-host').first().innerText(), /:3101/);
  assert.equal(await timeline.locator('tbody tr').count(), 2);
  await page.keyboard.press('Escape');
  await node('#copy-report').click();
  assert.doesNotMatch(await node('#manual-copy').inputValue(), /127\.0\.0\.1|3101|3202|private-query|widget\/|candidate\.har/);
  await node('#after-input').setInputFiles(payload('broken.har', Buffer.from('{')));
  await page.waitForFunction(() => document.getElementById('message').textContent.includes('Could not open'));
  assert.ok(await ports.isChecked());
  await node('#replay-refine').click();
  await loaded(page,'#pair-title','Refine #7132');
  assert.ok(await node('#local-ports-option').isHidden());
  await node('#restore-pair').click();
  await loaded(page, '#after-name', 'candidate.har');
  assert.ok(await ports.isChecked());
  await node('#replay-refine').click();
  await loaded(page,'#pair-title','Refine #7132');
  await node('#after-input').setInputFiles(payload('next.har', recording(3303, 4)));
  await loaded(page, '#after-name', 'next.har');
  assert.equal(await node('#before-name').innerText(), 'baseline.har');
  assert.equal(await node('#pair-window').inputValue(), '10000');
  assert.ok(await node('#compare-ignore-traceparent').isChecked());
  assert.equal(await ports.isChecked(), false);
  assert.match(await node('#local-ports-note').innerText(), /127\.0\.0\.1:3303/);
  assert.equal(await node('tr[data-state="increased"]').count(), 0);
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

    const tied = capture();
    tied.log.entries[1].startedDateTime = tied.log.entries[0].startedDateTime;
    tied.log.entries[1].time = 0;
    tied.log.entries[1].response._transferSize = 100;
    await upload(page, 'tied.har', tied);
    assert.match(await node('#metric-bytes').textContent(), /≥\s*30\s*B/);
    assert.equal(await node('.tied-mark').count(), 2);
    assert.match(await node('#timing-note').innerText(), /no known order/);

    const partial = capture();
    partial.log.entries[1].startedDateTime = 'bad timestamp';
    await upload(page, 'partial.har', partial);
    assert.match(await node('#group-list').innerText(), /readable requests/);
    await upload(page, 'empty.har', {log:{entries:[]}});
    assert.match(await node('#group-list').innerText(), /No eligible requests/);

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
    const personal = capture({perGroup:20, transfer:87});
    const extra = capture({perGroup:2, transfer:2});
    for (const entry of extra.log.entries) entry.request.url += '&edition=two';
    personal.log.entries.push(...extra.log.entries);
    await node('#after-input').setInputFiles(payload('my-after.har', personal));
    await loaded(page, '#after-name', 'my-after.har');
    await node('#pair-window').selectOption('1000');
    const route = node('#route-changes .route-name').first();
    await route.press('Enter');
    const evidence = node('#route-dialog');
    assert.ok(await evidence.isVisible());
    assert.equal(await node('#evidence-side').inputValue(), 'after');
    assert.match(await node('#evidence-info').innerText(), /22 eligible calls.*2 repeat groups/);
    const requestRows = evidence.locator('.request-table tbody tr');
    assert.equal(await requestRows.count(), 15);
    await evidence.locator('.detail-body .pagination button').last().press('Enter');
    assert.match(await requestRows.first().innerText(), /#16/);
    assert.match(await requestRows.first().innerText(), /87 B/);
    await node('#evidence-next').press('Enter');
    assert.equal(await requestRows.count(), 2);
    assert.match(await requestRows.first().innerText(), /2 B/);
    await node('#evidence-side').selectOption('before');
    assert.match(await node('#evidence-info').innerText(), /2 eligible calls.*1 repeat group/);
    assert.match(await requestRows.first().innerText(), /30 B/);
    await page.keyboard.press('Escape');
    assert.ok(await evidence.isHidden());
    assert.ok(await route.evaluate(button=>button===document.activeElement));
    await node('#replay-refine').click();
    await loaded(page,'#pair-title','Refine #7132');
    await page.goBack();
    await loaded(page,'#after-name','my-after.har');
    assert.equal(await node('#pair-window').inputValue(), '1000');
    await page.goForward();
    await loaded(page,'#pair-title','Refine #7132');
    await node('#pair-demo').click();
    await loaded(page,'#pair-title','Demo pair');
    await node('#restore-pair').click();
    await loaded(page,'#after-name','my-after.har');
    assert.equal(await node('#before-name').innerText(), 'my-capture.har');
    assert.equal(await node('#pair-window').inputValue(), '1000');

    const incompleteBefore = capture();
    incompleteBefore.log.entries[1].startedDateTime = 'unknown';
    await node('#before-input').setInputFiles(payload('incomplete-before.har', incompleteBefore));
    await loaded(page,'#before-name','incomplete-before.har');
    await node('#after-input').setInputFiles(payload('readable-after.har', capture()));
    await loaded(page,'#after-name','readable-after.har');
    const uncertain = node('tr[data-state="input-unknown"]');
    assert.equal(await uncertain.locator('.change-label').innerText(), 'Incomplete input');
    assert.equal(await uncertain.locator('.transition').count(), 0);
    assert.match(await node('#changes-summary').innerText(), /1 incomplete input/);
    await uncertain.locator('.route-name').click();
    assert.ok(await node('#evidence-warning').isVisible());
    await node('#evidence-side').selectOption('before');
    assert.match(await node('#evidence-timeline').innerText(), /No repeat group among readable requests/);
    assert.ok(await node('#evidence-warning').isVisible());
    await node('#evidence-close').click();
    await checkLocalComparison(page, appUrl);
    await checkPageAssignments(page, appUrl);
    assert.deepEqual(errors, []);
    assert.deepEqual(remote, []);
  } finally {
    await context.close();
  }
}
