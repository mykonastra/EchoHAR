const timestampPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/i;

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

function parseRequest(entry, index) {
  const request = entry?.request;
  if (request?.method !== 'GET' && request?.method !== 'HEAD') return null;
  if (entry.pageref !== undefined && typeof entry.pageref !== 'string') return null;
  if (request.postData != null || request.bodySize > 0) return null;
  if (typeof request.url !== 'string' || typeof entry.startedDateTime !== 'string') return null;
  if (!timestampPattern.test(entry.startedDateTime)) return null;
  const start = Date.parse(entry.startedDateTime);
  if (!Number.isFinite(start)) return null;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  const headers = pairsForIdentity(request.headers, true);
  const cookies = pairsForIdentity(request.cookies, false);
  if (headers === null || cookies === null) return null;
  if (headers?.some(([name, value]) => name === 'transfer-encoding' ||
      (name === 'content-length' && !/^0+$/.test(value.trim())))) return null;

  const response = entry.response;
  const status = response?.status;
  const bytes = response?._transferSize;
  const cacheFlag = entry._fromCache ?? response?._fromCache;
  return {
    identity: JSON.stringify([entry.pageref, request.method, url.href, headers, cookies]),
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

function summarizeCluster(records, begin, end) {
  const first = records[begin];
  const count = end - begin;
  const group = {
    id: '', method: first.method, endpoint: first.endpoint, count, repeatCount: count - 1,
    overlapCount: 0, repeatBytes: 0, unknownByteCount: 0, cacheCount: 0,
    spanMs: records[end - 1].start - first.start, requests: [],
  };
  let latestKnownEnd = -Infinity;
  for (let i = begin; i < end; i++) {
    const { start, durationMs, status, bytes, cache } = records[i];
    const offsetMs = start - first.start;
    if (offsetMs < latestKnownEnd) group.overlapCount++;
    if (durationMs !== null) latestKnownEnd = Math.max(latestKnownEnd, offsetMs + durationMs);
    if (i > begin) {
      if (bytes === null) group.unknownByteCount++;
      else group.repeatBytes += bytes;
    }
    if (cache) group.cacheCount++;
    const request = { offsetMs, durationMs, status, bytes, cache };
    if (records[i].initiator) request.initiator = records[i].initiator;
    group.requests.push(request);
  }
  return { group, firstStart: first.start, firstIndex: first.index };
}

/** Find nearby requests that match on the fields actually present in a HAR capture. */
export function analyzeHar(har, { windowMs = 5000 } = {}) {
  if (!Number.isSafeInteger(windowMs) || windowMs < 0) {
    throw new RangeError('windowMs must be a nonnegative integer in milliseconds.');
  }
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) throw new TypeError('Expected a HAR object with a log.entries array.');
  const byIdentity = new Map();
  let eligibleRequests = 0;
  for (let i = 0; i < entries.length; i++) {
    const row = parseRequest(entries[i], i);
    if (!row) continue;
    const { identity, ...record } = row;
    if (!byIdentity.has(identity)) byIdentity.set(identity, []);
    byIdentity.get(identity).push(record);
    eligibleRequests++;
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
    records.sort((a, b) => a.start - b.start || a.index - b.index);
    let begin = 0;
    for (let end = 1; end <= records.length; end++) {
      if (end < records.length && records[end].start - records[end - 1].start <= windowMs) continue;
      if (end - begin >= 2) clusters.push(summarizeCluster(records, begin, end));
      begin = end;
    }
  }
  clusters.sort((a, b) => b.group.repeatBytes - a.group.repeatBytes ||
    b.group.repeatCount - a.group.repeatCount || a.firstStart - b.firstStart || a.firstIndex - b.firstIndex);
  const result = {
    windowMs, totalEntries: entries.length, eligibleRequests, skippedEntries: entries.length - eligibleRequests,
    routes: [...routeCoverage.values()], groups: [],
    repeatCount: 0, overlapCount: 0, repeatBytes: 0, unknownByteCount: 0,
  };
  for (const { group } of clusters) {
    group.id = 'G' + String(result.groups.length + 1).padStart(2, '0');
    result.groups.push(group);
    result.repeatCount += group.repeatCount;
    result.overlapCount += group.overlapCount;
    result.repeatBytes += group.repeatBytes;
    result.unknownByteCount += group.unknownByteCount;
  }
  return result;
}
