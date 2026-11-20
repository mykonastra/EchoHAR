// Analysis fields from the recorded Refine pair in examples/refine-7132.
// Constant request headers are omitted from this small offline replay.
function recordedGet(startedDateTime, time, span) {
  return {
    startedDateTime,
    time,
    request: {
      method: 'GET',
      url: 'http://127.0.0.1:53754/api/posts',
      headers: [{ name: 'traceparent', value: '00-0123456789abcdef0123456789abcdef-' + span + '-01' }],
      cookies: [],
    },
    response: { status: 200, _transferSize: 229, headers: [] },
  };
}

export const refineTraces = {
  before: { log: { entries: [
    recordedGet('2026-11-20T16:09:57.911Z', 262.15, '0000000000000001'),
  ] } },
  after: { log: { entries: [
    recordedGet('2026-11-20T16:09:58.957Z', 263.567, '0000000000000001'),
    recordedGet('2026-11-20T16:09:58.958Z', 264.781, '0000000000000002'),
  ] } },
};
