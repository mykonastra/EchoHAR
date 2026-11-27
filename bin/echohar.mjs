#!/usr/bin/env node
import { open, readFile, realpath } from 'node:fs/promises';
import { analyzeHar } from '../src/analyze.mjs';
import { parseCaptureBytes } from '../src/capture.mjs';
import { demoHar, fixedDemoHar } from '../src/demo.mjs';
import { formatMarkdown, publicReport } from '../src/report.mjs';
import { compareResults, formatComparisonMarkdown, publicComparison } from '../src/compare.mjs';
import { findLocalPortPair, comparePortPair } from '../src/local-ports.mjs';

process.stdout.on('error', error => {
  // A downstream reader such as head may finish before it consumes the full report.
  if (error.code !== 'EPIPE') {
    process.stderr.write('echohar: could not write the report.\n');
    process.exitCode = 2;
  }
});
process.stderr.on('error', error => {
  // A log reader can disconnect independently of the report consumer.
  if (error.code !== 'EPIPE') process.exitCode = 2;
});

const help = `EchoHAR — find repeated requests in a browser capture

  echohar <capture.har> [options]
  echohar --demo [options]
  echohar - [options]             Read a HAR from standard input
  echohar --compare <before.har> <after.har> [options]
  echohar --compare --demo [options]

  Files and standard input accept UTF-8 HAR JSON or a Playwright ZIP containing one HAR.

  --window-ms N         Maximum gap between starts in a group (default 5000)
  --format markdown|json
                        Output format (default markdown)
  --include-endpoints   Include host and path in the output; review before sharing
  --ignore-traceparent  Ignore traceparent when matching unless a response varies on it
  --pair-local-ports    With --compare, pair the same loopback host and scheme across
                        different ports. Each capture must have one loopback origin.
  --fail-on-overlap     Exit 1 for a confirmed overlap. Exit 3 for no eligible calls,
                        unusable entries, or an overlap obscured by page references,
                        tracing or timing
  --fail-on-regression  With --compare, exit 1 if comparable repeats or overlaps rise.
                        Requires two distinct files when both captures are named.
                        Exit 3 if no resource is shared, a repeat-bearing route lacks
                        comparable coverage or timing, entries are unusable, page
                        references are incomplete, or tracing obscures the change
  -h, --help            Print usage
  -V, --version         Print the installed EchoHAR version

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
    else if (arg === '-V' || arg === '--version') opts.version = true;
    else if (arg === '--demo') sources.push({ demo: true });
    else if (arg === '--include-endpoints') opts.includeEndpoints = true;
    else if (arg === '--ignore-traceparent') opts.ignoreTraceparent = true;
    else if (arg === '--pair-local-ports') opts.pairLocalPorts = true;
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
  if (opts.help || opts.version) return opts;
  if (opts.pairLocalPorts && (!opts.compare || sources.some(s => s.demo))) {
    throw Error('--pair-local-ports requires --compare with two recorded captures.');
  }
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

async function readCaptureFile(path, gateFiles) {
  const file = await open(path, 'r');
  try {
    if (gateFiles) {
      // Identify the same open file we read. This also catches hard links and aliases.
      const { dev, ino } = await file.stat({ bigint: true });
      const id = ino === 0n ? await realpath(path) : `${dev}:${ino}`;
      if (gateFiles.has(id)) return null;
      gateFiles.add(id);
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function loadHar(source, gateFiles) {
  if (source.demo) return source.demo === 'after' ? fixedDemoHar : demoHar;
  let bytes;
  if (source.path === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    bytes = Buffer.concat(chunks);
  } else {
    try {
      bytes = await readCaptureFile(source.path, gateFiles);
    } catch {
      throw Error('Could not read the capture. Check the file path and permissions.');
    }
    if (bytes === null) throw Error('The regression check needs two distinct capture files. Both inputs refer to the same file.');
  }
  return parseCaptureBytes(bytes);
}

async function compareCaptures(opts) {
  // Validate a named input first so an unreadable file cannot leave the CLI
  // waiting on an open stdin pipe after it has already reported an error.
  const order = opts.sources[0].path === '-' ? [1, 0] : [0, 1];
  const results = [];
  const captures = [];
  const gateFiles = opts.failOnRegression && opts.sources.every(s => s.path && s.path !== '-') ? new Set() : null;
  for (const index of order) {
    try {
      const har = await loadHar(opts.sources[index], gateFiles);
      if (opts.pairLocalPorts) {
        if (!Array.isArray(har?.log?.entries)) throw Error('Expected a HAR object with a log.entries array.');
        captures[index] = har;
      } else {
        results[index] = analyzeHar(har, opts);
      }
    } catch (error) {
      throw Error((index ? 'After' : 'Before') + ' capture: ' + error.message);
    }
  }
  let comparison;
  if (opts.pairLocalPorts) {
    const pair = findLocalPortPair(captures[0], captures[1]);
    if (!pair) throw Error('--pair-local-ports needs one loopback origin per capture with the same scheme and hostname on different ports.');
    comparison = comparePortPair(analyzeHar(captures[0], opts), captures[1], pair);
  } else {
    comparison = compareResults(results[0], results[1]);
  }
  const output = opts.format === 'json'
    ? JSON.stringify(publicComparison(comparison, opts), null, 2) + '\n'
    : formatComparisonMarkdown(comparison, opts);
  process.stdout.write(output);
  if (!opts.failOnRegression) return;
  const { counts, coverage, before, after } = comparison;
  if (counts.increased || counts.mixed) {
    process.stderr.write('echohar: repeats or overlaps increased on a shared route.\n');
    process.exitCode = 1;
  } else if (before.unusableEntries || after.unusableEntries) {
    unusableInconclusive();
  } else if (before.unassignedPageEntries || after.unassignedPageEntries) {
    pageInconclusive();
  } else if (comparison.traceMayHideIncrease) {
    traceInconclusive();
  } else if (counts.timingUnknown) {
    process.stderr.write('echohar: missing duration or unresolved start order prevents an overlap comparison.\n');
    process.exitCode = 3;
  } else if (!coverage.sharedResources || counts.baselineOnly || counts.candidateOnly || counts.coverageChanged) {
    process.stderr.write('echohar: inconclusive coverage. Record the same action on both sides.\n');
    process.exitCode = 3;
  }
}

function traceInconclusive() {
  process.stderr.write('echohar: strict header matching left the check inconclusive. See the report.\n');
  process.exitCode = 3;
}

function unusableInconclusive() {
  process.stderr.write('echohar: malformed capture entries prevent a complete check. Export a fresh capture.\n');
  process.exitCode = 3;
}

function pageInconclusive() {
  process.stderr.write('echohar: missing page references prevent a complete check. Export a capture with consistent page references.\n');
  process.exitCode = 3;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) process.stdout.write(help);
  else if (opts.version) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(manifest.version + '\n');
  }
  else if (opts.compare) await compareCaptures(opts);
  else {
    const result = analyzeHar(await loadHar(opts.sources[0]), opts);
    const output = opts.format === 'json'
      ? JSON.stringify(publicReport(result, opts), null, 2) + '\n'
      : formatMarkdown(result, opts);
    process.stdout.write(output);
    if (opts.failOnOverlap) {
      if (result.overlapCount > 0) process.exitCode = 1;
      else if (result.unusableEntries) unusableInconclusive();
      else if (result.pageOverlapUncertain) pageInconclusive();
      else if (result.traceOverlapSplit) traceInconclusive();
      else if (!result.eligibleRequests || result.unknownOverlapCount) {
        process.stderr.write(!result.eligibleRequests
          ? 'echohar: no eligible requests were available for the overlap check.\n'
          : 'echohar: missing duration or unresolved start order prevents an overlap decision.\n');
        process.exitCode = 3;
      }
    }
  }
} catch (error) {
  process.stderr.write(`echohar: ${error.message}\n`);
  process.exitCode = 2;
}
