import { analyzeHar } from '../src/analyze.mjs';
import { demoHar } from '../src/demo.mjs';
import { formatMarkdown } from '../src/report.mjs';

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
  let result;
  let currentId;
  let filter = 'all';
  let visibleGroups = 30;
  let requestPage = 0;
  let readTicket = 0;
  let copyTicket = 0;
  const pageSize = 15;
  const filters = document.querySelectorAll('[data-filter]');

  function showSummary() {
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
    const next = analyzeHar(har, { windowMs: Number(get('window-select').value) });
    currentHar = har;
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

  get('open-file').addEventListener('click', () => get('file-input').click());
  get('file-input').addEventListener('change', event => {
    readFile(event.target.files[0]);
    event.target.value = '';
  });
  get('load-demo').addEventListener('click', useDemo);
  get('window-select').addEventListener('change', () => {
    result = analyzeHar(currentHar, { windowMs: Number(get('window-select').value) });
    currentId = undefined;
    requestPage = 0;
    visibleGroups = 30;
    copyTicket++;
    get('copy-label').textContent = 'Copy report';
    showSummary();
    showGroups();
  });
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
    const report = formatMarkdown(result);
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
        if (ticket === copyTicket) get('copy-label').textContent = 'Copy report';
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
    dragDepth++;
    get('drop-overlay').hidden = false;
  });
  window.addEventListener('dragover', event => {
    if (!isFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) get('drop-overlay').hidden = true;
  });
  window.addEventListener('drop', event => {
    if (!isFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    get('drop-overlay').hidden = true;
    if (event.dataTransfer.files.length === 1) readFile(event.dataTransfer.files[0]);
    else message('Drop one HAR file at a time.');
  });
  useDemo();
})();
