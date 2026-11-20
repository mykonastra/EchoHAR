#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { analyzeHar } from '../src/analyze.mjs';
import { demoHar } from '../src/demo.mjs';
import { formatMarkdown, publicReport } from '../src/report.mjs';

const help = `EchoHAR — find repeated requests in a browser capture

  echohar <capture.har> [options]
  echohar --demo [options]
  echohar - [options]             Read a HAR from standard input

  --window-ms N         Maximum gap between starts in a group (default 5000)
  --format markdown|json
                        Output format (default markdown)
  --include-endpoints   Include host and path in the output; review before sharing
  --fail-on-overlap     Exit 1 if any repeated request overlaps a prior request
  -h, --help            Print usage

Exit codes: 0 success, 1 overlap gate triggered, 2 usage or input error.
`;

function parseArgs(args) {
  const opts = { windowMs: 5000, format: 'markdown', includeEndpoints: false, gate: false };
  const sources = [];
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (positional) sources.push({ path: arg });
    else if (arg === '--') positional = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--demo') sources.push({ demo: true });
    else if (arg === '--include-endpoints') opts.includeEndpoints = true;
    else if (arg === '--fail-on-overlap') opts.gate = true;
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
  if (!opts.help && sources.length !== 1) throw Error('Choose one HAR file, standard input (-), or --demo.');
  return { ...opts, source: sources[0] };
}

async function loadHar(source) {
  if (source.demo) return demoHar;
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

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) process.stdout.write(help);
  else {
    const result = analyzeHar(await loadHar(opts.source), { windowMs: opts.windowMs });
    const output = opts.format === 'json'
      ? JSON.stringify(publicReport(result, opts), null, 2) + '\n'
      : formatMarkdown(result, opts);
    process.stdout.write(output);
    if (opts.gate && result.overlapCount > 0) process.exitCode = 1;
  }
} catch (error) {
  process.stderr.write(`echohar: ${error.message}\n`);
  process.exitCode = 2;
}
