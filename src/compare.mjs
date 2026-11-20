import { compareResourceEvidence } from './analyze.mjs';

// Repeats are detected inside each capture before matching aggregate route metrics.
const stateOrder = ['increased', 'mixed', 'timing-unknown', 'coverage-changed', 'candidate-only', 'reduced', 'baseline-only', 'no-increase', 'unchanged'];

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
    if (group.unknownOverlapCount) {
      route.metrics.unknownOverlapCount = (route.metrics.unknownOverlapCount ?? 0) + group.unknownOverlapCount;
    }
    route.metrics.repeatBytes += group.repeatBytes;
    route.metrics.unknownByteCount += group.unknownByteCount;
  }
  return index;
}

function classify(evidence) {
  if (evidence.rises && evidence.falls) return 'mixed';
  if (evidence.rises) return 'increased';
  if (evidence.imprecise && evidence.possibleRise) return 'timing-unknown';
  if (evidence.imprecise && !evidence.falls) return 'no-increase';
  return evidence.falls ? 'reduced' : 'unchanged';
}

function captureTotals({ eligibleRequests, unusableEntries, repeatCount, overlapCount, unknownOverlapCount, repeatBytes, unknownByteCount, traceSplit, traceOverlapSplit, ignoreTraceparent }) {
  return { eligibleRequests, repeatCount, overlapCount, repeatBytes, unknownByteCount,
    ...(unusableEntries ? { unusableEntries } : {}), ...(traceOverlapSplit ? { traceOverlapSplit: true } : {}),
    ...(unknownOverlapCount ? { unknownOverlapCount } : {}),
    ...(traceSplit ? { traceSplit: true } : {}), ...(ignoreTraceparent ? { ignoreTraceparent: true } : {}) };
}

