// Inline the local ES modules for file:// use. There are no build dependencies.
import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const read = async path => (await readFile(new URL(path, root), 'utf8')).replace(/\r\n/g, '\n');
function stripExports(source) {
  return source.replace(/^export (?=(?:const|class|(?:async )?function) )/gm, '');
}
async function wrapModule(path, names, imports = []) {
  let body = stripExports(await read(path));
  for (const statement of imports) {
    if (!body.includes(statement)) throw Error('Missing expected import in ' + path);
    body = body.replace(statement, '');
  }
  if (/^(?:import|export)\s/m.test(body)) throw Error('Unsupported inline module shape in ' + path);
  return `const { ${names.join(', ')} } = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();`;
}
function replaceOnce(template, pattern, generate) {
  if (!pattern.test(template)) throw Error('Missing template marker: ' + pattern);
  return template.replace(pattern, generate);
}
const [template, css, manifest, capture, analysis, demo, refine, report, compare, ports, app] = await Promise.all([
  read('web/index.html'), read('web/styles.css'), read('package.json'), wrapModule('src/capture.mjs', ['parseCaptureBytes', 'CaptureArchiveError']),
  wrapModule('src/analyze.mjs', ['analyzeHar', 'compareResourceEvidence', 'varyFields']),
  wrapModule('src/demo.mjs', ['demoHar', 'fixedDemoHar']), wrapModule('src/refine-case.mjs', ['refineTraces']), wrapModule('src/report.mjs', ['formatMarkdown']),
  wrapModule('src/compare.mjs', ['compareResults', 'formatComparisonMarkdown'], [
    "import { compareResourceEvidence } from './analyze.mjs';",
  ]), wrapModule('src/local-ports.mjs', ['findLocalPortPair', 'comparePortPair'], [
    "import { analyzeHar, varyFields } from './analyze.mjs';",
    "import { compareResults } from './compare.mjs';",
  ]), read('web/app.mjs'),
]);
const entry = app.replace(/^import\s*\{[^}]+\}\s*from\s*['"]\.\.\/src\/(?:analyze|demo|refine-case|report|compare|capture|local-ports)\.mjs['"];?\s*$/gm, '');
if (/^(?:import|export)\s/m.test(entry)) throw Error('Unexpected module in browser entry point.');
const script = [capture, analysis, demo, refine, report, compare, ports, entry].join('\n\n').replace(/<\/script/gi, '<\\/script');
const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";
let html = replaceOnce(template, /<head>/i, () => `<head>\n  <meta http-equiv="Content-Security-Policy" content="${policy}">`);
const version = JSON.parse(manifest).version;
if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)*$/.test(version)) throw Error('Invalid package version.');
html = replaceOnce(html, /<title>EchoHAR — /, () => `<title>EchoHAR v${version} — `);
html = replaceOnce(html, /<link\b[^>]*href=["'](?:\.\/)?styles\.css["'][^>]*>/i, () => `<style>\n${css}\n</style>`);
html = replaceOnce(html, /<script\b[^>]*src=["'](?:\.\/)?app\.mjs["'][^>]*>\s*<\/script>/i,
  () => `<script type="module">\n${script}\n</script>`);
await writeFile(new URL('index.html', root), html, 'utf8');
console.log('Built standalone index.html (' + (Buffer.byteLength(html) / 1024).toFixed(1) + ' KiB).');
