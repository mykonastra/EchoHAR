# EchoHAR

**Find the request that fired three times. Check the fix in a second capture.**

Drop a browser HAR or a Playwright `.har.zip` into one offline HTML file. See which requests overlapped, follow their recorded call sites, and compare the same action after a fix. Paste the URL-free report into a pull request or run the same check in CI.

[Standalone HTML file](index.html) · [中文说明](README.zh-CN.md) · [GitHub Action](#use-it-in-github-actions) · [Live storefront](examples/live/README.md)

**A bug you can replay.** With Refine 4.58.0, opening a list sent one GET. Version 5.0.6 sent two in the same React development setup. Both runs rendered the same post. In **Compare**, click **Replay Refine #7132**, then select **Ignore traceparent** to see the repeat in the recordings with tracing enabled. [Four recordings and upstream fix](examples/refine-7132/README.md) · [Record the case yourself](examples/refine-7132/README.md#record-fresh-captures-with-refine)

![EchoHAR showing that the same list action sent one GET in Refine 4.58.0 and two overlapping GETs in 5.0.6.](docs/comparison.png)

<details>
<summary>Watch the recorded case in nine seconds</summary>

![Replay Refine #7132, enable Ignore traceparent, and open the affected route to see the two original requests.](docs/refine-replay.gif)

</details>

## See a fix in 30 seconds

Download [index.html](index.html) with GitHub’s **Download raw file** button and open it in your browser. Select **Compare**. The built-in pair shows one change at a glance.

| Storefront demo | Before | After |
| --- | ---: | ---: |
| Recommendations API calls | 3 | 1 |
| Calls overlapping a prior request on that route | 2 | 0 |
| Known transfer on repeat calls to that route | 160 KiB | 0 B |

The cart still has a repeat, so the page-wide overlap count falls from three to one. Select a route in the comparison table to inspect its original request timeline and recorded call sites. Switch between Before and After in the detail view. For your own comparison, record the same action twice, then load each HAR into its slot. A repeat-bearing route missing from one capture is marked **Before only** or **After only**. Check the interaction’s visible result separately.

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

The [action](action.yml) compares two HARs from the same test scenario and writes the redacted report to the job summary. Run the same browser test with the same fixture data and check the visible outcome in both runs. EchoHAR matches exact site origins by default. Give each Playwright browser context its own `recordHar.path` and close it to flush the file. [Working capture example](qa/browser/run.mjs)

Already recording Playwright artifacts? Pass the `.har.zip` files straight to the CLI, the offline page or the action. EchoHAR reads the single `.har` member and leaves the response attachments compressed. It supports ordinary ZIP archives with a stored or deflated HAR of up to 128 MiB. For other archives, extract the HAR you need and open it directly. [Playwright HAR archives](https://playwright.dev/docs/mock#recording-a-har-file)

```sh
node bin/echohar.mjs --compare before.har.zip after.har.zip --fail-on-regression
```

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

In an application checkout, a vendored copy under `.ci/echohar` uses `uses: ./.ci/echohar`. A published copy can be referenced directly by its repository and commit. The step outputs `verdict` (`clear`, `regression`, `inconclusive`, `error`) and `exit_code`. Only `clear` passes the job step. The action needs no repository write permissions. [Workflow example](.github/workflows/ci.yml)

### Compare runs on different localhost ports

The included ticket widget showed **2 balcony tickets** in both runs. Each test server started on an available port. Load the [before ZIP](examples/local-ports/before.har.zip) and [after ZIP](examples/local-ports/after.har.zip) in **Compare**. Initially the two origins have no shared resources. Confirm that they are the same service, select **Pair local ports**, and open the availability route. It went from one GET to three, with two additional overlaps. [Server receipts](examples/local-ports/receipts.json)

```sh
node bin/echohar.mjs --compare examples/local-ports/before.har.zip examples/local-ports/after.har.zip --pair-local-ports --fail-on-regression
```

The example exits **1**. For the same behavior in the action, set `pair_local_ports: 'true'`. Pairing requires one HTTP(S) loopback origin per capture, with the same hostname and scheme and different ports. EchoHAR can align matching browser-generated Host, authority, Origin and Referer fields. Paths with origin-sensitive `Vary` declarations stay on their original ports. Credentials, query values, custom headers and third-party requests retain their identities. To record it yourself, install the browser-test dependencies described below and run `node qa/browser/local-ports.mjs`. [Recorder](qa/browser/local-ports.mjs)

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

Comparison counts repeats within each capture, then displays a route per method, origin and path. Under each route it checks exact URLs, recorded cookies, request headers and response `Vary`. For the same request signature, EchoHAR collects the names declared by `Vary` across its responses. Reordering those declarations leaves the comparison unchanged. The cross-capture key excludes `traceparent` unless protected by `Vary`. Rotating a custom API key, changing a signed URL, or switching user agents can make a comparison inconclusive. An HTTP 2xx or 304 on only one side changes response coverage. If a shared resource gets worse while a sibling changes coverage, EchoHAR reports the observed increase and withholds the route-wide delta. Opposing resource changes are marked **Mixed** even when their totals cancel out.

Unknown timing can leave an overlap undecidable. **No increase** means the timing bounds rule out a regression even though the exact change is unknown. Byte deltas require known sizes on every repeat. A shared path alone is insufficient to pass the gate when the captures have no comparable resource. Reports omit private matching values. Check application output separately.

Some recorders give several calls exactly the same start time. EchoHAR shows a range when their order affects overlap. If those calls have different transfer sizes and any could have been the first, the repeat total shows a lower bound. A change in tracing alone can also make a strict comparison inconclusive. **Incomplete input** means an omitted entry could explain the apparent change. Inspect the readable groups or record the action again. Use separate baseline and candidate files for a gated run, even when they happen to contain identical data.

## What the report contains

Header values ignore surrounding HTTP spaces and tabs. Page IDs are local to each export. If an archive assigns some calls to pages, or declares multiple pages, requests missing their page reference still count toward traffic. They cannot establish repeats. The report flags affected comparisons and can still confirm a regression on an independent resource. When neither references nor multiple declared pages are available, the capture has one observable scope. A missing response status can also leave successful-response coverage undecidable.

The local inspector shows the host, path and available call sites. The default Markdown and JSON reports use group IDs and retain counts and transfer measurements. JSON also includes relative timings, statuses and cache signals. The original URL, filename, call sites, absolute timestamps, headers, cookies and bodies are excluded. With the CLI’s explicit `--include-endpoints` option, reports include the endpoint host and path. Review those fields before sharing.

## Develop

```sh
npm test
npm run build
```

The browser UI and CLI share [the same analysis function](src/analyze.mjs). Edit the UI in [web/](web/), then rebuild the root HTML. The build inlines the code and styles and adds a policy that blocks network connections. The [sample recording](examples/storefront.har) is synthetic. If you report a grouping bug, a small synthetic HAR plus the expected grouping is enough to reproduce it.

The optional [Chromium check](qa/browser/run.mjs) runs the live storefront on loopback, records two HARs, checks the visible product and server receipts, then verifies both CLI exit codes and the offline comparison screen. From `qa/browser`, run `npm ci`, `npx --no-install playwright-core install chromium`, and `npm run check`. To use a system Chrome installation, set `ECHOHAR_CHROME` to its executable path.

[MIT license](LICENSE)
