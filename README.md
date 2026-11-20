# EchoHAR

**Find the request that fired three times. Check the fix in a second capture.**

Open a HAR from your browser, follow an overlapping request to its call site, then compare the same action after a code change. Paste the URL-free report into a pull request. EchoHAR runs from one offline HTML file and also ships a CLI.

[Download the HTML](index.html) · [中文说明](README.zh-CN.md) · [GitHub Action](#use-it-in-github-actions) · [Live storefront](examples/live/README.md)

**A bug you can replay.** With Refine 4.58.0, opening a list sent one GET. Version 5.0.6 sent two in the same React development setup. Both runs rendered the same post. In **Compare**, click **Replay Refine #7132**, then select **Ignore traceparent** to see the repeat in the recordings with tracing enabled. [Four recordings and upstream fix](examples/refine-7132/README.md)

![EchoHAR comparing a pair of storefront captures. Recommendation calls drop from three to one. Cart and config remain unchanged.](docs/comparison.png)

## See a fix in 30 seconds

Download [index.html](index.html) with GitHub’s **Download raw file** button and open it in your browser. Select **Compare**. The built-in pair shows one change at a glance.

| Storefront demo | Before | After |
| --- | ---: | ---: |
| Recommendations API calls | 3 | 1 |
| Calls overlapping a prior request on that route | 2 | 0 |
| Known transfer on repeat calls to that route | 160 KiB | 0 B |

The cart still has a repeat, so the page-wide overlap count falls from three to one. For your own comparison, record the same action twice, then load each HAR into its slot. A route missing from one capture is marked **Before only** or **After only**. Check the interaction’s visible result separately.

To record the traffic yourself, run `node examples/live/server.mjs` and open the URL it prints. Click **Load product** with each request strategy. Three widgets render the same title, price and stock in both runs. Sharing one in-flight promise changes the product endpoint from three GETs to one. [Walk through the reproduction](examples/live/README.md)

## Try a capture

1. Select **Inspect**. The single-capture storefront demo is already loaded.
2. Select the recommendations group. Its three requests start at **0, 25 and 75 ms**. The original takes **450 ms**, so both repeats are already in flight before it finishes. They account for **160 KiB** of recorded transfer. The call sites point to `product-grid.js:48` and `product-card.js:72`.
3. Select the config group. Its second read happens **2.46 seconds** later and comes from memory cache at **0 B**. Switch the repeat window to **1 second** and this group disappears.

To inspect your site, record one interaction in the browser Network panel and export a HAR. Drop it onto the inspector. **Copy report** copies the whole analysis using group IDs, ready to paste into an issue. Hosting the same HTML on GitHub Pages also works; open the site with the fragment `#refine` to share the recorded case. [Chrome HAR export](https://developer.chrome.com/docs/devtools/network/reference#save-as-har) · [GitHub Pages setup](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

<details>
<summary>View the request timeline</summary>

![The inspector shows when each overlapping recommendations request started and which script initiated it.](docs/inspector.png)

</details>

## Use it in GitHub Actions

The [action](action.yml) compares two HARs from the same test scenario and writes the redacted report to the job summary. It runs the bundled CLI using the runner’s JavaScript action runtime. Place this step after the test has produced the baseline and candidate files.

```yaml
- name: Check repeated network calls
  id: echohar
  uses: ./ # In a checkout of EchoHAR; use the published repository@ref from another repo.
  with:
    before: captures/before.har
    after: captures/after.har
    window_ms: '5000'
    ignore_traceparent: 'false'
```

The step outputs `verdict` (`clear`, `regression`, `inconclusive`, `error`) and `exit_code`. Only `clear` passes the job step. The action reads the supplied files and needs no repository write permissions. [Tested workflow example](.github/workflows/ci.yml)

## Use the CLI

The CLI requires Node.js 22 or newer. Run it directly from the checkout without installing packages.

```sh
# See the built-in example in your terminal.
node bin/echohar.mjs --demo

# Write a Markdown report a reviewer can read.
node bin/echohar.mjs examples/storefront.har > report.md

# Apply a budget of zero overlapping repeats to a controlled capture.
node bin/echohar.mjs capture.har --window-ms 1000 --fail-on-overlap

# Compare the sample pair. Exit nonzero if a shared route gets worse or coverage is inconclusive.
node bin/echohar.mjs --compare examples/storefront.har examples/storefront.after.har --fail-on-regression

# Emit structured output for scripts. Use - to read a HAR from stdin.
node bin/echohar.mjs capture.har --format json
```

Exit code **0** means the requested command succeeded. With a gate enabled, **1** means an observed overlap (single capture) or an increase in repeats or overlaps on a comparable route or resource (two captures). **3** means inconclusive. Causes include missing eligible observations, insufficient timing data, ambiguous trace headers and changed coverage. A confirmed finding takes precedence. **2** means input or usage error. Both gates print the report to stdout.

## Reading the results

| Measure | Meaning |
| --- | --- |
| Repeat group | At least two matching requests. The gap between consecutive starts is at most the selected window, initially 5 seconds. A longer gap starts a new group. |
| In-flight overlap | A repeat started before a prior request in its group reached its recorded end. One repeat counts once, even if two earlier requests were active. Missing durations limit what can be confirmed. |
| Repeat transfer | Sum of known `response._transferSize` values after the first request in each group. A recorded zero counts as zero. Missing sizes are reported separately. |
| Cache | An explicit disk or memory cache signal, or an HTTP 304 revalidation. A 304 can still transfer bytes. |

EchoHAR matches the HTTP method, canonical full URL (including query order and values), page reference when supplied, and captured request headers and cookies. Fragments are ignored. It skips methods other than GET and HEAD, requests with evidence of a body, and entries with unusable identity or timing data. Groups are ranked by known repeat transfer, then repeat count.

When a capture includes Chrome initiator metadata, the request table shows the source file and line. Repeated requests can be deliberate. Check the call site, retry logic and freshness requirements before removing a call. Sanitized HARs can omit credentials. When only `traceparent` splits nearby calls, strict mode warns you. **Ignore traceparent** (CLI `--ignore-traceparent`) groups those calls unless the response specifies `Vary: traceparent` or `Vary: *`. Authentication, cookies and other request headers still participate in matching.

Comparison counts repeats within each capture, then displays a route per method, origin and path. Under each route it compares exact URLs and recorded representation details, including credentials, language, range and request fields named by `Vary`. Changing credentials between runs can make a route inconclusive. Signed URLs with changing query values also change coverage. If a resource returned HTTP 2xx or 304 in only one recording, coverage changed even if both recordings contain its URL. An increase on one resource and a decrease on another are marked mixed even if the route totals are equal.

Duration and transfer size are separate measurements. Unknown timing can leave an overlap undecidable. Byte deltas require known sizes on every repeat. Reports omit private matching values. Check application output separately.

## What the report contains

The local inspector shows the host, path and available call sites. The default Markdown and JSON reports use group IDs and retain counts and transfer measurements. JSON also includes relative timings, statuses and cache signals. The original URL, filename, call sites, absolute timestamps, headers, cookies and bodies are excluded. With the CLI’s explicit `--include-endpoints` option, reports include the endpoint host and path. Review those fields before sharing.

## Develop

```sh
npm test
npm run build
```

The browser UI and CLI share [the same analysis function](src/analyze.mjs). Edit the UI in [web/](web/), then rebuild the root HTML. The build inlines the code and styles and adds a policy that blocks network connections. The [sample recording](examples/storefront.har) is synthetic. If you report a grouping bug, a small synthetic HAR plus the expected grouping is enough to reproduce it.

The optional [Chromium check](qa/browser/run.mjs) runs the live storefront on loopback, records two HARs, checks the visible product and server receipts, then verifies both CLI exit codes and the offline comparison screen. From `qa/browser`, run `npm ci`, `npx --no-install playwright-core install chromium`, and `npm run check`. To use a system Chrome installation, set `ECHOHAR_CHROME` to its executable path.

[MIT license](LICENSE)
