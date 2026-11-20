# Replaying Refine issue 7132

An upgrade from Refine 4.58.0 to 5.0.6 caused a list to fetch twice on its initial mount in React development Strict Mode. The upstream project traced this to eager access of a query cancellation signal and merged a fix. [Original report](https://github.com/refinedev/refine/issues/7132) · [Upstream fix](https://github.com/refinedev/refine/pull/7426)

These four HARs were recorded independently with the published packages, a minimal local `useList({ resource: "posts" })` app and a loopback HTTP data provider. Both versions used React and React DOM 18.2.0 in development Strict Mode. Refine v4 resolved TanStack React Query 4.44.0 and v5 resolved 5.81.5. The same local server returned the same post after a 250 ms delay. The app displayed **Same post** in all four runs. Playwright 1.65.1 recorded calls to the posts API in Chromium 157.0.8103.80 with response bodies omitted. Server receipt counts matched the HARs.

| Capture | List GETs received | HTTP status | Matching evidence |
| --- | ---: | --- | --- |
| [v4 plain](v4-plain.har) | 1 | 200 | Single call |
| [v5 plain](v5-plain.har) | 2 | 200, 200 | One overlap |
| [v4 traced](v4-traced.har) | 1 | 200 | Single call with a trace header |
| [v5 traced](v5-traced.har) | 2 | 200, 200 | Two overlapping calls with distinct trace span IDs |

The data provider adds a per-request `traceparent` header only in the **traced** pair. This is an additional controlled variation. It was introduced here to exercise the matching rule, independently of the upstream bug. These captures exercise the reported version change in development. No production build or upstream fixed release was measured.

## Replay locally

Open EchoHAR, choose **Compare**, and drop v4 into Before and v5 into After. The plain pair shows one additional overlapping call. The traced pair shows a warning under strict header matching. Select **Ignore traceparent** to compare calls that differ only in that header.

From the repository root, run the same comparisons in CI.

```sh
# Exit 1. The default matcher observes an increase.
node bin/echohar.mjs --compare examples/refine-7132/v4-plain.har examples/refine-7132/v5-plain.har --fail-on-regression

# Exit 3. Strict matching detects an ambiguous split.
node bin/echohar.mjs --compare examples/refine-7132/v4-traced.har examples/refine-7132/v5-traced.har --fail-on-regression

# Exit 1. Both calls match after excluding the trace header.
node bin/echohar.mjs --compare examples/refine-7132/v4-traced.har examples/refine-7132/v5-traced.har --ignore-traceparent --fail-on-regression
```

## Record fresh captures with Refine

From the EchoHAR repository root, run these commands with Node.js 22 or newer. The example installs its own dependencies.

```sh
cd examples/refine-7132/reproduce
npm ci
npx --no-install playwright-core install chromium
npm run record
```

If you have Chrome installed, set `ECHOHAR_CHROME` to its executable path and skip the browser download. A minimal Linux host may also need Chromium’s system libraries. Playwright can install them with `npx --no-install playwright-core install --with-deps chromium`.

The recorder starts a loopback server on one port and mounts the list in a fresh browser context for each capture. Both bundles use the same React component and data provider. The provider uses the same fetch in both runs, without forwarding an abort signal. [Example app](reproduce/app.jsx)

The lockfile installs both published Refine versions under npm aliases. Version 4.58.0 resolves React Query 4.44.0 and version 5.0.6 resolves React Query 5.81.5. The experiment measures those complete dependency trees. Attributing the change to an individual component requires a separate comparison. [Pinned dependency tree](reproduce/package-lock.json)

In each run, the [recorder](reproduce/record.mjs) waits until the heading **Same post** is visible and network activity settles. It allows the app to contact only the loopback fixture. The server records every GET to `/api/posts`, and Playwright writes the matching HAR without response bodies.

The command prints a fresh output directory under the system temporary directory. To retain a run elsewhere, use `npm run record -- <existing-parent-directory>`. Each run creates a new subdirectory containing the four HARs and **receipts.json**. The JSON includes installed package and browser versions, observed heading text, the server’s request list for each capture, HAR status codes, and CLI results. Open the fresh HARs in EchoHAR to inspect the timings.

A successful run observes **1, 2, 1, 2 GETs** for v4 plain, v5 plain, v4 traced, and v5 traced. The plain comparison returns **1**, the strict traced comparison **3**, and the traced comparison with `--ignore-traceparent` **1**. The recorder checks those expected gate results and exits **0** when all assertions pass.
