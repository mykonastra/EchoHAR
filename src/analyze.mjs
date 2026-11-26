const timestampPattern = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d:\d\d(?:\.(\d+))?(?:Z|[+-]\d\d:?\d\d)$/i;
const nsPerMs = 1_000_000n;
// Keep the full resource keys private. Equality and change direction are safe to expose.
const captureResources = new WeakMap();

export function compareResourceEvidence(before, after, method, endpoint) {
  const key = method + ' ' + endpoint;
  const initial = captureResources.get(before)?.get(key);
  const current = captureResources.get(after)?.get(key);
  if (!initial || !current) throw new TypeError('Expected original analysis results with shared resource coverage.');
  let sharedResources = 0;
  let rises = false;
  let falls = false;
  let possibleRise = false;
  let imprecise = false;
  let traceRepeats = false;
  let traceOverlaps = false;
  let traceMayHideIncrease = false;
  let inputGap = false;
  for (const [resource, left] of initial) {
    const right = current.get(resource);
    if (!right || !left.comparable || !right.comparable || left.success !== right.success ||
        left.vary.size !== right.vary.size || [...left.vary].some(name => !right.vary.has(name))) {
      traceMayHideIncrease ||= Boolean(left.traceRepeats || right?.traceRepeats);
      continue;
    }
    sharedResources++;
    // One missing row can bridge two bursts or outlast many later requests.
    // Without its details the total number of possible non-first calls is
    // a safe upper bound for either metric, regardless of group structure.
    const leftMaximum = left.missing ? left.calls + left.missing - 1 : null;
    const rightMaximum = right.missing ? right.calls + right.missing - 1 : null;
    // An unavailable response may have supplied Vary: traceparent. Counts that
    // now use a stripped trace key cannot be attributed to that key with certainty.
    const leftRepeatMin = left.uncertainTraceKey ? 0 : left.repeats;
    const rightRepeatMin = right.uncertainTraceKey ? 0 : right.repeats;
    const leftOverlapMin = left.uncertainTraceKey ? 0 : left.overlaps;
    const rightOverlapMin = right.uncertainTraceKey ? 0 : right.overlaps;
    const leftRepeatMax = leftMaximum ?? left.repeats + left.traceRepeats;
    const rightRepeatMax = rightMaximum ?? right.repeats + right.traceRepeats;
    const leftOverlapMax = leftMaximum ?? left.overlaps + left.unknown + left.traceOverlaps;
    const rightOverlapMax = rightMaximum ?? right.overlaps + right.unknown + right.traceOverlaps;
    rises ||= rightRepeatMin > leftRepeatMax || rightOverlapMin > leftOverlapMax;
    falls ||= leftRepeatMin > rightRepeatMax || leftOverlapMin > rightOverlapMax;
    possibleRise ||= rightRepeatMax > leftRepeatMin || rightOverlapMax > leftOverlapMin;
    imprecise ||= Boolean(left.unknown || right.unknown);
    traceRepeats ||= Boolean(left.traceRepeats || right.traceRepeats);
    traceOverlaps ||= Boolean(left.traceOverlaps || right.traceOverlaps);
    inputGap ||= Boolean(left.missing || right.missing);
    traceMayHideIncrease ||= Boolean(
      (left.traceRepeats || right.traceRepeats) && rightRepeatMax > left.repeats ||
      (left.traceOverlaps || right.traceOverlaps) && rightOverlapMax > left.overlaps
    );
  }
  for (const [resource, right] of current) {
    if (right.traceRepeats && !initial.has(resource)) traceMayHideIncrease = true;
  }
  return { sharedResources, complete: sharedResources === initial.size && sharedResources === current.size,
    rises, falls, possibleRise, imprecise, traceRepeats, traceOverlaps, traceMayHideIncrease, inputGap };
}

export function sameResourceCoverage(before, after, method, endpoint) {
  return compareResourceEvidence(before, after, method, endpoint).complete;
}

function timestampNs(value) {
  const parts = timestampPattern.exec(value);
  if (!parts) return null;
  const year = Number(parts[1]), month = Number(parts[2]), day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > days[month - 1] || month < 1 || month > 12) return null;
  const fraction = parts[4] ?? '';
  if (/[1-9]/.test(fraction.slice(9))) return null;
  if (value.slice(11,13) === '24' && /[1-9]/.test(fraction)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // Date.parse truncates to ms. Preserve six more decimal places for micro/nanosecond HARs.
  const extra = fraction.slice(3, 9).padEnd(6, '0');
  return BigInt(ms) * nsPerMs + BigInt(extra);
}

