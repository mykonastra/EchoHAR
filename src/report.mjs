// Public reports use an allowlist. Future diagnostic fields remain local by default.
export function publicReport(result, { includeEndpoints = false } = {}) {
  const { windowMs, totalEntries, eligibleRequests, skippedEntries, repeatCount, overlapCount, repeatBytes, unknownByteCount } = result;
  return {
    schemaVersion: 1, windowMs, totalEntries, eligibleRequests, skippedEntries,
    ignoreTraceparent: result.ignoreTraceparent === true, traceSplit: result.traceSplit === true,
    ...(result.traceOverlapSplit ? { traceOverlapSplit: true } : {}),
    ...(result.unusableEntries ? { unusableEntries: result.unusableEntries } : {}),
    ...(result.unassignedPageEntries ? { unassignedPageEntries: result.unassignedPageEntries } : {}),
    ...(result.pageOverlapUncertain ? { pageOverlapUncertain: true } : {}),
    repeatCount, overlapCount, repeatBytes, unknownByteCount,
    unknownOverlapCount: result.unknownOverlapCount ?? 0,
    ...(result.ambiguousTransfer ? { ambiguousTransfer: true } : {}),
    ...(result.tiedStarts ? { tiedStarts: true } : {}),
    groups: result.groups.map(group => ({
      id: group.id,
      method: group.method,
      ...(includeEndpoints ? { endpoint: group.endpoint } : {}),
      count: group.count,
      repeatCount: group.repeatCount,
      overlapCount: group.overlapCount,
      unknownOverlapCount: group.unknownOverlapCount ?? 0,
      repeatBytes: group.repeatBytes,
      unknownByteCount: group.unknownByteCount,
      ...(group.ambiguousTransfer ? { ambiguousTransfer: true } : {}),
      ...(group.tiedStarts ? { tiedStarts: true } : {}),
      cacheCount: group.cacheCount,
      spanMs: group.spanMs,
      requests: group.requests.map(({ offsetMs, durationMs, status, bytes, cache, overlap, overlapUnknown, tiedStart }) => ({
        offsetMs, durationMs, status, bytes, cache,
        ...(overlap ? { overlap: true } : {}),
        ...(overlapUnknown ? { overlapUnknown: true } : {}),
        ...(tiedStart ? { tiedStart: true } : {}),
      })),
    })),
  };
}

function escapeCell(value) {
  return value.replace(/[\r\n\t]/g, ' ').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\|`*_\[\]()!~]/g, c => '\\' + c);
}

export function formatMarkdown(result, options = {}) {
  const r = publicReport(result, options);
  const quantity = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
  const lines = [
    '## EchoHAR · Repeated request report',
    '',
    `Analyzed ${quantity(r.eligibleRequests, 'eligible request')} out of ${quantity(r.totalEntries, 'entry', 'entries')} with a ${r.windowMs} ms window.`,
    '',
    `**${quantity(r.repeatCount, 'repeat')}** in ${quantity(r.groups.length, 'group')}. ${r.overlapCount} started while an earlier request in the group was still in flight.`,
    r.ambiguousTransfer
      ? `Known transfer on repeats: **at least ${r.repeatBytes} bytes**. Up to ${r.unknownByteCount} repeats have unknown size. Tied starts make the first transfer ambiguous.`
      : `Known transfer on repeats: **${r.repeatBytes} bytes**. Repeats with unknown transfer size: ${r.unknownByteCount}.`,
  ];
  if (!r.eligibleRequests) lines.push('', 'No eligible GET or HEAD requests were available. There is insufficient evidence to check overlap for this action.');
  if (r.unassignedPageEntries) {
    lines.push('', `Requests missing a page reference: ${r.unassignedPageEntries}. These requests count toward traffic totals but cannot establish a repeat group.`);
    if (r.pageOverlapUncertain) lines.push('Some could belong to the same page as another in-flight request. The capture cannot settle those overlaps.');
  }
  if (r.ignoreTraceparent) lines.push('', 'Matching ignored traceparent unless the response declared it in Vary or declared Vary: *.');
  if (r.unusableEntries) {
    lines.push('', `Malformed capture entries excluded from analysis: ${r.unusableEntries}. Export a fresh capture to check those requests.`);
  }
  if (r.unknownOverlapCount) {
    lines.push('', `Additional possible overlaps: ${r.unknownOverlapCount}. The capture leaves their timing or start order uncertain.`);
  }
  if (r.traceSplit) {
    lines.push('', 'Traceparent values split otherwise matching requests within the repeat window. Run again with `--ignore-traceparent` to inspect them together.');
  }
  if (r.groups.length) {
    const show = options.includeEndpoints === true;
    lines.push('', `| Group | Method | ${show ? 'Endpoint | ' : ''}Requests | Overlapping repeats | Known repeat bytes | Unknown sizes |`,
      `| --- | --- | ${show ? '--- | ' : ''}---: | ---: | ---: | ---: |`);
    for (const g of r.groups) {
      const route = show ? escapeCell(g.endpoint) + ' | ' : '';
      const overlaps = g.unknownOverlapCount ? g.overlapCount + '–' + (g.overlapCount + g.unknownOverlapCount) : g.overlapCount;
      lines.push(`| ${g.id} | ${g.method} | ${route}${g.count} | ${overlaps} | ${g.ambiguousTransfer ? '≥ ' : ''}${g.repeatBytes} | ${g.ambiguousTransfer ? '≤ ' : ''}${g.unknownByteCount} |`);
    }
  }
  lines.push('', 'Counts describe the capture. Retries, polling and revalidation can be intentional.');
  return lines.join('\n') + '\n';
}
