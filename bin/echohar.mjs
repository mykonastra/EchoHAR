#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { analyzeHar } from '../src/analyze.mjs';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';
import { formatMarkdown, publicReport } from '../src/report.mjs';
import { compareResults, formatComparisonMarkdown, publicComparison } from '../src/compare.mjs';

const help = `EchoHAR — find repeated requests in a browser capture

  echohar <capture.har> [options]
  echohar --demo [options]
  echohar - [options]             Read a HAR from standard input
  echohar --compare <before.har> <after.har> [options]
  echohar --compare --demo [options]

  --window-ms N         Maximum gap between starts in a group (default 5000)
  --format markdown|json
                        Output format (default markdown)
  --include-endpoints   Include host and path in the output; review before sharing
  --ignore-traceparent  Ignore traceparent when matching unless a response varies on it
  --fail-on-overlap     Exit 1 for a confirmed overlap, 3 if traceparent may hide repeats
  --fail-on-regression  With --compare, exit 1 if comparable repeats or overlaps rise.
                        Exit 3 if no route is shared, a repeat-bearing route lacks
                        comparable coverage, or traceparent may hide repeats
  -h, --help            Print usage

Exit codes: 0 success, 1 gate triggered, 2 usage or input error, 3 inconclusive gate.
`;

function parseArgs(args) {
  const opts = { windowMs: 5000, format: 'markdown', includeEndpoints: false,
    compare: false, failOnOverlap: false, failOnRegression: false, ignoreTraceparent: false };
  const sources = [];
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (positional) sources.push({ path: arg });
    else if (arg === '--') positional = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--demo') sources.push({ demo: true });
    else if (arg === '--include-endpoints') opts.includeEndpoints = true;
    else if (arg === '--ignore-traceparent') opts.ignoreTraceparent = true;
    else if (arg === '--compare') opts.compare = true;
    else if (arg === '--fail-on-overlap') opts.failOnOverlap = true;
    else if (arg === '--fail-on-regression') opts.failOnRegression = true;
    else if (arg === '--format') {
      opts.format = args[++i];
      if (!['markdown', 'json'].includes(opts.format)) throw Error('Use --format markdown or --format json.');
    } else if (arg === '--window-ms') {
      const raw = args[++i] ?? '';
      opts.windowMs = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(opts.windowMs)) {
        throw Error('--window-ms requires a nonnegative safe integer.');
      }
    } else if (arg === '-' || !arg.startsWith('-')) sources.push({ path: arg });
    else throw Error('Unknown option. Run echohar --help for usage.');
  }
  if (opts.help) return opts;
  if (!opts.compare) {
    if (opts.failOnRegression) throw Error('--fail-on-regression requires --compare.');
    if (sources.length !== 1) throw Error('Choose one HAR file, standard input (-), or --demo.');
  } else {
    if (opts.failOnOverlap) throw Error('Use --fail-on-regression to gate a comparison.');
    if (sources.length === 1 && sources[0].demo) sources.push({ demo: 'after' });
    else if (sources.length !== 2 || sources.some(s => s.demo)) throw Error('Choose two HAR files in before/after order, or --compare --demo.');
    if (sources.every(s => s.path === '-')) throw Error('Only one capture can be read from standard input.');
  }
  return { ...opts, sources };
}

async function loadHar(source) {
  if (source.demo) return source.demo === 'after' ? fixedDemoHar : demoHar;
  let raw;
  if (source.path === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  } else {
    try {
      raw = await readFile(source.path, 'utf8');
    } catch {
      throw Error('Could not read the capture. Check the file path and permissions.');
    }
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw Error('Invalid JSON. Export a HAR file from the browser Network panel.');
  }
}

async function compareCaptures(opts) {
  const [before, after] = await Promise.all(opts.sources.map(async (source, index) => {
    try {
      return analyzeHar(await loadHar(source), opts);
    } catch (error) {
      throw Error((index ? 'After' : 'Before') + ' capture: ' + error.message);
    }
  }));
  const comparison = compareResults(before, after);
  const output = opts.format === 'json'
    ? JSON.stringify(publicComparison(comparison, opts), null, 2) + '\n'
    : formatComparisonMarkdown(comparison, opts);
  process.stdout.write(output);
  if (!opts.failOnRegression) return;
  const { counts, coverage } = comparison;
  if (counts.increased || counts.mixed) {
    process.stderr.write('echohar: repeats or overlaps increased on a shared route.\n');
    process.exitCode = 1;
  } else if (before.traceSplit || after.traceSplit) {
    traceInconclusive();
  } else if (!coverage.sharedRoutes || counts.baselineOnly || counts.candidateOnly || counts.coverageChanged) {
    process.stderr.write('echohar: inconclusive coverage. Record the same action on both sides.\n');
    process.exitCode = 3;
  }
}

function traceInconclusive() {
  process.stderr.write('echohar: strict header matching left the check inconclusive. See the report.\n');
  process.exitCode = 3;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) process.stdout.write(help);
  else if (opts.compare) await compareCaptures(opts);
  else {
    const result = analyzeHar(await loadHar(opts.sources[0]), opts);
    const output = opts.format === 'json'
      ? JSON.stringify(publicReport(result, opts), null, 2) + '\n'
      : formatMarkdown(result, opts);
    process.stdout.write(output);
    if (opts.failOnOverlap) {
      if (result.overlapCount > 0) process.exitCode = 1;
      else if (result.traceSplit) traceInconclusive();
    }
  }
} catch (error) {
  process.stderr.write(`echohar: ${error.message}\n`);
  process.exitCode = 2;
}
