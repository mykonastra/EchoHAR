import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const portText = process.argv[2] ?? '4180';
if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
  console.error('Usage: node examples/live/server.mjs [port from 0 to 65535]');
  process.exit(1);
}
const [page, script] = await Promise.all(['index.html', 'storefront.js'].map(
  name => readFile(new URL(name, import.meta.url))
));
const product = JSON.stringify({ title: 'Field Notes', price: '$12.00', availability: 'In stock' });
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' }).end();
    return;
  }
  switch (req.url) {
    case '/':
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      return;
    case '/storefront.js':
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(script);
      return;
    case '/api/products/field-notes':
      console.log('GET /api/products/field-notes');
      await delay(260);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(product);
      return;
    default:
      res.writeHead(404).end();
  }
});
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? 'Port in use. Pass another port, for example: node examples/live/server.mjs 4181'
    : error.message);
  process.exitCode = 1;
});
server.listen(Number(portText), '127.0.0.1', () => {
  console.log('Storefront listening at http://127.0.0.1:' + server.address().port);
});
