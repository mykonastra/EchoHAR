# EchoHAR

**Which request fired again before the first one finished?**

Drop a browser network capture into EchoHAR and inspect repeated GETs and HEADs on a timeline. Copy a URL-free Markdown summary into your pull request. The inspector runs from a single HTML file, entirely on your machine.

[Open the standalone file](index.html) · [中文说明](README.zh-CN.md) · [Sample HAR](examples/storefront.har)

![EchoHAR showing three recommendation requests overlapping on a timeline, alongside a ranked list of repeat groups.](docs/inspector.png)

## Try a capture

1. Download [index.html](index.html) using GitHub’s **Download raw file** button, or open the copy in your checkout. Double-click it to launch the inspector in your browser. The storefront demo is already loaded.
2. Select the recommendations group. Its three requests start at **0, 25 and 75 ms**. The original takes **450 ms**, so both repeats are already in flight before it finishes. They account for **160 KiB** of recorded transfer. The call sites point to `product-grid.js:48` and `product-card.js:72`.
3. Select the config group. Its second read happens **2.46 seconds** later and comes from memory cache at **0 B**. Switch the repeat window to **1 second** and this group disappears.

To inspect your site, record one interaction in the browser Network panel and export a HAR. Drop it onto the inspector. **Copy report** copies the whole analysis using group IDs, ready to paste into an issue. [Chrome’s HAR export guide](https://developer.chrome.com/docs/devtools/network/reference#save-as-har)

## Use it in CI

The CLI requires Node.js 22 or newer. Run it directly from the checkout without installing packages.

```sh
# See the built-in example in your terminal.
node bin/echohar.mjs --demo

# Write a Markdown report a reviewer can read.
node bin/echohar.mjs examples/storefront.har > report.md

# Apply a budget of zero overlapping repeats to a controlled capture.
node bin/echohar.mjs capture.har --window-ms 1000 --fail-on-overlap

# Emit structured output for scripts. Use - to read a HAR from stdin.
node bin/echohar.mjs capture.har --format json
```

Exit code **0** means analysis succeeded, **1** means the optional overlap gate fired, and **2** means the input or command was invalid. The gate still prints the report. Run `node bin/echohar.mjs --help` for the full interface.

## Reading the results

| Measure | Meaning |
| --- | --- |
| Repeat group | At least two matching requests. The gap between consecutive starts is at most the selected window, initially 5 seconds. A longer gap starts a new group. |
| In-flight overlap | A repeat started before a prior request in its group reached its recorded end. One repeat counts once, even if two earlier requests were active. Missing durations limit what can be confirmed. |
| Repeat transfer | Sum of known `response._transferSize` values after the first request in each group. A recorded zero counts as zero. Missing sizes are reported separately. |
| Cache | An explicit disk or memory cache signal, or an HTTP 304 revalidation. A 304 can still transfer bytes. |

EchoHAR matches the HTTP method, canonical full URL (including query order and values), page reference when supplied, and captured request headers and cookies. Fragments are ignored. It skips methods other than GET and HEAD, requests with evidence of a body, and entries with unusable identity or timing data. Groups are ranked by known repeat transfer, then repeat count.

When a capture includes Chrome initiator metadata, the request table shows the source file and line that triggered each request. Other exporters can omit this metadata. Repeated requests can be deliberate. Check the call site, retry logic and freshness requirements before removing a call. Sanitized HARs can omit credentials, and header changes such as per-request trace IDs can split otherwise similar calls.

## What the report contains

The local inspector shows the host, path and available call sites. The default Markdown and JSON reports use group IDs and retain counts and transfer measurements. JSON also includes relative timings, statuses and cache signals. The original URL, filename, call sites, absolute timestamps, headers, cookies and bodies are excluded. With the CLI’s explicit `--include-endpoints` option, reports include the endpoint host and path. Review those fields before sharing.

## Develop

```sh
npm test
npm run build
```

The browser UI and CLI share [the same analysis function](src/analyze.mjs). Edit the UI in [web/](web/), then rebuild the root HTML. The build inlines the code and styles and adds a policy that blocks network connections. The [sample recording](examples/storefront.har) is synthetic. If you report a grouping bug, a small synthetic HAR plus the expected grouping is enough to reproduce it.

[MIT license](LICENSE)