function compareTime(a, b) {
  if (a.start < b.start) return -1;
  if (a.start > b.start) return 1;
  return a.index - b.index;
}

function durationNs(ms) {
  if (Number.isInteger(ms)) return BigInt(ms) * nsPerMs;
  const ns = ms * 1e6;
  if (Number.isSafeInteger(ns) && ns > 0) return BigInt(ns);
  // Starts land on the ns grid. Round an interval's open end upwards so a
  // positive fraction of a nanosecond still overlaps a simultaneous start.
  const [mantissa, exponent = '0'] = String(ms).split('e');
  const [integer, fraction = ''] = mantissa.split('.');
  const coefficient = BigInt(integer + fraction);
  const shift = 6 + Number(exponent) - fraction.length;
  if (shift >= 0) return coefficient * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (coefficient + divisor - 1n) / divisor;
}

function pairsForIdentity(items, headers) {
  if (items === undefined) return undefined;
  if (!Array.isArray(items)) return null;
  const pairs = [];
  for (const item of items) {
    if (typeof item?.name !== 'string' || typeof item.value !== 'string') return null;
    pairs.push([headers ? item.name.toLowerCase() : item.name, item.value]);
  }
  // Header order across names is immaterial. Stable sort preserves repeated fields.
  if (headers) pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs;
}

