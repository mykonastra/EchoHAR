// Public reports use an allowlist. Future diagnostic fields remain local by default.
export function publicReport(result, { includeEndpoints = false } = {}) {
  const { windowMs, totalEntries, eligibleRequests, skippedEntries, repeatCount, overlapCount, repeatBytes, unknownByteCount } = result;
  return {
    schemaVersion: 1, windowMs, totalEntries, eligibleRequests, skippedEntries,
    ignoreTraceparent: result.ignoreTraceparent === true, traceSplit: result.traceSplit === true,
    ...(result.traceOverlapSplit ? { traceOverlapSplit: true } : {}),
    ...(result.unusableEntries ? { unusableEntries: result.unusableEntries } : {}),
    repeatCount, overlapCount, repeatBytes, unknownByteCount,
    unknownOverlapCount: result.unknownOverlapCount ?? 0,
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
      cacheCount: group.cacheCount,
      spanMs: group.spanMs,
      requests: group.requests.map(({ offsetMs, durationMs, status, bytes, cache, overlap, overlapUnknown }) => ({
        offsetMs, durationMs, status, bytes, cache,
        ...(overlap ? { overlap: true } : {}),
        ...(overlapUnknown ? { overlapUnknown: true } : {}),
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
    `Known transfer on repeats: **${r.repeatBytes} bytes**. Repeats with unknown transfer size: ${r.unknownByteCount}.`,
  ];
  if (r.ignoreTraceparent) lines.push('', 'Matching ignored traceparent unless the response declared it in Vary or declared Vary: *.');
  if (r.unusableEntries) {
    lines.push('', `Malformed capture entries excluded from analysis: ${r.unusableEntries}. Export a fresh capture to check those requests.`);
  }
  if (r.unknownOverlapCount) {
    lines.push('', `Repeats with indeterminate overlap due to missing durations: ${r.unknownOverlapCount}.`);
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
      lines.push(`| ${g.id} | ${g.method} | ${route}${g.count} | ${g.overlapCount} | ${g.repeatBytes} | ${g.unknownByteCount} |`);
    }
  }
  lines.push('', 'Counts describe the capture. Retries, polling and revalidation can be intentional.');
  return lines.join('\n') + '\n';
}
