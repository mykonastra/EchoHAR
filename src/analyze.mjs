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
  for (const [resource, left] of initial) {
    const right = current.get(resource);
    if (!right || !left.comparable || !right.comparable || left.success !== right.success) continue;
    if (left.vary.size !== right.vary.size || [...left.vary].some(name => !right.vary.has(name))) continue;
    sharedResources++;
    rises ||= right.repeats > left.repeats || right.overlaps > left.overlaps + left.unknown;
    falls ||= right.repeats < left.repeats || left.overlaps > right.overlaps + right.unknown;
    possibleRise ||= right.overlaps + right.unknown > left.overlaps;
    imprecise ||= Boolean(left.unknown || right.unknown);
  }
  return { sharedResources, complete: sharedResources === initial.size && sharedResources === current.size,
    rises, falls, possibleRise, imprecise };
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
  if (typeof entry.startedDateTime !== 'string') return undefined;
  const start = timestampNs(entry.startedDateTime);
  if (start === null) return undefined;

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
    method: request.method,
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

// A strict capture is ambiguous when a trace header is the sole difference
// between otherwise matching calls inside the user's selected time window.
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
  for (const records of candidates.values()) {
    records.sort(compareTime);
    let previous = null;
    let latestEnd = records[0].start;
    let unknownPriorEnd = false;
    for (const row of records) {
      if (!previous || row.start - previous.start > windowNs) {
        latestEnd = row.start;
        unknownPriorEnd = false;
      } else if (previous.identity !== row.identity) {
        traceSplit = true;
      }
      // Only an overlap that strict grouping could not already see matters to an
      // overlap-only budget. Known disjoint spans can still differ in repeat count.
      if (!row.possibleStrictOverlap && (row.start < latestEnd || unknownPriorEnd)) {
        return { traceSplit: true, traceOverlapSplit: true };
      }
      if (row.durationMs === null) unknownPriorEnd = true;
      else {
        const end = row.start + durationNs(row.durationMs);
        if (end > latestEnd) latestEnd = end;
      }
      previous = row;
    }
  }
  return traceSplit ? { traceSplit: true } : {};
}

function summarizeCluster(records, begin, end) {
  const first = records[begin];
  const count = end - begin;
  const group = {
    id: '', method: first.method, endpoint: first.endpoint, count, repeatCount: count - 1,
    overlapCount: 0, repeatBytes: 0, unknownByteCount: 0, cacheCount: 0,
    spanMs: Number(records[end - 1].start - first.start) / 1e6, requests: [],
  };
  let latestKnownEnd = first.start;
  let earlierDurationMissing = false;
  let unknownOverlaps = 0;
  for (let i = begin; i < end; i++) {
    const { start, durationMs, status, bytes, cache } = records[i];
    const offsetMs = Number(start - first.start) / 1e6;
    const overlaps = start < latestKnownEnd;
    const unknownOverlap = !overlaps && earlierDurationMissing;
    records[i].possibleStrictOverlap = overlaps || unknownOverlap;
    if (overlaps) group.overlapCount++;
    if (unknownOverlap) unknownOverlaps++;
    if (durationMs === null) earlierDurationMissing = true;
    else {
      const endTime = start + durationNs(durationMs);
      if (endTime > latestKnownEnd) latestKnownEnd = endTime;
    }
    if (i > begin) {
      if (bytes === null) group.unknownByteCount++;
      else group.repeatBytes += bytes;
      const stats = records[i].resourceStats;
      stats.repeats++;
      if (overlaps) stats.overlaps++;
      if (unknownOverlap) stats.unknown++;
    }
    if (cache) group.cacheCount++;
    const request = { offsetMs, durationMs, status, bytes, cache };
    if (overlaps) request.overlap = true;
    if (unknownOverlap) request.overlapUnknown = true;
    if (records[i].initiator) request.initiator = records[i].initiator;
    group.requests.push(request);
  }
  if (unknownOverlaps) group.unknownOverlapCount = unknownOverlaps;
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
  const eligible = [];
  let unusableEntries = 0;
  for (let i = 0; i < entries.length; i++) {
    const row = parseRequest(entries[i], i);
    if (row === undefined) unusableEntries++;
    if (!row) continue;
    if (row.protectedVary) protectedCohorts.add(row.resourceKey);
    eligible.push(row);
  }
  for (const row of eligible) {
    // A Vary on either response protects the entire otherwise matching cohort.
    // This keeps identical requests together even when their response metadata differs.
    const protectedTrace = protectedCohorts.has(row.resourceKey);
    const identity = ignoreTraceparent && !protectedTrace ? row.traceIdentity : row.identity;
    if (!byIdentity.has(identity)) byIdentity.set(identity, []);
    byIdentity.get(identity).push(row);
    if (!ignoreTraceparent && row.hasTrace && !protectedTrace) traceCandidates.add(row.traceIdentity);
    const key = row.method + ' ' + row.endpoint;
    if (!resources.has(key)) resources.set(key, new Map());
    const urls = resources.get(key);
    const successful = (row.status >= 200 && row.status < 300) || row.status === 304;
    const resourceKey = protectedTrace ? row.strictResourceKey : row.resourceKey;
    if (!urls.has(resourceKey)) {
      urls.set(resourceKey, { comparable: true, vary: new Set(), success: false, repeats: 0, overlaps: 0, unknown: 0 });
    }
    row.resourceStats = urls.get(resourceKey);
    if (row.vary === null) row.resourceStats.comparable = false;
    else for (const name of row.vary) row.resourceStats.vary.add(name);
    row.resourceStats.success ||= successful;
  }
  const eligibleRequests = eligible.length;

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
    records.sort(compareTime);
    let begin = 0;
    for (let end = 1; end <= records.length; end++) {
      if (end < records.length && records[end].start - records[end - 1].start <= windowNs) continue;
      if (end - begin >= 2) clusters.push(summarizeCluster(records, begin, end));
      begin = end;
    }
  }
  clusters.sort((a, b) => b.group.repeatBytes - a.group.repeatBytes ||
    b.group.repeatCount - a.group.repeatCount || compareTime(a, b));
  const result = {
    windowMs, totalEntries: entries.length, eligibleRequests, skippedEntries: entries.length - eligibleRequests,
    ...(ignoreTraceparent ? { ignoreTraceparent: true } : {}),
    ...(unusableEntries ? { unusableEntries } : {}),
    ...traceAmbiguity(byIdentity, traceCandidates, windowNs),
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
  }
  return result;
}
