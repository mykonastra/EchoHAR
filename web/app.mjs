import { analyzeHar } from '../src/analyze.mjs';
import { parseCaptureBytes, CaptureArchiveError } from '../src/capture.mjs';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';
import { refineTraces } from '../src/refine-case.mjs';
import { formatMarkdown } from '../src/report.mjs';
import { compareResults, formatComparisonMarkdown } from '../src/compare.mjs';
import { findLocalPortPair, comparePortPair } from '../src/local-ports.mjs';

;(() => {
  const get = id => document.getElementById(id);
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const number = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
  const quantity = (count, singular, plural = singular + 's') =>
    number.format(count) + ' ' + (count === 1 ? singular : plural);
  const size = bytes => {
    if (bytes == null) return 'Unknown';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let scaled = bytes;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
      scaled /= 1024;
      unit++;
    }
    return number.format(scaled) + ' ' + units[unit];
  };
  const durationNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 3 });
  const time = ms => ms == null ? 'Unknown' : ms > 0 && ms < 0.001 ? '<0.001 ms' : durationNumber.format(ms) + ' ms';
  const parts = endpoint => {
    try {
      const url = new URL(endpoint);
      return { path: url.pathname, origin: url.origin };
    } catch {
      return { path: endpoint, origin: '' };
    }
  };
  const empty = (title, hint) => {
    const block = make('div', 'empty-state');
    block.append(make('p', '', title), make('p', '', hint));
    return block;
  };
  const message = text => {
    get('manual-copy').hidden = true;
    get('manual-copy').value = '';
    get('message').textContent = text;
    get('message').hidden = !text;
  };
  const announce = text => { get('update-status').textContent = text; };
  class CaptureReadError extends Error {}
  const decodeCapture = async file => {
    let bytes;
    try {
      bytes = await file.arrayBuffer();
    } catch (cause) {
      throw new CaptureReadError('File bytes unavailable.', { cause });
    }
    return parseCaptureBytes(new Uint8Array(bytes));
  };
  function fileErrorMessage(error, target) {
    if (error instanceof CaptureArchiveError) return error.message;
    if (error instanceof CaptureReadError) {
      return 'Could not read ' + target + '. Select the file again or choose a local copy.';
    }
    return 'Could not open ' + target + '. Choose a UTF-8 JSON HAR with a log.entries array.';
  }

  let currentHar;
  let prefillBefore = false;
  let result;
  let currentId;
  let filter = 'all';
  let visibleGroups = 30;
  let requestPage = 0;
  let readTicket = 0;
  let reading = false;
  let copyTicket = 0;
  let mode = 'inspect';
  let pair = { before: null, after: null };
  let pairExample = 'storefront';
  let savedComparison;
  let localPorts;
  let comparison;
  let visibleRoutes = 40;
  const sides = ['before', 'after'];
  const pairReads = { before: 0, after: 0 };
  const pairReading = { before: false, after: false };
  const pairMessages = { before: '', after: '' };
  const pageSize = 15;
  const filters = document.querySelectorAll('[data-filter]');

  function updateCopyControl() {
    get('copy-report').disabled = mode === 'compare'
      ? !comparison || pairReading.before || pairReading.after
      : reading;
  }

  function pairMessage(side, value) {
    pairMessages[side] = value;
    message(sides.map(name => pairMessages[name]).filter(Boolean).join(' '));
  }

  function overlapRange(stats) {
    const confirmed = number.format(stats.overlapCount);
    return stats.unknownOverlapCount
      ? confirmed + '–' + number.format(stats.overlapCount + stats.unknownOverlapCount)
      : confirmed;
  }

  function showTraceNote(note, ignored, split) {
    note.hidden = !ignored && !split;
    note.textContent = ignored
      ? 'Matching ignores eligible traceparent differences. Responses that vary by traceparent still use strict matching.'
      : split ? 'Trace headers separate otherwise matching calls. Enable Ignore traceparent to recheck potential repeats.' : '';
  }

  function inspectResult(har) {
    return analyzeHar(har, {
      windowMs: Number(get('window-select').value),
      ignoreTraceparent: get('inspect-ignore-traceparent').checked,
    });
  }

  function showSummary() {
    showTraceNote(get('trace-note'), get('inspect-ignore-traceparent').checked, result.traceSplit);
    get('source-detail').textContent = quantity(result.totalEntries, 'entry', 'entries') + ' · ' + number.format(result.eligibleRequests) + ' eligible';
    get('metric-groups').textContent = number.format(result.groups.length);
    get('metric-repeats').textContent = number.format(result.repeatCount);
    get('metric-overlap').textContent = overlapRange(result);
    const transfer = transferTotal(result);
    const lastSpace = transfer.lastIndexOf(' ');
    get('metric-bytes').replaceChildren(...(lastSpace < 0 ? [transfer] : [
      document.createTextNode(transfer.slice(0, lastSpace)), make('small', '', transfer.slice(lastSpace + 1)),
    ]));
    get('timing-note').hidden = !result.unknownOverlapCount && !result.tiedStarts;
    get('timing-note').textContent = [
      result.unknownOverlapCount && quantity(result.unknownOverlapCount, 'possible overlap') +
        ' unresolved because of missing durations or tied start times.',
      result.tiedStarts && 'Requests with the same recorded start time have no known order.',
    ].filter(Boolean).join(' ');
    get('input-note').hidden = !result.unusableEntries && !result.unassignedPageEntries;
    get('input-note').textContent = [
      result.unusableEntries && 'Incomplete input: ' + quantity(result.unusableEntries, 'potentially eligible entry', 'potentially eligible entries') + ' could not be read.',
      result.unassignedPageEntries && 'The capture does not identify the page for ' + quantity(result.unassignedPageEntries, 'eligible request') +
        '. These requests count toward eligible calls. Repeat groups include only requests that can be assigned to a page.',
      result.pageOverlapUncertain && 'Additional overlaps are possible. Record one page at a time to check them.',
    ].filter(Boolean).join(' ');
    get('byte-note').hidden = !result.unknownByteCount && !result.ambiguousTransfer;
    const unknown = result.unknownByteCount;
    get('byte-note').textContent = [
      unknown && 'Transfer total excludes ' + quantity(unknown, 'repeat') + ' with unknown size.',
      result.ambiguousTransfer && 'Tied first requests have different sizes. Repeat transfer shows the known lower bound.',
    ].filter(Boolean).join(' ');
  }

  function showGroups() {
    const matching = filter === 'all' ? result.groups : result.groups.filter(group => group.overlapCount > 0);
    const displayed = matching.slice(0, visibleGroups);
    if (!displayed.some(group => group.id === currentId)) {
      currentId = displayed[0]?.id;
      requestPage = 0;
    }
    filters.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
    const list = get('group-list');
    list.replaceChildren();
    for (const group of displayed) {
      const { path } = parts(group.endpoint);
      const row = make('button', 'group-row');
      row.type = 'button';
      row.dataset.group = group.id;
      row.title = group.method + ' ' + group.endpoint + ' (' + group.id + ')';
      row.setAttribute('aria-label', row.title + ', ' + group.count + ' requests');
      row.setAttribute('aria-pressed', String(group.id === currentId));
      const first = make('span', 'group-first');
      first.append(make('span', 'method', group.method), make('span', 'group-path', path));
      const meta = make('span', 'group-meta');
      const count = group.id + ' · ' + number.format(group.count) + ' requests';
      meta.append(make('span', '', count), make('span', '', transferTotal(group)));
      row.append(first, meta);
      row.addEventListener('click', () => {
        currentId = group.id;
        requestPage = 0;
        list.querySelectorAll('.group-row').forEach(button => button.setAttribute('aria-pressed', String(button === row)));
        showInspector(group);
        announce('Showing request timeline for ' + group.id + '.');
      });
      list.append(row);
    }
    if (!displayed.length) list.append(inspectEmpty());
    get('more-groups').hidden = displayed.length >= matching.length;
    showInspector(displayed.find(group => group.id === currentId));
  }

  function inspectEmpty() {
    if (!result.eligibleRequests) return empty('No eligible requests to inspect', result.unusableEntries
      ? 'Some entries could not be read. Export a fresh capture of the action.'
      : 'Record the action with HTTP(S) GET or HEAD requests, then open that capture.');
    if (filter === 'overlap') return empty('No confirmed overlapping groups', 'Select All groups to inspect the other requests.');
    if (result.traceSplit) return empty('No strict repeat groups', 'Trace headers differ. Enable Ignore traceparent to recheck.');
    if (result.unassignedPageEntries) return empty('No confirmed repeat groups', 'Some requests have no recorded page. Record one page at a time to check for repeats.');
    if (result.unusableEntries) return empty('No repeats among readable requests', 'Export a fresh capture to check the omitted entries.');
    return empty('No repeated requests', 'Try a wider repeat window or inspect another capture.');
  }

  function showInspector(group, inspector = get('inspector'), page = requestPage) {
    if (inspector.id === 'inspector') get('group-id').textContent = group?.id ?? '';
    if (!group) {
      inspector.replaceChildren(empty('No group selected', 'Request timing and transfer details appear here when a group matches.'));
      return;
    }
    const { path, origin } = parts(group.endpoint);
    const body = make('div', 'detail-body');
    const title = make('div', 'endpoint-heading');
    title.append(make('span', 'method', group.method), make('h3', '', path));
    body.append(title, make('p', 'detail-host', origin));
    if (group.tiedStarts && inspector.id === 'evidence-timeline') {
      body.append(make('p', 'detail-host', 'Rows with the same recorded start time have no known order.'));
    }
    const plot = make('div', 'plot');
    plot.setAttribute('aria-hidden', 'true');
    const head = make('div', 'plot-head');
    const legend = make('div', 'legend');
    const uncertainRows = group.unknownOverlapCount || group.tiedStarts && group.requests.some(request => request.overlapUnknown);
    const labels = uncertainRows ? ['Request', 'Overlap', 'Uncertain'] : ['Request', 'Overlap'];
    for (const label of labels) {
      const key = make('span');
      key.className = 'key-' + label.toLowerCase();
      key.append(make('i'), document.createTextNode(label));
      legend.append(key);
    }
    head.append(make('span', 'plot-title', 'Time from first request'), legend);
    plot.append(head);
    const tableWrap = make('div', 'table-wrap');
    const table = make('table', 'request-table');
    table.setAttribute('aria-label', 'Requests in group ' + group.id);
    const headers = make('tr');
    const columns = ['Request', 'Start', 'Duration', 'HTTP', 'Transfer'];
    const hasSource = group.requests.some(request => Boolean(request.initiator));
    if (hasSource) {
      table.classList.add('has-source');
      columns.push('Called from');
    }
    for (const label of columns) {
      const th = make('th', '', label);
      th.scope = 'col';
      if (label === 'Called from') th.className = 'source-heading';
      headers.append(th);
    }
    const thead = make('thead');
    thead.append(headers);
    const rows = make('tbody');
    table.append(thead, rows);
    tableWrap.append(table);
    const limit = Math.max(1, group.requests.reduce((stop, request) => Math.max(stop, request.offsetMs + (request.durationMs ?? 0)), 0));
    const firstIndex = page * pageSize;
    const lastIndex = Math.min(group.requests.length, firstIndex + pageSize);
    for (let index = firstIndex; index < lastIndex; index++) {
      const request = group.requests[index];
      const overlapping = request.overlap;
      const label = '#' + (index + 1);
      const plotRow = make('div', 'plot-row');
      const track = make('div', 'track');
      const bar = make('i', 'bar' + (request.overlapUnknown ? ' uncertain' : overlapping ? ' is-overlap' : '') +
        (request.durationMs == null ? ' unknown' : ''));
      bar.style.left = 'min(' + (100 * request.offsetMs / limit) + '%, calc(100% - 3px))';
      if (request.durationMs != null) bar.style.width = (100 * request.durationMs / limit) + '%';
      track.append(bar);
      plotRow.append(make('span', 'plot-index', label), track);
      plot.append(plotRow);
      const row = make('tr');
      const req = make('td', '', label);
      if (request.tiedStart) req.append(make('span', 'tied-mark', 'Tied start'));
      if (request.overlapUnknown) req.append(make('span', 'sr-only', ' overlap uncertain'));
      else if (overlapping) req.append(make('span', 'sr-only', ' overlapping'));
      const transfer = make('td', '', size(request.bytes));
      if (request.cache) transfer.append(make('span', 'cached', request.status === 304 ? 'revalidated' : 'cached'));
      const status = make('td', '', request.status === 0 ? '—' : request.status ?? 'Unknown');
      if (request.status === 0) {
        status.title = 'No HTTP response status recorded';
        status.append(make('span', 'sr-only', ' No HTTP response status recorded'));
      }
      row.append(req, make('td', '', time(request.offsetMs)), make('td', '', time(request.durationMs)), status, transfer);
      if (hasSource) {
        const source = request.initiator;
        const cell = make('td', 'call-site');
        if (source) {
          const name = source.slice(source.lastIndexOf('/') + 1) || source;
          const location = /^(.*?)(:\d+(?::\d+)?)$/.exec(name);
          const details = make('details', 'source-location');
          const filename = make('summary', 'source-name');
          filename.append(make('span', 'script-file', location ? location[1] : name));
          if (location) filename.append(make('span', 'script-line', location[2]));
          filename.title = source;
          filename.setAttribute('aria-label', 'Full call site for ' + name);
          details.append(filename, make('code', 'source-full', source));
          cell.append(make('span', 'mobile-source-label', 'Called from '), details);
        } else {
          cell.textContent = '—';
          cell.classList.add('missing-source');
        }
        row.append(cell);
      }
      rows.append(row);
    }
    const axis = make('div', 'axis');
    axis.append(make('span', '', '0 ms'), make('span', '', time(limit)));
    plot.append(axis);
    body.append(plot, tableWrap);
    if (group.requests.length > pageSize) {
      const pagination = make('div', 'pagination');
      for (const [label, delta, disabled] of [['Previous', -1, firstIndex === 0], ['Next', 1, lastIndex === group.requests.length]]) {
        const button = make('button', 'more-button', label);
        button.type = 'button';
        button.disabled = disabled;
        button.addEventListener('click', () => {
          const next = page + delta;
          if (inspector.id === 'inspector') requestPage = next;
          showInspector(group, inspector, next);
          const controls = inspector.querySelectorAll('.pagination button');
          const sameDirection = controls[delta < 0 ? 0 : 1];
          (sameDirection.disabled ? controls[delta < 0 ? 1 : 0] : sameDirection).focus();
          announce('Showing requests ' + (next * pageSize + 1) + ' through ' + Math.min(group.requests.length, (next + 1) * pageSize) + '.');
        });
        pagination.append(button);
      }
      pagination.append(make('span', '', (firstIndex + 1) + '–' + lastIndex + ' of ' + group.requests.length));
      body.append(pagination);
    }
    inspector.replaceChildren(body);
  }

  function useCapture(har, name, isDemo) {
    const next = inspectResult(har);
    currentHar = har;
    prefillBefore = !isDemo;
    result = next;
    currentId = undefined;
    visibleGroups = 30;
    requestPage = 0;
    filter = 'all';
    get('capture-name').textContent = name;
    get('load-demo').hidden = isDemo;
    get('copy-label').textContent = 'Copy report';
    copyTicket++;
    message('');
    showSummary();
    showGroups();
    if (!isDemo) announce('Loaded ' + name + '. ' + quantity(next.groups.length, 'repeat group') + '.');
  }

  function useDemo() {
    readTicket++;
    reading = false;
    useCapture(typeof demoHar === 'function' ? demoHar() : demoHar, 'Demo capture', true);
    updateCopyControl();
  }

  async function readFile(file) {
    if (!file) return;
    const ticket = ++readTicket;
    reading = true;
    copyTicket++;
    updateCopyControl();
    message('Reading ' + file.name + '…');
    try {
      const har = await decodeCapture(file);
      if (ticket !== readTicket) return;
      useCapture(har, file.name, false);
    } catch (error) {
      if (ticket === readTicket) message(fileErrorMessage(error, 'this file') + ' Still showing ' + get('capture-name').textContent + '.');
    } finally {
      if (ticket === readTicket) {
        reading = false;
        updateCopyControl();
      }
    }
  }

  function transition(before, after) {
    const line = make('span', 'transition');
    line.append(make('span', 'old-value', before), make('span', 'transition-arrow', '→'), make('span', '', after));
    return line;
  }

  function observations(before, after) {
    const block = make('span', 'observations');
    for (const [label, value] of [['Before', before], ['After', after]]) {
      const line = make('span');
      line.append(make('small', '', label + ' '), document.createTextNode(value));
      block.append(line);
    }
    return block;
  }

  function transferTotal(stats) {
    if (stats.ambiguousTransfer) return '≥ ' + size(stats.repeatBytes);
    if (!stats.unknownByteCount) return size(stats.repeatBytes);
    return stats.unknownByteCount < stats.repeatCount ? '≥ ' + size(stats.repeatBytes) : 'Unknown';
  }

  const stateLabels = {
    reduced: 'Reduced', increased: 'Increased', mixed: 'Mixed', unchanged: 'Unchanged', 'no-increase': 'No increase',
    'baseline-only': 'Before only', 'candidate-only': 'After only', 'coverage-changed': 'Coverage changed', 'timing-unknown': 'Timing unknown',
    'trace-unknown': 'Trace ambiguity', 'input-unknown': 'Incomplete input',
  };
  const stateCountKeys = { 'baseline-only': 'baselineOnly', 'candidate-only': 'candidateOnly', 'coverage-changed': 'coverageChanged', 'timing-unknown': 'timingUnknown', 'no-increase': 'noIncrease', 'trace-unknown': 'traceUnknown', 'input-unknown': 'inputUnknown' };
  const routeColumns = [
    ['Eligible calls', stats => number.format(stats.requests)],
    ['Repeats', stats => number.format(stats.repeatCount)],
    ['Overlaps', overlapRange],
    ['Repeat transfer', transferTotal],
  ];

  function showRoutes() {
    const outlet = get('route-changes');
    get('more-routes').hidden = !comparison || visibleRoutes >= comparison.rows.length;
    const coverage = comparison?.coverage;
    const unmatched = coverage && (coverage.sharedRoutes === 0 || coverage.sharedRoutes < Math.max(coverage.beforeRoutes, coverage.afterRoutes));
    const partial = comparison?.rows.some(row => row.partialCoverage);
    const changed = comparison?.counts.coverageChanged;
    const noSharedResource = coverage?.sharedResources === 0;
    const timing = comparison?.counts.timingUnknown || comparison?.before.unknownOverlapCount || comparison?.after.unknownOverlapCount;
    const trace = comparison?.counts.traceUnknown;
    const transfer = comparison?.before.ambiguousTransfer || comparison?.after.ambiguousTransfer;
    const unusable = comparison?.before.unusableEntries || comparison?.after.unusableEntries;
    const unassigned = comparison?.before.unassignedPageEntries || comparison?.after.unassignedPageEntries;
    const mixed = comparison?.counts.mixed;
    const note = get('coverage-note');
    note.hidden = !unmatched && !changed && !timing && !trace && !transfer && !mixed && !unusable && !unassigned && !partial && !noSharedResource;
    note.textContent = [
        coverage?.sharedRoutes === 0 && 'Inconclusive comparison. The two captures share no eligible routes. Record the same interaction in both runs.',
        noSharedResource && coverage.sharedRoutes > 0 && 'Inconclusive comparison. Shared paths contain no comparable resource variants.',
        partial && 'A shared resource variant regressed. Other variants changed coverage, so whole-route deltas are unavailable.',
        changed && (unassigned ? 'Some resource variants could not be matched across the two recordings.' :
          'Coverage changed on a shared route. The requested resources or their successful responses differ between recordings. Read the counts for each capture separately.'),
        unmatched && coverage.sharedRoutes > 0 && 'Some routes were observed in only one capture.',
        timing && 'Missing durations or tied starts leave some overlaps uncertain. Ranges show confirmed through possible counts.',
        trace && 'Different trace headers could explain the observed change. Review the requests before enabling Ignore traceparent.',
        transfer && 'Tied first requests have different sizes. The repeat transfer shown for that capture is a lower bound.',
        mixed && 'Mixed means increases and decreases occurred in this route, including changes on different resources that can cancel in the totals.',
        unusable && 'Incomplete input: some potentially eligible entries could not be read. Before: ' +
          number.format(comparison.before.unusableEntries || 0) + '. After: ' + number.format(comparison.after.unusableEntries || 0) + '.',
        unassigned && 'Eligible requests with no recorded page: ' + number.format(comparison.before.unassignedPageEntries || 0) + ' before, ' +
          number.format(comparison.after.unassignedPageEntries || 0) + ' after. They are included in eligible calls and excluded from repeat groups.',
        (comparison?.before.pageOverlapUncertain || comparison?.after.pageOverlapUncertain) && 'Additional overlaps are possible. Record one page at a time to check them.',
        comparison?.counts.inputUnknown && 'For routes marked Incomplete input, omitted entries could change the direction of the comparison.',
      ].filter(Boolean).join(' ');
    get('pair-coverage').textContent = coverage ? [
      quantity(coverage.beforeRoutes, 'route') + ' before', quantity(coverage.afterRoutes, 'route') + ' after',
      coverage.sharedRoutes + ' shared', quantity(coverage.sharedResources, 'comparable resource variant'),
    ].join(' · ') : '';
    get('changes-summary').textContent = comparison ? Object.entries(stateLabels).flatMap(([state, label]) => {
      const count = comparison.counts[stateCountKeys[state] || state];
      return count ? [count + ' ' + label.toLowerCase()] : [];
    }).join(' · ') : '';
    if (!comparison) {
      const missing = pair.before ? 'after' : 'before';
      outlet.replaceChildren(empty('Choose the ' + missing + ' capture', 'Record the same interaction in both runs to compare their requests.'));
      return;
    }
    if (!comparison.rows.length) {
      const split = comparison.before.traceSplit || comparison.after.traceSplit;
      let state;
      if (!comparison.before.eligibleRequests || !comparison.after.eligibleRequests) {
        state = empty('Too little data to compare', 'Both captures need eligible HTTP(S) GET or HEAD requests from the same action.');
      } else if (unassigned) {
        state = empty('No confirmed repeat groups', 'Some requests have no recorded page. Record one page at a time to check for repeats.');
      } else if (!coverage.sharedResources) {
        state = empty('No comparable resources', 'Record both runs with the same URL, headers and test data.');
      } else if (split) {
        state = empty('No strict repeat groups', 'Trace headers differ. Enable Ignore traceparent to recheck.');
      } else if (unusable) {
        state = empty('No repeats among readable requests', 'Export fresh captures to check the omitted entries.');
      } else state = empty('Neither capture contains a repeat group', 'Try a wider repeat window or choose another pair of captures.');
      outlet.replaceChildren(state);
      return;
    }
    const table = make('table', 'compare-table');
    table.setAttribute('aria-label', 'Route changes from before to after');
    const header = make('tr');
    for (const label of ['Route', 'Change', ...routeColumns.map(([label]) => label)]) {
      const th = make('th', '', label);
      th.scope = 'col';
      header.append(th);
    }
    const head = table.createTHead();
    head.append(header);
    const body = table.createTBody();
    for (const route of comparison.rows.slice(0, visibleRoutes)) {
      const tr = make('tr');
      tr.dataset.state = route.state;
      const endpoint = make('th', 'route-name-cell');
      endpoint.scope = 'row';
      const { origin, path } = parts(route.endpoint);
      const afterOrigin = route.afterEndpoint && parts(route.afterEndpoint).origin;
      const observedOrigin = afterOrigin && afterOrigin !== origin && route.after.requests
        ? (route.before.requests ? origin + ' → ' + afterOrigin : afterOrigin) : origin;
      const routeName = make('button', 'route-name');
      routeName.type = 'button';
      routeName.setAttribute('aria-haspopup', 'dialog');
      routeName.setAttribute('aria-label', 'Inspect repeat groups for ' + route.method + ' ' + path + ' · ' + observedOrigin);
      routeName.addEventListener('click', () => openEvidence(route));
      routeName.append(make('span', 'method', route.method), make('span', '', path));
      endpoint.append(routeName, make('span', 'route-origin', route.id + ' · ' + observedOrigin));
      const state = make('td', 'route-state');
      state.append(make('span', 'change-label ' + route.state, route.partialCoverage ? stateLabels[route.state] + ' on shared variant' : stateLabels[route.state]));
      tr.append(endpoint, state);
      for (const [label, format] of routeColumns) {
        const cell = make('td', 'route-value');
        const before = route.before?.requests ? format(route.before) : '—';
        const after = route.after?.requests ? format(route.after) : '—';
        const comparable = route.repeatDelta !== null &&
          (label !== 'Overlaps' || route.overlapDelta !== null) &&
          (label !== 'Repeat transfer' || route.byteDelta !== null);
        cell.append(make('span', 'mobile-label', label), comparable ? transition(before, after) : observations(before, after));
        tr.append(cell);
      }
      body.append(tr);
    }
    outlet.replaceChildren(table);
  }

  function openEvidence(route) {
    const dialog = get('route-dialog');
    const selector = get('evidence-side');
    const timeline = get('evidence-timeline');
    const groups = {};
    selector.replaceChildren();
    for (const side of sides) {
      const endpoint = side === 'after' ? (route.afterEndpoint ?? route.endpoint) : route.endpoint;
      groups[side] = pair[side].result.groups.filter(group => group.method === route.method && group.endpoint === endpoint);
      const label = side === 'before' ? 'Before' : 'After';
      const option = make('option', '', label + ' · ' + pair[side].name);
      option.value = side;
      selector.append(option);
    }
    selector.value = groups.after.length ? 'after' : 'before';
    let index = 0;
    function showGroup() {
      const side = selector.value;
      const available = groups[side];
      const group = available[index];
      const pageGap = pair[side].result.unassignedPageEntries && (route.state === 'coverage-changed' || route.partialCoverage);
      const warning = get('evidence-warning');
      warning.hidden = route.state !== 'input-unknown' && !pageGap;
      warning.textContent = [
        route.state === 'input-unknown' && 'Only readable requests appear here. Omitted entries could change the result for this route. Record the action again to verify it.',
        pageGap && 'This capture contains requests with no recorded page. The timeline shows confirmed groups only.',
      ].filter(Boolean).join(' ');
      get('evidence-groups').hidden = available.length < 2;
      get('evidence-prev').disabled = index === 0;
      get('evidence-next').disabled = index + 1 >= available.length;
      get('evidence-position').textContent = (index + 1) + ' of ' + number.format(available.length);
      get('evidence-info').textContent = quantity(route[side].requests, 'eligible call') + ' on this route · ' +
        quantity(available.length, 'repeat group') + (group ? ' · ' + group.id : '');
      if (group) showInspector(group, timeline, 0);
      else {
        const readableOnly = route.state === 'input-unknown' && pair[side].result.unusableEntries;
        timeline.replaceChildren(empty(readableOnly ? 'No repeat group among readable requests' :
          pageGap ? 'No confirmed repeat group on this side' : 'No repeat group on this side',
          'Switch captures to see the matching repeated requests.'));
      }
    }
    selector.onchange = () => { index = 0; showGroup(); };
    const move = direction => {
      index += direction;
      showGroup();
      const current = get(direction < 0 ? 'evidence-prev' : 'evidence-next');
      if (current.disabled) get(direction < 0 ? 'evidence-next' : 'evidence-prev').focus();
    };
    get('evidence-prev').onclick = () => move(-1);
    get('evidence-next').onclick = () => move(1);
    get('route-dialog-title').textContent = 'Repeat groups for ' + route.id;
    showGroup();
    dialog.showModal();
    selector.focus();
  }

  const evidenceDialog = get('route-dialog');
  get('evidence-close').addEventListener('click', () => evidenceDialog.close());
  evidenceDialog.addEventListener('close', () => {
    if (evidenceDialog.open) return;
    get('evidence-side').onchange = null;
    get('evidence-prev').onclick = null;
    get('evidence-next').onclick = null;
    get('evidence-timeline').replaceChildren();
  });

  function showPair() {
    if (evidenceDialog.open) evidenceDialog.close();
    for (const side of sides) {
      const input = pair[side];
      get(side + '-name').textContent = input?.name ?? 'No capture selected';
      get(side + '-info').textContent = input ? quantity(input.result.eligibleRequests, 'eligible request') : 'Choose or drop a HAR here';
    }
    get('pair-title').textContent = pairExample === 'refine' ? 'Refine #7132' : pairExample ? 'Demo pair' : 'Local captures';
    get('page-description').textContent = pairExample === 'refine'
      ? 'Replay list requests from Refine 4.58.0 and 5.0.6 in React 18 development Strict Mode.'
      : 'See how repeat traffic changed across two recordings of the same action.';
    get('pair-demo').hidden = pairExample === 'storefront';
    get('restore-pair').hidden = !savedComparison || savedComparison.example !== null;
    get('replay-refine').hidden = pairExample === 'refine';
    get('local-ports-option').hidden = !localPorts;
    get('local-ports-note').textContent = localPorts
      ? 'Before ' + localPorts.before + ' · After ' + localPorts.after + '. Enable only if both recordings used the same service.' +
        (localPorts.strictPaths.size ? ' Captured headers require exact origin matching on ' + quantity(localPorts.strictPaths.size, 'path') + '.' : '') : '';
    comparison = null;
    if (pair.before && pair.after) {
      comparison = localPorts && get('pair-local-ports').checked
        ? comparePortPair(pair.before.result, pair.after.har, localPorts)
        : compareResults(pair.before.result, pair.after.result);
    }
    showTraceNote(get('pair-trace-note'), get('compare-ignore-traceparent').checked,
      pair.before?.result.traceSplit || pair.after?.result.traceSplit);
    const metrics = get('pair-metrics');
    metrics.hidden = !comparison;
    metrics.replaceChildren();
    if (comparison) {
      const separate = comparison.counts.coverageChanged || comparison.counts.baselineOnly ||
        comparison.counts.candidateOnly || !comparison.coverage.sharedResources || comparison.rows.some(row => row.partialCoverage);
      for (const [label, format] of routeColumns.slice(1)) {
        const block = make('div');
        const value = make('dd');
        const uncertain = label === 'Repeat transfer' && (comparison.before.unknownByteCount || comparison.after.unknownByteCount ||
          comparison.before.ambiguousTransfer || comparison.after.ambiguousTransfer) ||
          label === 'Overlaps' && (comparison.before.unknownOverlapCount || comparison.after.unknownOverlapCount);
        const incomplete = comparison.before.unusableEntries || comparison.after.unusableEntries ||
          comparison.before.unassignedPageEntries || comparison.after.unassignedPageEntries;
        const renderValues = separate || uncertain || incomplete || comparison.before.traceSplit || comparison.after.traceSplit ? observations : transition;
        value.append(renderValues(format(comparison.before), format(comparison.after)));
        block.append(make('dt', '', label), value);
        metrics.append(block);
      }
    }
    updateCopyControl();
    get('copy-label').textContent = 'Copy comparison';
    copyTicket++;
    showRoutes();
  }

  function pairResult(har, settings) {
    return analyzeHar(har, {
      windowMs: Number(settings?.window ?? get('pair-window').value),
      ignoreTraceparent: settings?.ignoreTraceparent ?? get('compare-ignore-traceparent').checked,
    });
  }
  function resetPortPair() {
    get('pair-local-ports').checked = false;
    localPorts = !pairExample && pair.before && pair.after
      ? findLocalPortPair(pair.before.har, pair.after.har) : null;
  }
  function resetPairReads() {
    for (const side of sides) {
      pairReads[side]++;
      pairReading[side] = false;
      pairMessages[side] = '';
    }
  }

  function loadPairDemo(example = 'storefront') {
    resetPairReads();
    const refine = example === 'refine';
    if (refine) {
      get('compare-ignore-traceparent').checked = false;
      get('pair-window').value = '5000';
    }
    const before = refine ? refineTraces.before : demoHar;
    const after = refine ? refineTraces.after : fixedDemoHar;
    pair = {
      before: { name: refine ? 'Refine 4.58.0' : 'Storefront · original', har: before, result: pairResult(before) },
      after: { name: refine ? 'Refine 5.0.6' : 'Storefront · revised', har: after, result: pairResult(after) },
    };
    pairExample = example;
    resetPortPair();
    visibleRoutes = 40;
    message('');
    showPair();
  }

  function previewExample(example) {
    if (!savedComparison) savedComparison = {
      pair, example: pairExample, visibleRoutes, window: get('pair-window').value,
      ignoreTraceparent: get('compare-ignore-traceparent').checked,
      localPorts, pairPorts: get('pair-local-ports').checked,
    };
    loadPairDemo(example);
  }

  function restoreComparison() {
    if (!savedComparison) return;
    resetPairReads();
    pair = savedComparison.pair;
    pairExample = savedComparison.example;
    visibleRoutes = savedComparison.visibleRoutes;
    get('pair-window').value = savedComparison.window;
    get('compare-ignore-traceparent').checked = savedComparison.ignoreTraceparent;
    localPorts = savedComparison.localPorts;
    get('pair-local-ports').checked = savedComparison.pairPorts;
    savedComparison = undefined;
    message('');
    showPair();
  }

  async function readPairFile(side, file) {
    if (!file) return;
    const ticket = ++pairReads[side];
    pairReading[side] = true;
    copyTicket++;
    updateCopyControl();
    pairMessage(side, 'Reading ' + file.name + '…');
    try {
      const har = await decodeCapture(file);
      if (ticket !== pairReads[side]) return;
      const personal = pairExample && savedComparison?.example === null ? savedComparison : null;
      const next = { name: file.name, har, result: pairResult(har, personal) };
      // Sampling a demo must not discard the user's other recording on replacement.
      if (personal) {
        pair = personal.pair;
        get('pair-window').value = personal.window;
        get('compare-ignore-traceparent').checked = personal.ignoreTraceparent;
      } else if (pairExample) pair = { before: null, after: null };
      savedComparison = undefined;
      pair[side] = next;
      pairExample = null;
      resetPortPair();
      visibleRoutes = 40;
      if (location.hash === '#refine' || location.hash === '#storefront') history.replaceState(null, '', '#compare');
      pairMessage(side, '');
      showPair();
      announce('Loaded ' + file.name + ' as the ' + side + ' capture.');
    } catch (error) {
      if (ticket === pairReads[side]) {
        const prior = pair[side] ? ' Still showing ' + pair[side].name + '.' : '';
        pairMessage(side, fileErrorMessage(error, 'the ' + side + ' capture') + prior);
      }
    } finally {
      if (ticket === pairReads[side]) {
        pairReading[side] = false;
        updateCopyControl();
      }
    }
  }

  function switchMode(next) {
    if (mode === next) return;
    if (evidenceDialog.open) evidenceDialog.close();
    mode = next;
    readTicket++;
    reading = false;
    resetPairReads();
    copyTicket++;
    const compare = mode === 'compare';
    get('mode-inspect').setAttribute('aria-pressed', String(!compare));
    get('mode-compare').setAttribute('aria-pressed', String(compare));
    get('inspect-view').hidden = compare;
    get('compare-view').hidden = !compare;
    get('open-file').hidden = compare;
    get('page-title').textContent = compare ? 'Capture comparison' : 'Request inspector';
    get('page-description').textContent = compare ? 'See how repeat traffic changed across two recordings of the same action.' : 'Find repeated requests in a browser network capture.';
    get('drop-hint').textContent = compare ? 'Drop a HAR onto Before or After to replace that capture.' : 'Drop a HAR anywhere to inspect it.';
    get('copy-report').title = compare ? 'Copy a Markdown comparison with anonymous route IDs' : 'Copy a Markdown report with anonymous group IDs';
    updateCopyControl();
    get('copy-label').textContent = compare ? 'Copy comparison' : 'Copy report';
    message('');
    if (compare) {
      if (prefillBefore && pairExample && !savedComparison) {
        get('pair-window').value = get('window-select').value;
        get('compare-ignore-traceparent').checked = get('inspect-ignore-traceparent').checked;
        pair = { before: { har: currentHar, name: get('capture-name').textContent, result: pairResult(currentHar) }, after: null };
        pairExample = null;
        resetPortPair();
        visibleRoutes = 40;
        showPair();
      } else if (pairExample && !pair.before) loadPairDemo();
      else showPair();
      prefillBefore = false;
    }
  }

  function openMode(name) {
    switchMode(name);
    const hash = name === 'compare' && savedComparison ? pairExample : name;
    if (location.hash !== '#' + hash) location.hash = hash;
  }
  get('mode-inspect').addEventListener('click', () => openMode('inspect'));
  get('mode-compare').addEventListener('click', () => openMode('compare'));
  function readLocation() {
    const hash = location.hash.slice(1);
    const preview = hash === 'refine' || hash === 'storefront';
    switchMode(preview || hash === 'compare' ? 'compare' : 'inspect');
    if (preview && (!savedComparison || pairExample !== hash)) previewExample(hash);
    if (hash === 'compare') restoreComparison();
  }
  window.addEventListener('hashchange', readLocation);
  for (const side of sides) {
    const input = get(side + '-input');
    get('open-' + side).addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      readPairFile(side, input.files[0]);
      input.value = '';
    });
  }
  get('pair-demo').addEventListener('click', () => {
    previewExample('storefront');
    location.hash = 'storefront';
    get('open-before').focus();
  });
  get('replay-refine').addEventListener('click', () => {
    previewExample('refine');
    if (location.hash !== '#refine') location.hash = 'refine';
    get('compare-ignore-traceparent').focus();
  });
  get('restore-pair').addEventListener('click', () => {
    restoreComparison();
    location.hash = 'compare';
    get('open-before').focus();
  });
  function reanalyzePair() {
    for (const side of sides) {
      if (pair[side]) pair[side].result = pairResult(pair[side].har);
    }
    visibleRoutes = 40;
    message('');
    showPair();
  }
  get('pair-window').addEventListener('change', reanalyzePair);
  get('compare-ignore-traceparent').addEventListener('change', reanalyzePair);
  get('pair-local-ports').addEventListener('change', () => {
    visibleRoutes = 40;
    message('');
    showPair();
  });
  get('more-routes').addEventListener('click', () => {
    const firstNew = visibleRoutes;
    visibleRoutes += 40;
    showRoutes();
    const row = get('route-changes').querySelectorAll('tbody th')[firstNew];
    if (row) {
      row.tabIndex = -1;
      row.focus();
    }
  });

  get('open-file').addEventListener('click', () => get('file-input').click());
  get('file-input').addEventListener('change', event => {
    readFile(event.target.files[0]);
    event.target.value = '';
  });
  get('load-demo').addEventListener('click', () => {
    useDemo();
    get('open-file').focus();
  });
  function reanalyzeInspect() {
    result = inspectResult(currentHar);
    currentId = undefined;
    requestPage = 0;
    visibleGroups = 30;
    copyTicket++;
    get('copy-label').textContent = 'Copy report';
    message('');
    showSummary();
    showGroups();
  }
  get('window-select').addEventListener('change', reanalyzeInspect);
  get('inspect-ignore-traceparent').addEventListener('change', reanalyzeInspect);
  filters.forEach(button => button.addEventListener('click', () => {
    filter = button.dataset.filter;
    visibleGroups = 30;
    showGroups();
  }));
  get('more-groups').addEventListener('click', () => {
    const firstNew = visibleGroups;
    visibleGroups += 30;
    showGroups();
    get('group-list').children[firstNew]?.focus();
  });
  get('copy-report').addEventListener('click', async () => {
    const report = mode === 'compare' ? formatComparisonMarkdown(comparison) : formatMarkdown(result);
    const ticket = ++copyTicket;
    let copied = false;
    try {
      await navigator.clipboard.writeText(report);
      copied = true;
    } catch {
      if (ticket !== copyTicket) return;
      const field = make('textarea');
      field.value = report;
      field.className = 'clipboard-field';
      document.body.append(field);
      field.select();
      try { copied = document.execCommand('copy'); } catch { /* Report failure below. */ }
      field.remove();
      get('copy-report').focus();
    }
    if (ticket !== copyTicket) return;
    if (copied) {
      message('');
      get('copy-label').textContent = 'Copied!';
      announce(mode === 'compare' ? 'Comparison copied.' : 'Report copied.');
      window.setTimeout(() => {
        if (ticket === copyTicket) get('copy-label').textContent = mode === 'compare' ? 'Copy comparison' : 'Copy report';
      }, 2200);
    } else {
      message('The browser blocked clipboard access. Select and copy the report below.');
      const field = get('manual-copy');
      field.hidden = false;
      field.value = report;
      field.focus();
      field.select();
    }
  });

  let dragDepth = 0;
  const isFiles = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  window.addEventListener('dragenter', event => {
    if (!isFiles(event)) return;
    event.preventDefault();
    if (mode === 'compare') return;
    dragDepth++;
    get('drop-overlay').hidden = false;
  });
  window.addEventListener('dragover', event => {
    if (!isFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (mode === 'compare') {
      const target = event.target.closest?.('[data-side]');
      document.querySelectorAll('[data-side]').forEach(slot => slot.classList.toggle('drag-target', target === slot));
    }
  });
  window.addEventListener('dragleave', () => {
    document.querySelectorAll('.drag-target').forEach(slot => slot.classList.remove('drag-target'));
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) get('drop-overlay').hidden = true;
  });
  window.addEventListener('drop', event => {
    if (!isFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    get('drop-overlay').hidden = true;
    document.querySelectorAll('.drag-target').forEach(slot => slot.classList.remove('drag-target'));
    if (event.dataTransfer.files.length !== 1) return message('Drop one HAR file at a time.');
    const file = event.dataTransfer.files[0];
    if (mode === 'inspect') readFile(file);
    else {
      const side = event.target.closest?.('[data-side]')?.dataset.side;
      if (sides.includes(side)) readPairFile(side, file);
      else message('Drop the file onto Before or After to choose its place in the comparison.');
    }
  });
  useDemo();
  readLocation();
})();
