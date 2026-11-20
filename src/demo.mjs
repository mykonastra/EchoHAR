// A synthetic storefront page load. No captured traffic is embedded in the demo.
const pageStart = Date.UTC(2026, 0, 15, 12);
const origin = 'https://storefront.example';

function scriptFrame(scriptId, file, functionName, line) {
  return { scriptId, url: `${origin}/src/${file}`, functionName, lineNumber: line - 1, columnNumber: 8 };
}

const grid = scriptFrame('11', 'product-grid.js', 'loadRecommendations', 48);
const card = scriptFrame('12', 'product-card.js', 'loadRelatedProducts', 72);
const cartBadge = scriptFrame('13', 'cart-badge.js', 'updateCartBadge', 26);
const cartDrawer = scriptFrame('14', 'cart-drawer.js', 'refreshCart', 54);
const config = scriptFrame('15', 'store-config.js', 'loadConfig', 19);

function entry(path, offset, duration, transferBytes, mimeType, { frame, memoryCache = false } = {}) {
  const bodyBytes = Math.max(0, transferBytes - 96);
  const send = memoryCache ? 0 : 1;
  const receive = memoryCache ? 0 : Math.min(34, Math.floor(duration / 4));
  return {
    pageref: 'storefront',
    startedDateTime: new Date(pageStart + offset).toISOString(),
    time: duration,
    ...(frame ? { _initiator: { type: 'script', stack: { callFrames: [frame] } } } : {}),
    request: {
      method: 'GET', url: origin + path, httpVersion: 'h2',
      headers: [{ name: 'accept', value: mimeType }], queryString: [], cookies: [],
      headersSize: -1, bodySize: 0,
    },
    response: {
      status: 200, statusText: '', httpVersion: 'h2',
      headers: [{ name: 'content-type', value: mimeType }], cookies: [],
      content: { size: bodyBytes, mimeType }, redirectURL: '', headersSize: -1,
      bodySize: memoryCache ? 0 : bodyBytes,
      _transferSize: memoryCache ? 0 : transferBytes,
      ...(memoryCache ? { _fromMemoryCache: true } : {}),
    },
    cache: {}, timings: { send, wait: duration - send - receive, receive },
  };
}

export const demoHar = {
  log: {
    version: '1.2', creator: { name: 'EchoHAR sample generator', version: '1' },
    pages: [{
      id: 'storefront', title: 'Example storefront',
      startedDateTime: new Date(pageStart).toISOString(),
      pageTimings: { onContentLoad: 210, onLoad: 710 },
    }],
    entries: [
      entry('/', 0, 130, 7168, 'text/html'),
      entry('/assets/storefront.css', 45, 52, 4096, 'text/css'),
      entry('/assets/storefront.js', 50, 105, 28672, 'application/javascript'),
      entry('/assets/product.svg', 65, 84, 8192, 'image/svg+xml'),
      entry('/api/config', 160, 45, 1024, 'application/json', { frame: config }),
      entry('/api/recommendations', 200, 450, 81920, 'application/json', { frame: grid }),
      entry('/api/cart', 210, 160, 12288, 'application/json', { frame: cartBadge }),
      entry('/api/recommendations', 225, 330, 81920, 'application/json', { frame: card }),
      entry('/api/cart', 240, 130, 12288, 'application/json', { frame: cartDrawer }),
      entry('/api/recommendations', 275, 370, 81920, 'application/json', { frame: card }),
      entry('/api/cart', 530, 100, 12288, 'application/json', { frame: cartDrawer }),
      entry('/api/config', 2620, 2, 1024, 'application/json', { frame: config, memoryCache: true }),
    ],
  },
};

// The same action after two callers reuse the in-flight recommendations request.
// Cart refreshes and the cached config read are deliberately left in the example.
export const fixedDemoHar = {
  log: {
    ...demoHar.log,
    entries: demoHar.log.entries.filter(entry => !(
      entry.request.url.endsWith('/api/recommendations') &&
      entry._initiator?.stack.callFrames[0] === card
    )),
  },
};