function sourceLocation(frame) {
  if (typeof frame?.url !== 'string' || frame.url.length > 8192) return undefined;
  let url;
  try {
    url = new URL(frame.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const path = url.origin + url.pathname;
  if (path.length > 2048) return undefined;
  const line = frame.lineNumber;
  return Number.isSafeInteger(line) && line >= 0 && line < Number.MAX_SAFE_INTEGER
    ? path + ':' + (line + 1)
    : path;
}

function initiatorLocation(initiator) {
  let stack = initiator?.stack;
  // A single source location suffices. Bound inspection of long or malformed async chains.
  for (let depth = 0; stack && depth < 8; depth++, stack = stack.parent) {
    if (!Array.isArray(stack.callFrames)) continue;
    for (const frame of stack.callFrames.slice(0, 32)) {
      const location = sourceLocation(frame);
      if (location) return location;
    }
  }
  return initiator?.type === 'parser' ? sourceLocation(initiator) : undefined;
}

const fieldName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

function varyFields(headers) {
  if (headers === undefined) return [];
  if (!Array.isArray(headers)) return null;
  const vary = new Set();
  for (const header of headers) {
    if (typeof header?.name !== 'string') return null;
    if (header.name.toLowerCase() !== 'vary') continue;
    if (typeof header.value !== 'string') return null;
    for (const token of header.value.split(',')) {
      const name = token.trim().toLowerCase();
      if (name === '*' || !fieldName.test(name)) return null;
      vary.add(name);
    }
  }
  return [...vary].sort();
}

function gapScope(entry) {
  const method = entry?.request?.method;
  if (method !== 'GET' && method !== 'HEAD') return '*';
  try {
    const url = new URL(entry.request.url);
    url.hash = '';
    return method + ' ' + url.href;
  } catch {
    return method;
  }
}

function addUnassignedGap(gaps, entry) {
  const key = gapScope(entry);
  if (!gaps.has(key)) gaps.set(key, { count: 0, vary: new Set(), wildcard: false, success: false });
  const scope = gaps.get(key);
  scope.count++;
  const fields = varyFields(entry?.response?.headers);
  if (fields === null) scope.wildcard = true;
  else for (const name of fields) scope.vary.add(name);
  const status = entry?.response?.status;
  scope.success ||= Number.isInteger(status) && ((status >= 200 && status < 300) || status === 304);
}

function parseRequest(entry, index) {
  const request = entry?.request;
  // null is a deliberate scope exclusion; undefined means the row could not be audited.
  if (typeof request?.method !== 'string' || !request.method) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  if (request.postData != null || (Number.isSafeInteger(request.bodySize) && request.bodySize > 0)) return null;
  if (typeof request.url !== 'string') return undefined;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(request.url.trim())?.[1].toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') return null;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (request.bodySize != null && (!Number.isSafeInteger(request.bodySize) || request.bodySize < -1)) return undefined;
  url.hash = '';
  const headers = pairsForIdentity(request.headers, true);
  if (headers === null) return undefined;
  for (const [name, value] of headers ?? []) {
    if (name === 'transfer-encoding') return null;
    if (name !== 'content-length') continue;
    const length = value.trim();
    if (!/^\d+$/.test(length)) return undefined;
    if (!/^0+$/.test(length)) return null;
  }
  const cookies = pairsForIdentity(request.cookies, false);
  if (cookies === null || (entry.pageref !== undefined && typeof entry.pageref !== 'string')) return undefined;
  // Even when its time is unusable, a signed request and its response can
  // still establish Vary protection or the availability of that resource.
  const start = typeof entry.startedDateTime === 'string' ? timestampNs(entry.startedDateTime) : null;

  const response = entry.response;
  const status = response?.status;
  const bytes = response?._transferSize;
  const cacheFlag = entry._fromCache ?? response?._fromCache;
  const key = fields => JSON.stringify([entry.pageref, request.method, url.href, fields, cookies]);
  const identity = key(headers);
  const vary = varyFields(response?.headers);
  const protectedVary = vary === null || vary.includes('traceparent');
  const hasTrace = headers?.some(([name]) => name === 'traceparent');
  const plainHeaders = hasTrace ? headers.filter(([name]) => name !== 'traceparent') : headers;
  const traceIdentity = hasTrace ? key(plainHeaders) : identity;
  // Custom headers can select a tenant, credential or representation. Keep every
  // recorded field private, excluding only the known tracing header when safe.
  // Response order must not change which private resource receives repeat counts.
  // All recorded request fields already distinguish possible Vary-selected values.
  const resourceKey = JSON.stringify([request.method, url.href, cookies, plainHeaders]);
  return {
    identity, traceIdentity, hasTrace, protectedVary, resourceKey,
    strictResourceKey: hasTrace ? JSON.stringify([request.method, url.href, cookies, headers]) : resourceKey,
    vary,
    method: request.method, url: url.href,
    endpoint: url.origin + url.pathname,
    initiator: initiatorLocation(entry._initiator),
    index,
    start,
    durationMs: Number.isFinite(entry.time) && entry.time >= 0 ? entry.time : null,
    status: Number.isInteger(status) && (status === 0 || (status >= 100 && status <= 599)) ? status : null,
    bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
    cache: status === 304 || cacheFlag === true || cacheFlag === 'disk' || cacheFlag === 'memory' ||
      response?._fromDiskCache === true || response?._fromMemoryCache === true ||
      entry._fromDiskCache === true || entry._fromMemoryCache === true,
  };
}

function forEachCluster(records, windowNs, visit) {
  records.sort(compareTime);
  let begin = 0;
  for (let end = 1; end <= records.length; end++) {
    if (end < records.length && records[end].start - records[end - 1].start <= windowNs) continue;
    if (end - begin >= 2) visit(begin, end);
    begin = end;
  }
}

// Rows with the same recorded start have no known chronological ordering.
// Count what every ordering guarantees, and what at least one ordering permits.
function measureTiming(records, begin, end, visit) {
  let latestKnownEnd = records[begin].start;
  let earlierDurationMissing = false;
  let overlaps = 0, possible = 0;
  for (let at = begin; at < end;) {
    const start = records[at].start;
    const active = start < latestKnownEnd;
    const maybeActive = earlierDurationMissing;
    let next = at;
    let positive = 0, missing = 0;
    while (next < end && records[next].start === start) {
      const duration = records[next++].durationMs;
      if (duration === null) missing++;
      else if (duration > 0) {
        positive++;
        const finish = start + durationNs(duration);
        if (finish > latestKnownEnd) latestKnownEnd = finish;
      }
    }
    const count = next - at;
    overlaps += active ? count : Math.max(0, positive - 1);
    if (active || maybeActive) possible += count;
    else if (positive || missing) possible += count - 1;
    visit?.(at, next, active, maybeActive, positive + missing);
    earlierDurationMissing ||= missing > 0;
    at = next;
  }
  return { overlaps, possible };
}

// Compare each strict cluster with its most permissive trace-only grouping.
// Keep both bounds on the specific resource, so a trace change on another
// resource cannot discredit an independently observed regression.
function traceAmbiguity(byIdentity, traceCandidates, windowNs) {
  if (!traceCandidates.size) return {};
  const candidates = new Map();
  for (const records of byIdentity.values()) {
    for (const record of records) {
      if (!traceCandidates.has(record.traceIdentity)) continue;
      if (!candidates.has(record.traceIdentity)) candidates.set(record.traceIdentity, []);
      candidates.get(record.traceIdentity).push(record);
    }
  }
  let traceSplit = false;
  let traceOverlapSplit = false;
  for (const records of candidates.values()) {
    forEachCluster(records, windowNs, (begin, end) => {
      let strictRepeats = 0, strictPossible = 0;
      for (let i = begin; i < end; i++) {
        strictRepeats += records[i].clusterRepeats ?? 0;
        strictPossible += records[i].clusterPossible ?? 0;
      }
      const extraRepeats = end - begin - 1 - strictRepeats;
      if (!extraRepeats) return;
      const extraOverlaps = measureTiming(records, begin, end).possible - strictPossible;
      records[begin].resourceStats.traceRepeats += extraRepeats;
      records[begin].resourceStats.traceOverlaps += extraOverlaps;
      traceSplit = true;
      traceOverlapSplit ||= extraOverlaps > 0;
    });
  }
  return { ...(traceSplit ? { traceSplit: true } : {}), ...(traceOverlapSplit ? { traceOverlapSplit: true } : {}) };
}

function summarizeCluster(records, begin, end) {
  const first = records[begin];
  const count = end - begin;
  const group = {
    id: '', method: first.method, endpoint: first.endpoint, count, repeatCount: count - 1,
    overlapCount: 0, repeatBytes: 0, unknownByteCount: 0, cacheCount: 0,
    spanMs: Number(records[end - 1].start - first.start) / 1e6, requests: [],
  };
  const timing = measureTiming(records, begin, end, (at, next, active, maybeActive, possibleActiveStarts) => {
    const tied = next - at > 1;
    if (tied) group.tiedStarts = true;
    let largestFirst = null;
    for (let i = at; i < next; i++) {
      const { start, durationMs, status, bytes, cache, initiator } = records[i];
      if (at === begin) {
        if (bytes !== first.bytes) group.ambiguousTransfer = true;
        if (bytes !== null && (largestFirst === null || bytes > largestFirst)) largestFirst = bytes;
      }
      if (bytes === null) group.unknownByteCount++;
      else group.repeatBytes += bytes;
      if (cache) group.cacheCount++;
      const request = { offsetMs: Number(start - first.start) / 1e6, durationMs, status, bytes, cache };
      if (tied) request.tiedStart = true;
      if (active) request.overlap = true;
      else if (maybeActive || possibleActiveStarts > Number(durationMs === null || durationMs > 0)) {
        request.overlapUnknown = true;
      }
      if (initiator) request.initiator = initiator;
      group.requests.push(request);
    }
    // Any earliest request could be the original. Excluding the largest known
    // transfer yields a lower bound valid for every order of that first batch.
    if (at === begin) {
      if (largestFirst === null) group.unknownByteCount--;
      else group.repeatBytes -= largestFirst;
    }
  });
  group.overlapCount = timing.overlaps;
  const unknown = timing.possible - timing.overlaps;
  if (unknown) group.unknownOverlapCount = unknown;
  first.resourceStats.repeats += group.repeatCount;
  first.resourceStats.overlaps += group.overlapCount;
  first.resourceStats.unknown += unknown;
  first.clusterRepeats = group.repeatCount;
  first.clusterPossible = timing.possible;
  return { group, start: first.start, index: first.index };
}

/** Find nearby requests that match on the fields actually present in a HAR capture. */
export function analyzeHar(har, { windowMs = 5000, ignoreTraceparent = false } = {}) {
  if (!Number.isSafeInteger(windowMs) || windowMs < 0) {
    throw new RangeError('windowMs must be a nonnegative integer in milliseconds.');
  }
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) throw new TypeError('Expected a HAR object with a log.entries array.');
  const byIdentity = new Map();
  const windowNs = BigInt(windowMs) * nsPerMs;
  const resources = new Map();
  const traceCandidates = new Set();
  const protectedCohorts = new Set();
  const gaps = new Map();
  const noGaps = [];
  const identified = [];
  let eligibleRequests = 0;
  let unusableEntries = 0;
  for (let i = 0; i < entries.length; i++) {
    const row = parseRequest(entries[i], i);
    if (row === undefined) {
      unusableEntries++;
      addUnassignedGap(gaps, entries[i]);
    }
    if (!row) continue;
    if (row.start === null) unusableEntries++;
    else eligibleRequests++;
    if (row.protectedVary) protectedCohorts.add(row.resourceKey);
    identified.push(row);
  }
  for (const row of identified) {
    // A Vary on either response protects the entire otherwise matching cohort.
    // This keeps identical requests together even when their response metadata differs.
    const possibleGaps = gaps.size
      ? [gaps.get('*'), gaps.get(row.method), gaps.get(row.method + ' ' + row.url)].filter(Boolean) : noGaps;
    const protectedTrace = protectedCohorts.has(row.resourceKey) ||
      possibleGaps.some(g => g.wildcard || g.vary.has('traceparent'));
    const identity = ignoreTraceparent && !protectedTrace ? row.traceIdentity : row.identity;
    if (row.start !== null) {
      if (!byIdentity.has(identity)) byIdentity.set(identity, []);
      byIdentity.get(identity).push(row);
      if (!ignoreTraceparent && row.hasTrace && !protectedTrace) traceCandidates.add(row.traceIdentity);
    }
    const key = row.method + ' ' + row.endpoint;
    if (!resources.has(key)) resources.set(key, new Map());
    const urls = resources.get(key);
    const successful = (row.status >= 200 && row.status < 300) || row.status === 304;
    const resourceKey = protectedTrace ? row.strictResourceKey : row.resourceKey;
    if (!urls.has(resourceKey)) {
      const missing = possibleGaps.reduce((total, gap) => total + gap.count, 0);
      urls.set(resourceKey, { comparable: true, vary: new Set(), success: false, repeats: 0, overlaps: 0,
        unknown: 0, traceRepeats: 0, traceOverlaps: 0, calls: 0, missing, possibleGaps });
    }
    row.resourceStats = urls.get(resourceKey);
    if (row.start === null) row.resourceStats.missing++;
    else row.resourceStats.calls++;
    if (possibleGaps.length && row.hasTrace && !protectedTrace) row.resourceStats.uncertainTraceKey = true;
    if (row.vary === null) row.resourceStats.comparable = false;
    else for (const name of row.vary) row.resourceStats.vary.add(name);
    row.resourceStats.success ||= successful;
  }
  if (unusableEntries) {
    for (const variants of resources.values()) {
      for (const [key, resource] of variants) {
        // An untimed-only signature supplies policy but never counts as a
        // comparable observation of a request inside the selected window.
        if (!resource.calls) { variants.delete(key); continue; }
        for (const gap of resource.possibleGaps) {
          if (gap.wildcard || (gap.success && !resource.success) ||
              [...gap.vary].some(name => !resource.vary.has(name))) resource.comparable = false;
        }
      }
    }
  }

  const clusters = [];
  // Keep singleton routes visible when comparing captures. A missing route and a
  // route that ran exactly once carry different evidence about a proposed fix.
  const routeCoverage = new Map();
  for (const records of byIdentity.values()) {
    const { method, endpoint } = records[0];
    const key = method + ' ' + endpoint;
    const route = routeCoverage.get(key);
    if (route) route.count += records.length;
    else routeCoverage.set(key, { method, endpoint, count: records.length });
    if (records.length < 2) continue;
    forEachCluster(records, windowNs, (begin, end) => {
      clusters.push(summarizeCluster(records, begin, end));
    });
  }
  clusters.sort((a, b) => b.group.repeatBytes - a.group.repeatBytes ||
    b.group.repeatCount - a.group.repeatCount || compareTime(a, b));
  const trace = traceAmbiguity(byIdentity, traceCandidates, windowNs);
  if (trace.traceSplit) {
    for (const [key, variants] of resources) {
      for (const resource of variants.values()) {
        if (resource.traceRepeats) { routeCoverage.get(key).traceSplit = true; break; }
      }
    }
  }
  const result = {
    windowMs, totalEntries: entries.length, eligibleRequests, skippedEntries: entries.length - eligibleRequests,
    ...(ignoreTraceparent ? { ignoreTraceparent: true } : {}),
    ...(unusableEntries ? { unusableEntries } : {}),
    ...trace,
    routes: [...routeCoverage.values()], groups: [],
    repeatCount: 0, overlapCount: 0, repeatBytes: 0, unknownByteCount: 0,
  };
  captureResources.set(result, resources);
  for (const { group } of clusters) {
    group.id = 'G' + String(result.groups.length + 1).padStart(2, '0');
    result.groups.push(group);
    result.repeatCount += group.repeatCount;
    result.overlapCount += group.overlapCount;
    if (group.unknownOverlapCount) result.unknownOverlapCount = (result.unknownOverlapCount ?? 0) + group.unknownOverlapCount;
    result.repeatBytes += group.repeatBytes;
    result.unknownByteCount += group.unknownByteCount;
    if (group.ambiguousTransfer) result.ambiguousTransfer = true;
    if (group.tiedStarts) result.tiedStarts = true;
  }
  return result;
}
