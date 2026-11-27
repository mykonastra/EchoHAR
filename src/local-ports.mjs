import { analyzeHar, varyFields } from './analyze.mjs';
import { compareResults } from './compare.mjs';

const originFields = new Set(['host', ':authority', 'origin', 'referer']);

function trimField(value) {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

function requestUrl(entry) {
  const raw = entry?.request?.url;
  if (typeof raw !== 'string') return null;
  try { return new URL(raw); } catch { return null; }
}

function localOrigin(entries) {
  let origin = null;
  for (const entry of entries) {
    const url = requestUrl(entry);
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue;
    if (url.hostname !== 'localhost' && url.hostname !== '[::1]' && !/^127(?:\.\d+){3}$/.test(url.hostname)) continue;
    if (origin && origin !== url.origin) return null;
    origin = url.origin;
  }
  return origin;
}

// Change only an exact authority or origin, retaining the rest of each value.
// A query, cookie, credential or custom header can legitimately contain a port.
function pairedValue(name, value, from, to) {
  if (name === 'host' || name === ':authority') return value === from.host ? to.host : value;
  if (name === 'origin') return value === from.origin ? to.origin : value;
  if (name === 'referer' && (value === from.origin || value.startsWith(from.origin + '/'))) {
    return to.origin + value.slice(from.origin.length);
  }
  return value;
}

function protectedPaths(entries, own, other, paths) {
  for (const entry of entries) {
    const url = requestUrl(entry);
    const fields = varyFields(entry?.response?.headers);
    const varies = fields === null || fields.some(field => originFields.has(field));
    // If the request URL is unreadable, a retained Vary has no safe route scope.
    if (!url && varies) return false;
    if (url?.origin !== own.origin) continue;
    const headers = entry.request.headers;
    // If the peer origin is already referenced here, rewriting a header could
    // collapse two different values in the same recording. Keep this path exact.
    const refersToOther = Array.isArray(headers) && headers.some(header => {
      if (typeof header?.name !== 'string' || typeof header.value !== 'string') return false;
      const value = trimField(header.value);
      return pairedValue(header.name.toLowerCase(), value, other, own) !== value;
    });
    if (varies || refersToOther) paths.add(url.pathname);
  }
  return true;
}

export function findLocalPortPair(beforeHar, afterHar) {
  const left = beforeHar?.log?.entries, right = afterHar?.log?.entries;
  if (!Array.isArray(left) || !Array.isArray(right)) return null;
  const before = localOrigin(left), after = localOrigin(right);
  if (!before || !after || before === after) return null;
  const source = new URL(before), target = new URL(after);
  if (source.protocol !== target.protocol || source.hostname !== target.hostname) return null;
  const strictPaths = new Set();
  if (!protectedPaths(left, source, target, strictPaths) || !protectedPaths(right, target, source, strictPaths)) return null;
  return { before, after, strictPaths };
}

export function comparePortPair(beforeResult, afterHar, pair) {
  const from = new URL(pair.after), to = new URL(pair.before);
  const entries = afterHar.log.entries.map(entry => {
    const url = requestUrl(entry);
    if (url?.origin !== from.origin || pair.strictPaths.has(url.pathname)) return entry;
    url.port = to.port;
    const request = { ...entry.request, url: url.href };
    if (Array.isArray(request.headers)) {
      request.headers = request.headers.map(h => {
        if (typeof h?.name !== 'string' || typeof h.value !== 'string') return h;
        const name = h.name.toLowerCase();
        if (!originFields.has(name)) return h;
        const field = trimField(h.value);
        const value = pairedValue(name, field, from, to);
        return value === field ? h : { ...h, value };
      });
    }
    return { ...entry, request };
  });
  const result = compareResults(beforeResult, analyzeHar({ log: { ...afterHar.log, entries } }, {
    windowMs: beforeResult.windowMs, ignoreTraceparent: beforeResult.ignoreTraceparent === true,
  }));
  result.pairedLocalPorts = true;
  for (const row of result.rows) {
    const url = new URL(row.endpoint);
    if (row.after.requests && url.origin === to.origin && !pair.strictPaths.has(url.pathname)) {
      const actual = from.origin + url.pathname;
      if (row.before.requests) row.afterEndpoint = actual;
      else row.endpoint = actual;
    }
  }
  return result;
}
