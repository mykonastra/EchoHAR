// Repeats are detected inside each capture before matching aggregate route metrics.
const stateOrder = ['increased', 'mixed', 'candidate-only', 'reduced', 'baseline-only', 'unchanged'];

function routeKey(method, endpoint) {
  return method + ' ' + endpoint;
}

function measurements(requests = 0) {
  return { requests, repeatCount: 0, overlapCount: 0, repeatBytes: 0, unknownByteCount: 0 };
}

function indexRoutes(result) {
  if (!Array.isArray(result.routes) || !Array.isArray(result.groups)) {
    throw new TypeError('Comparison requires local analysis results with route coverage.');
  }
  const index = new Map();
  for (const { method, endpoint, count } of result.routes) {
    index.set(routeKey(method, endpoint), { method, endpoint, metrics: measurements(count) });
  }
  for (const group of result.groups) {
    const route = index.get(routeKey(group.method, group.endpoint));
    if (!route) throw new TypeError('A repeated group has no matching route coverage.');
    route.metrics.repeatCount += group.repeatCount;
    route.metrics.overlapCount += group.overlapCount;
    route.metrics.repeatBytes += group.repeatBytes;
    route.metrics.unknownByteCount += group.unknownByteCount;
  }
  return index;
}

function classify(repeats, overlaps) {
  if (repeats === 0 && overlaps === 0) return 'unchanged';
  if (repeats <= 0 && overlaps <= 0) return 'reduced';
  if (repeats >= 0 && overlaps >= 0) return 'increased';
  return 'mixed';
}

function captureTotals({ eligibleRequests, repeatCount, overlapCount, repeatBytes, unknownByteCount }) {
  return { eligibleRequests, repeatCount, overlapCount, repeatBytes, unknownByteCount };
}

export function compareResults(before, after) {
  if (before.windowMs !== after.windowMs) throw new RangeError('Both captures must use the same repeat window.');
  const baseline = indexRoutes(before);
  const candidate = indexRoutes(after);
  const counts = { reduced: 0, increased: 0, mixed: 0, unchanged: 0, baselineOnly: 0, candidateOnly: 0 };
  const coverage = { beforeRoutes: baseline.size, afterRoutes: candidate.size, sharedRoutes: 0 };
  const rows = [];
  for (const key of new Set([...baseline.keys(), ...candidate.keys()])) {
    const initial = baseline.get(key);
    const current = candidate.get(key);
    if (initial && current) coverage.sharedRoutes++;
    const left = initial?.metrics ?? measurements();
    const right = current?.metrics ?? measurements();
    if (!left.repeatCount && !right.repeatCount) continue;
    const shared = Boolean(initial && current);
    const repeatDelta = shared ? right.repeatCount - left.repeatCount : null;
    const overlapDelta = shared ? right.overlapCount - left.overlapCount : null;
    const byteDelta = shared && left.unknownByteCount === 0 && right.unknownByteCount === 0
      ? right.repeatBytes - left.repeatBytes : null;
    let state;
    if (!initial) state = 'candidate-only';
    else if (!current) state = 'baseline-only';
    else state = classify(repeatDelta, overlapDelta);
    const { method, endpoint } = initial ?? current;
    rows.push({ id: '', method, endpoint, state, before: left, after: right, repeatDelta, overlapDelta, byteDelta });
    const countKey = state === 'candidate-only' ? 'candidateOnly' : state === 'baseline-only' ? 'baselineOnly' : state;
    counts[countKey]++;
  }
  rows.sort((a, b) => {
    const priority = stateOrder.indexOf(a.state) - stateOrder.indexOf(b.state) ||
      Math.abs(b.overlapDelta ?? 0) - Math.abs(a.overlapDelta ?? 0) ||
      Math.abs(b.repeatDelta ?? 0) - Math.abs(a.repeatDelta ?? 0);
    if (priority) return priority;
    const left = routeKey(a.method, a.endpoint);
    const right = routeKey(b.method, b.endpoint);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  rows.forEach((row, index) => { row.id = 'R' + String(index + 1).padStart(2, '0'); });
  return { windowMs: before.windowMs, before: captureTotals(before), after: captureTotals(after), coverage, rows, counts };
}

function publicMeasures({ requests, repeatCount, overlapCount, repeatBytes, unknownByteCount }) {
  return { requests, repeatCount, overlapCount, repeatBytes, unknownByteCount };
}

export function publicComparison(comparison, { includeEndpoints = false } = {}) {
  const { reduced, increased, mixed, unchanged, baselineOnly, candidateOnly } = comparison.counts;
  const { beforeRoutes, afterRoutes, sharedRoutes } = comparison.coverage;
  return {
    schemaVersion: 1,
    windowMs: comparison.windowMs,
    before: captureTotals(comparison.before),
    after: captureTotals(comparison.after),
    counts: { reduced, increased, mixed, unchanged, baselineOnly, candidateOnly },
    coverage: { beforeRoutes, afterRoutes, sharedRoutes },
    rows: comparison.rows.map(row => ({
      id: row.id, method: row.method, state: row.state,
      ...(includeEndpoints ? { endpoint: row.endpoint } : {}),
      before: publicMeasures(row.before), after: publicMeasures(row.after),
      repeatDelta: row.repeatDelta, overlapDelta: row.overlapDelta, byteDelta: row.byteDelta,
    })),
  };
}

function markdownCell(value) {
  return value.replace(/[\r\n\t]/g, ' ').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\|`*_\[\]()!~]/g, c => '\\' + c);
}

export function formatComparisonMarkdown(comparison, options = {}) {
  const { before, after, coverage, rows, windowMs } = publicComparison(comparison, options);
  const lines = [
    '## EchoHAR · Capture comparison', '',
    `Repeat window: ${windowMs} ms. Deltas use candidate minus baseline.`, '',
    `Eligible route coverage: ${coverage.sharedRoutes} shared, ${coverage.beforeRoutes} in baseline, ${coverage.afterRoutes} in candidate.`, '',
    '| Capture | Eligible requests | Repeats | Overlapping repeats | Known repeat bytes | Unknown sizes |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const [label, snapshot] of [['Baseline', before], ['Candidate', after]]) {
    lines.push(`| ${label} | ${snapshot.eligibleRequests} | ${snapshot.repeatCount} | ${snapshot.overlapCount} | ${snapshot.repeatBytes} | ${snapshot.unknownByteCount} |`);
  }
  if (rows.length) {
    const show = options.includeEndpoints === true;
    lines.push('', `| Route | Method | ${show ? 'Endpoint | ' : ''}Result | Requests (before → after) | Repeat Δ | Overlap Δ | Repeat bytes Δ |`,
      `| --- | --- | ${show ? '--- | ' : ''}--- | ---: | ---: | ---: | ---: |`);
    const signed = n => n === null ? '—' : n > 0 ? '+' + n : String(n);
    for (const row of rows) {
      const endpoint = show ? markdownCell(row.endpoint) + ' | ' : '';
      lines.push(`| ${row.id} | ${row.method} | ${endpoint}${row.state} | ${row.before.requests} → ${row.after.requests} | ${signed(row.repeatDelta)} | ${signed(row.overlapDelta)} | ${signed(row.byteDelta)} |`);
    }
  } else {
    lines.push('', 'Neither capture contains repeated requests in this window.');
  }
  lines.push('', 'Routes combine calls with the same method, origin and path. Compare captures of the same user action. A one-sided route has no comparable observation. Byte deltas require known sizes for every repeat on both sides.');
  return lines.join('\n') + '\n';
}