export function compareResults(before, after) {
  if (before.windowMs !== after.windowMs) throw new RangeError('Both captures must use the same repeat window.');
  if (Boolean(before.ignoreTraceparent) !== Boolean(after.ignoreTraceparent)) {
    throw new RangeError('Both captures must use the same traceparent matching setting.');
  }
  const baseline = indexRoutes(before);
  const candidate = indexRoutes(after);
  const counts = { reduced: 0, increased: 0, mixed: 0, unchanged: 0, baselineOnly: 0, candidateOnly: 0, coverageChanged: 0 };
  const coverage = { beforeRoutes: baseline.size, afterRoutes: candidate.size, sharedRoutes: 0, sharedResources: 0 };
  const rows = [];
  for (const key of new Set([...baseline.keys(), ...candidate.keys()])) {
    const initial = baseline.get(key);
    const current = candidate.get(key);
    const { method, endpoint } = initial ?? current;
    const evidence = initial && current && compareResourceEvidence(before, after, method, endpoint);
    if (evidence) {
      coverage.sharedRoutes++;
      coverage.sharedResources += evidence.sharedResources;
    }
    const left = initial?.metrics ?? measurements();
    const right = current?.metrics ?? measurements();
    if (!left.repeatCount && !right.repeatCount) continue;
    const repeatDelta = evidence?.complete ? right.repeatCount - left.repeatCount : null;
    const overlapDelta = evidence?.complete && !evidence.imprecise ? right.overlapCount - left.overlapCount : null;
    const byteDelta = evidence?.complete && left.unknownByteCount === 0 && right.unknownByteCount === 0
      ? right.repeatBytes - left.repeatBytes : null;
    let state;
    if (!initial) state = 'candidate-only';
    else if (!current) state = 'baseline-only';
    else if (!evidence.complete && !evidence.rises) state = 'coverage-changed';
    else state = classify(evidence);
    const partial = evidence && !evidence.complete && evidence.rises;
    rows.push({ id: '', method, endpoint, state, ...(partial ? { partialCoverage: true } : {}),
      before: left, after: right, repeatDelta, overlapDelta, byteDelta });
    const countKey = { 'candidate-only': 'candidateOnly', 'baseline-only': 'baselineOnly',
      'coverage-changed': 'coverageChanged', 'timing-unknown': 'timingUnknown', 'no-increase': 'noIncrease' }[state] ?? state;
    counts[countKey] = (counts[countKey] ?? 0) + 1;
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

function publicMeasures({ requests, repeatCount, overlapCount, unknownOverlapCount, repeatBytes, unknownByteCount }) {
  return { requests, repeatCount, overlapCount, repeatBytes, unknownByteCount,
    ...(unknownOverlapCount ? { unknownOverlapCount } : {}) };
}

export function publicComparison(comparison, { includeEndpoints = false } = {}) {
  const { reduced, increased, mixed, unchanged, baselineOnly, candidateOnly, coverageChanged, timingUnknown, noIncrease } = comparison.counts;
  const { beforeRoutes, afterRoutes, sharedRoutes, sharedResources } = comparison.coverage;
  return {
    schemaVersion: 1,
    windowMs: comparison.windowMs,
    before: captureTotals(comparison.before),
    after: captureTotals(comparison.after),
    counts: { reduced, increased, mixed, unchanged, baselineOnly, candidateOnly, coverageChanged,
      ...(timingUnknown ? { timingUnknown } : {}), ...(noIncrease ? { noIncrease } : {}) },
    coverage: { beforeRoutes, afterRoutes, sharedRoutes, sharedResources },
    rows: comparison.rows.map(row => ({
      id: row.id, method: row.method, state: row.state,
      ...(row.partialCoverage ? { partialCoverage: true } : {}),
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
    `Eligible route coverage: ${coverage.sharedRoutes} shared, ${coverage.beforeRoutes} in baseline, ${coverage.afterRoutes} in candidate. Comparable resource variants: ${coverage.sharedResources}.`, '',
    '| Capture | Eligible requests | Repeats | Overlapping repeats | Known repeat bytes | Unknown sizes |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const [label, snapshot] of [['Baseline', before], ['Candidate', after]]) {
    lines.push(`| ${label} | ${snapshot.eligibleRequests} | ${snapshot.repeatCount} | ${snapshot.overlapCount} | ${snapshot.repeatBytes} | ${snapshot.unknownByteCount} |`);
  }
  if (before.unknownOverlapCount || after.unknownOverlapCount) {
    lines.push('', `Missing durations leave ${before.unknownOverlapCount ?? 0} baseline and ${after.unknownOverlapCount ?? 0} candidate repeat overlaps undecided. Overlap counts show confirmed occurrences.`);
  }
  if (before.unusableEntries || after.unusableEntries) {
    lines.push('', `Malformed or incomplete entries omitted: ${before.unusableEntries ?? 0} baseline, ${after.unusableEntries ?? 0} candidate. Record another capture to cover those requests.`);
  }
  if (before.ignoreTraceparent) {
    lines.push('', 'Matching ignored the traceparent request header except when protected by response Vary.');
  } else if (before.traceSplit || after.traceSplit) {
    lines.push('', 'Strict matching separated nearby calls whose only recorded request difference was traceparent. Review the calls, then rerun with --ignore-traceparent to compare them without that header.');
  }
  if (rows.length) {
    const show = options.includeEndpoints === true;
    lines.push('', `| Route | Method | ${show ? 'Endpoint | ' : ''}Result | Requests (before → after) | Repeat Δ | Overlap Δ | Repeat bytes Δ |`,
      `| --- | --- | ${show ? '--- | ' : ''}--- | ---: | ---: | ---: | ---: |`);
    const signed = n => n === null ? '—' : n > 0 ? '+' + n : String(n);
    for (const row of rows) {
      const endpoint = show ? markdownCell(row.endpoint) + ' | ' : '';
      const state = row.partialCoverage ? row.state + ' on a shared variant (partial coverage)' : row.state;
      lines.push(`| ${row.id} | ${row.method} | ${endpoint}${state} | ${row.before.requests} → ${row.after.requests} | ${signed(row.repeatDelta)} | ${signed(row.overlapDelta)} | ${signed(row.byteDelta)} |`);
    }
  } else {
    lines.push('', before.traceSplit || after.traceSplit
      ? 'No repeat groups matched the strict header settings in this window.'
      : 'Neither capture contains repeated requests in this window.');
  }
  if (rows.some(row => row.state === 'mixed')) {
    lines.push('', 'Mixed means at least one metric or resource variant increased while another decreased. Opposing changes can cancel in the route totals.');
  }
  if (coverage.sharedResources === 0) lines.push('', 'The captures contain no comparable resource variants. The regression check is inconclusive.');
  if (rows.some(row => row.state === 'no-increase')) lines.push('', 'No-increase means the timing bounds rule out a regression but do not determine the exact change.');
  lines.push('', 'Compare captures of the same action. Comparable routes must cover the same exact URLs, recorded credential and representation variants, and successful-response availability (HTTP 2xx or 304). A wildcard or malformed Vary prevents a comparison. Overlap deltas require complete overlap evidence. Byte deltas require known transfer sizes.');
  return lines.join('\n') + '\n';
}
