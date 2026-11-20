import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeHar } from '../src/analyze.mjs';
import { compareResults, publicComparison } from '../src/compare.mjs';
import { refineTraces } from '../src/refine-case.mjs';

test('one-click replay yields the same measurements and verdicts as the original HARs', () => {
  const captures = ['v4', 'v5'].map(version => JSON.parse(readFileSync(
    new URL('../examples/refine-7132/' + version + '-traced.har', import.meta.url), 'utf8')));
  for (const ignoreTraceparent of [false, true]) {
    const options = { ignoreTraceparent };
    const before = analyzeHar(captures[0], options);
    const after = analyzeHar(captures[1], options);
    const embeddedBefore = analyzeHar(refineTraces.before, options);
    const embeddedAfter = analyzeHar(refineTraces.after, options);
    assert.deepEqual(embeddedBefore, before);
    assert.deepEqual(embeddedAfter, after);
    assert.deepEqual(publicComparison(compareResults(embeddedBefore, embeddedAfter)),
      publicComparison(compareResults(before, after)));
  }
});
