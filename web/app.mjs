import { analyzeHar } from '../src/analyze.mjs';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';
import { formatMarkdown } from '../src/report.mjs';
import { compareResults, formatComparisonMarkdown } from '../src/compare.mjs';

;(() => {
  const get = id => document.getElementById(id);
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const number = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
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
  const time = ms => ms == null ? 'Unknown' : number.format(ms) + ' ms';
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
    get('message').textContent = text;
    get('message').hidden = !text;
  };

  let currentHar;
  let prefillBefore = false;
  let result;
  let currentId;
  let filter = 'all';
  let visibleGroups = 30;
  let requestPage = 0;
  let readTicket = 0;
  let copyTicket = 0;
  let mode = 'inspect';
  let pair = { before: null, after: null };
  let demoPair = true;
  let comparison;
  let visibleRoutes = 40;
  const sides = ['before', 'after'];
  const pairReads = { before: 0, after: 0 };
  const pageSize = 15;
  const filters = document.querySelectorAll('[data-filter]');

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
    get('source-detail').textContent = number.format(result.totalEntries) + ' entries · ' + number.format(result.eligibleRequests) + ' eligible';
    get('metric-groups').textContent = number.format(result.groups.length);
    get('metric-repeats').textContent = number.format(result.repeatCount);
    get('metric-overlap').textContent = number.format(result.overlapCount);
    const [value, unit] = size(result.repeatBytes).split(' ');
    get('metric-bytes').replaceChildren(document.createTextNode(value), make('small', '', unit));
    get('byte-note').hidden = !result.unknownByteCount;
    const unknown = result.unknownByteCount;
    get('byte-note').textContent = 'Transfer total excludes ' + number.format(unknown) + (unknown === 1 ? ' repeat' : ' repeats') + ' with unknown size.';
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
      const count = number.format(group.count) + ' requests';
      meta.append(make('span', '', count), make('span', '', size(group.repeatBytes) + (group.unknownByteCount ? ' + unknown' : '')));
      row.append(first, meta);
      row.addEventListener('click', () => {
        currentId = group.id;
        requestPage = 0;
        list.querySelectorAll('.group-row').forEach(button => button.setAttribute('aria-pressed', String(button === row)));
        showInspector(group);
      });
      list.append(row);
    }
    if (!displayed.length) {
      list.append(filter === 'all'
        ? empty('No repeated requests', 'Try a wider repeat window or inspect another capture.')
        : empty('No overlapping groups', 'Select All groups to inspect sequential repeats.'));
    }
    get('more-groups').hidden = displayed.length >= matching.length;
    showInspector(displayed.find(group => group.id === currentId));
  }

  function showInspector(group) {
    const inspector = get('inspector');
    get('group-id').textContent = group?.id ?? '';
    if (!group) {
      inspector.replaceChildren(empty('No group selected', 'Request timing and transfer details appear here when a group matches.'));
      return;
    }
    const { path, origin } = parts(group.endpoint);
    const body = make('div', 'detail-body');
    const title = make('div', 'endpoint-heading');
    title.append(make('span', 'method', group.method), make('h3', '', path));
    body.append(title, make('p', 'detail-host', origin));
    const plot = make('div', 'plot');
    plot.setAttribute('aria-hidden', 'true');
    const head = make('div', 'plot-head');
    const legend = make('div', 'legend');
    for (const label of ['Request', 'Overlap']) {
      const key = make('span');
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
    const firstIndex = requestPage * pageSize;
    const lastIndex = Math.min(group.requests.length, firstIndex + pageSize);
    let previousEnd = -1;
    for (let index = 0; index < lastIndex; index++) {
      const request = group.requests[index];
      const overlapping = request.offsetMs < previousEnd;
      previousEnd = Math.max(previousEnd, request.offsetMs + (request.durationMs ?? 0));
      if (index < firstIndex) continue;
      const label = '#' + (index + 1);
      const plotRow = make('div', 'plot-row');
      const track = make('div', 'track');
      const bar = make('i', 'bar' + (overlapping ? ' is-overlap' : '') + (request.durationMs == null ? ' unknown' : ''));
      bar.style.left = 'min(' + (100 * request.offsetMs / limit) + '%, calc(100% - 3px))';
      if (request.durationMs != null) bar.style.width = (100 * request.durationMs / limit) + '%';
      track.append(bar);
      plotRow.append(make('span', 'plot-index', label), track);
      plot.append(plotRow);
      const row = make('tr');
      const req = make('td', '', label);
      if (overlapping) req.append(make('span', 'sr-only', ' overlapping'));
      const transfer = make('td', '', size(request.bytes));
      if (request.cache) transfer.append(make('span', 'cached', request.status === 304 ? 'revalidated' : 'cached'));
      row.append(req, make('td', '', time(request.offsetMs)), make('td', '', time(request.durationMs)), make('td', '', request.status ?? 'Unknown'), transfer);
      if (hasSource) {
        const source = request.initiator;
        const cell = make('td', 'call-site');
        if (source) {
          const name = source.slice(source.lastIndexOf('/') + 1) || source;
          const location = /^(.*?)(:\d+(?::\d+)?)$/.exec(name);
          const filename = make('span', 'source-name');
          filename.append(make('span', 'script-file', location ? location[1] : name));
          if (location) filename.append(make('span', 'script-line', location[2]));
          filename.title = source;
          cell.append(make('span', 'mobile-source-label', 'Called from '), filename);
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
          requestPage += delta;
          showInspector(group);
          inspector.querySelector('.pagination button:not(:disabled)')?.focus();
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
  }

  function useDemo() {
    readTicket++;
    useCapture(typeof demoHar === 'function' ? demoHar() : demoHar, 'Demo capture', true);
  }

  async function readFile(file) {
    if (!file) return;
    const ticket = ++readTicket;
    message('Reading ' + file.name + '…');
    try {
      const raw = await file.text();
      if (ticket !== readTicket) return;
      const har = JSON.parse(raw.replace(/^\uFEFF/, ''));
      useCapture(har, file.name, false);
    } catch {
      if (ticket === readTicket) message('Could not open this file. Choose a JSON HAR with a log.entries array. The previous capture is still shown.');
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
    if (!stats.unknownByteCount) return size(stats.repeatBytes);
    return stats.repeatBytes ? '≥ ' + size(stats.repeatBytes) : 'Unknown';
  }

  const stateLabels = {
    reduced: 'Reduced', increased: 'Increased', mixed: 'Mixed', unchanged: 'Unchanged',
    'baseline-only': 'Before only', 'candidate-only': 'After only', 'coverage-changed': 'Coverage changed',
  };
  const stateCountKeys = { 'baseline-only': 'baselineOnly', 'candidate-only': 'candidateOnly', 'coverage-changed': 'coverageChanged' };
  const routeColumns = [
    ['Eligible calls', stats => number.format(stats.requests)],
    ['Repeats', stats => number.format(stats.repeatCount)],
    ['Overlaps', stats => number.format(stats.overlapCount)],
    ['Repeat transfer', transferTotal],
  ];

  function showRoutes() {
    const outlet = get('route-changes');
    get('more-routes').hidden = !comparison || visibleRoutes >= comparison.rows.length;
    const coverage = comparison?.coverage;
    const unmatched = coverage && (coverage.sharedRoutes === 0 || coverage.sharedRoutes < Math.max(coverage.beforeRoutes, coverage.afterRoutes));
    const changed = comparison?.counts.coverageChanged;
    const note = get('coverage-note');
    note.hidden = !unmatched && !changed;
    note.textContent = coverage?.sharedRoutes === 0
      ? 'Inconclusive comparison. The two captures share no eligible routes. Record the same interaction in both runs.'
      : [
        changed && 'Coverage changed on a shared route. The requested resources or their successful responses differ between recordings. Read the counts for each capture separately.',
        unmatched && 'Some routes were observed in only one capture.',
      ].filter(Boolean).join(' ');
    get('pair-coverage').textContent = coverage ? coverage.sharedRoutes + ' shared routes · ' + coverage.beforeRoutes + ' before · ' + coverage.afterRoutes + ' after' : '';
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
      outlet.replaceChildren(empty('Neither capture contains a repeat group', 'Try a wider repeat window or choose another pair of captures.'));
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
      const routeName = make('span', 'route-name');
      routeName.append(make('span', 'method', route.method), make('span', '', path));
      endpoint.append(routeName, make('span', 'route-origin', origin));
      const state = make('td', 'route-state');
      state.append(make('span', 'change-label ' + route.state, stateLabels[route.state]));
      tr.append(endpoint, state);
      for (const [label, format] of routeColumns) {
        const cell = make('td', 'route-value');
        const before = route.before?.requests ? format(route.before) : '—';
        const after = route.after?.requests ? format(route.after) : '—';
        const comparable = route.repeatDelta !== null;
        cell.append(make('span', 'mobile-label', label), comparable ? transition(before, after) : observations(before, after));
        tr.append(cell);
      }
      body.append(tr);
    }
    outlet.replaceChildren(table);
  }

  function showPair() {
    for (const side of sides) {
      const input = pair[side];
      get(side + '-name').textContent = input?.name ?? 'No capture selected';
      get(side + '-info').textContent = input ? number.format(input.result.eligibleRequests) + ' eligible requests' : 'Choose or drop a HAR here';
    }
    get('pair-title').textContent = demoPair ? 'Demo pair' : 'Local captures';
    get('pair-demo').hidden = demoPair;
    comparison = pair.before && pair.after ? compareResults(pair.before.result, pair.after.result) : null;
    showTraceNote(get('pair-trace-note'), get('compare-ignore-traceparent').checked,
      pair.before?.result.traceSplit || pair.after?.result.traceSplit);
    const metrics = get('pair-metrics');
    metrics.hidden = !comparison;
    metrics.replaceChildren();
    if (comparison) {
      const separate = comparison.counts.coverageChanged || comparison.counts.baselineOnly ||
        comparison.counts.candidateOnly || !comparison.coverage.sharedRoutes;
      for (const [label, format] of routeColumns.slice(1)) {
        const block = make('div');
        const value = make('dd');
        const renderValues = separate ? observations : transition;
        value.append(renderValues(format(comparison.before), format(comparison.after)));
        block.append(make('dt', '', label), value);
        metrics.append(block);
      }
    }
    get('copy-report').disabled = !comparison;
    get('copy-label').textContent = 'Copy comparison';
    copyTicket++;
    showRoutes();
  }

  function pairResult(har) {
    return analyzeHar(har, {
      windowMs: Number(get('pair-window').value),
      ignoreTraceparent: get('compare-ignore-traceparent').checked,
    });
  }
  function loadPairDemo() {
    for (const side of sides) pairReads[side]++;
    pair = {
      before: { name: 'Storefront · original', har: demoHar, result: pairResult(demoHar) },
      after: { name: 'Storefront · revised', har: fixedDemoHar, result: pairResult(fixedDemoHar) },
    };
    demoPair = true;
    visibleRoutes = 40;
    message('');
    showPair();
  }

  async function readPairFile(side, file) {
    if (!file) return;
    const ticket = ++pairReads[side];
    message('Reading ' + file.name + '…');
    try {
      const raw = await file.text();
      if (ticket !== pairReads[side]) return;
      const har = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const next = { name: file.name, har, result: pairResult(har) };
      // Replacing an example starts a real pair; it never compares a personal capture to a sample automatically.
      if (demoPair) pair = { before: null, after: null };
      pair[side] = next;
      demoPair = false;
      visibleRoutes = 40;
      message('');
      showPair();
    } catch {
      if (ticket === pairReads[side]) message('Could not open the ' + side + ' capture. Choose a JSON HAR with a log.entries array.');
    }
  }

  function switchMode(next) {
    if (mode === next) return;
    mode = next;
    readTicket++;
    for (const side of sides) pairReads[side]++;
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
    get('copy-report').disabled = false;
    get('copy-label').textContent = compare ? 'Copy comparison' : 'Copy report';
    message('');
    if (compare) {
      if (prefillBefore && demoPair) {
        pair = { before: { har: currentHar, name: get('capture-name').textContent, result: pairResult(currentHar) }, after: null };
        demoPair = false;
        visibleRoutes = 40;
        showPair();
      } else if (demoPair && !pair.before) loadPairDemo();
      else showPair();
      prefillBefore = false;
    }
  }

  function openMode(name) {
    switchMode(name);
    if (location.hash !== '#' + name) location.hash = name;
  }
  get('mode-inspect').addEventListener('click', () => openMode('inspect'));
  get('mode-compare').addEventListener('click', () => openMode('compare'));
  window.addEventListener('hashchange', () => switchMode(location.hash === '#compare' ? 'compare' : 'inspect'));
  for (const side of sides) {
    const input = get(side + '-input');
    get('open-' + side).addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      readPairFile(side, input.files[0]);
      input.value = '';
    });
  }
  get('pair-demo').addEventListener('click', loadPairDemo);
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
  get('more-routes').addEventListener('click', () => {
    visibleRoutes += 40;
    showRoutes();
  });

  get('open-file').addEventListener('click', () => get('file-input').click());
  get('file-input').addEventListener('change', event => {
    readFile(event.target.files[0]);
    event.target.value = '';
  });
  get('load-demo').addEventListener('click', useDemo);
  function reanalyzeInspect() {
    result = inspectResult(currentHar);
    currentId = undefined;
    requestPage = 0;
    visibleGroups = 30;
    copyTicket++;
    get('copy-label').textContent = 'Copy report';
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
    visibleGroups += 30;
    showGroups();
  });
  get('copy-report').addEventListener('click', async () => {
    const report = mode === 'compare' ? formatComparisonMarkdown(comparison) : formatMarkdown(result);
    const ticket = ++copyTicket;
    let copied = false;
    try {
      await navigator.clipboard.writeText(report);
      copied = true;
    } catch {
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
      window.setTimeout(() => {
        if (ticket === copyTicket) get('copy-label').textContent = mode === 'compare' ? 'Copy comparison' : 'Copy report';
      }, 2200);
    } else {
      message('The browser blocked clipboard access. Select and copy the report below.');
      const field = make('textarea', 'manual-copy');
      field.readOnly = true;
      field.value = report;
      field.setAttribute('aria-label', 'Markdown report');
      get('message').append(field);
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
  if (location.hash === '#compare') switchMode('compare');
})();
