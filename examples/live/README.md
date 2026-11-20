# Reproduce three requests becoming one

The title, price and inventory widgets all need the same product. In the first version each widget calls `fetch`. In the second, all three await one pending promise. Both render **Field Notes · $12.00 · In stock**. A 260 ms server delay makes their timing visible.

Run the fixture from the repository root with Node.js 22 or newer.

```sh
node examples/live/server.mjs
```

1. Open [the local storefront](http://127.0.0.1:4180/). In the browser’s Network panel, start recording and clear earlier entries.
2. Choose **Before · each widget fetches**. Click **Load product** once, wait for the price to appear, and export the Network log as `before.har`. You should see three successful GETs to `/api/products/field-notes`.
3. Reload the same page, choose **After · share one pending request**, and clear the Network panel again. Click **Load product** once. After the same price and availability appear, export `after.har`. There should be one GET to the same endpoint.
4. Open EchoHAR’s root `index.html`, choose **Compare** and load the two files. The product route appears in both captures. Its calls go from 3 to 1 and overlapping repeats go from 2 to 0.

The server binds to the loopback address and uses only Node built-ins. Keep it running on the same port for both recordings. Each click fetches fresh product data, including in the fixed version. The server prints a line for each product GET it receives. Where Chrome exports its initiator stack, EchoHAR can also show a source location inside [storefront.js](storefront.js).
