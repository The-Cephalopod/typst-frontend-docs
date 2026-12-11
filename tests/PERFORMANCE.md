# Frontend latency investigation

Measured on 2026-12-11 with Node 24.24.0 and headless Microsoft Edge 158.0.4370.61 on the same Windows host. The browser tests use the real pinned Monaco, Typst WebAssembly, renderer, and default fonts. GitHub reads in startup tests are deterministic fixtures. These are local development measurements, not production service-level guarantees.

## Final validation

The finished implementation records a **103.95 ms median edit-to-preview** (baseline approximately 229 ms), **141.9 ms maximum/p95** across eight isolated edits, **16.3 ms median typing proxy**, and **zero typing long tasks**. Raw samples and source SHA-256 values are in `measurements/final/measurements.json`. The final 20,000-file check records an 83.4 ms median broad filter including its 70 ms debounce, 8.2 ms folder expansion, and 48/47 mounted file rows at the top/end.

The final matched asset-loader comparison uses identical current source except the original `getEngine` initialization, real cached dependencies, and 100 ms per mirrored response. Runtime readiness improves **761 → 602.9 ms**; first preview **1062.7 → 1025.8 ms**. Raw evidence is in `measurements/final-assets-baseline/startup.json` and `measurements/final/startup.json`. Monaco preloading independently improved styled editor readiness **1070.3 → 966.5 ms** (`measurements/latency-assets-controlled/startup.json`, `measurements/latency-monaco/startup.json`), with one transfer per resource and unchanged bytes. These controlled tests isolate request ordering and do not simulate Internet bandwidth or HTTP/2 prioritization.

All 71 Node test reports pass, along with the real-browser rendering, interactions, fonts, branch/pull-request workflow, project tools, IndexedDB drafts, large tree, startup, and incremental-SVG differential checks. Font recovery and the broader workflow checks use the frozen real dependencies after live-CDN transfers timed out. The live-CDN performance and rendering comparisons remain separate evidence.

The native SVG cache applies the pinned renderer's immediate-child reuse instructions to lazily parsed page trees, preserves unchanged strings, and sends the existing page deltas. It retains static CSS/JS from a cheap selection on the current layout, accumulates glyph/clip resources, bounds shared resources and retained patch data, and rebases the paired sessions at the limit. Any unsupported or malformed native patch falls back to full SVG for that session without disabling incremental compilation. Errors, PDF export, font changes, and project resets are covered by behavior tests.

`measurements/native-svg-production-differential/differential.json` compares the actual production path to a full render of the same vector over 13 scenarios: 90-page edits and navigation, page insertion/removal, syntax recovery, included files, SVG image changes, gradients/clipping, repository fonts, PDF then editing, and reset. All page text and geometry match. Eleven comparisons have identical pixels; two differ at two card-corner pixels by one channel value. The test allows at most four such pixels with a maximum one-value channel difference. PNG artifacts can be regenerated and are excluded from Git.

Warm rendering plus packaging now costs about **0.7 ms**, leaving roughly **24 ms** in the pinned WASM compiler. There is a startup tradeoff: bootstrapping the 90-page native SVG cache costs about 223 ms, versus roughly 153–159 ms for the former full-render/parse stage. This is paid once per paired session/rebase; ordinary edits avoid generating approximately 19 MB of full SVG. Real cold-load time remains sensitive to CDN transfer variation. These limits are explicit; the results do not establish an absolute optimum for every possible Typst document.

## Measurements and changes

Each production optimization was followed by measurements of its affected path. This table records individual rounds; final measurements above supersede intermediate values. The long-document browser test also checks 90-page rendering, viewport mounting, unchanged-page reuse, scroll/zoom, source navigation, PDF export, syntax recovery, changing page counts, and project reset.

| Path | Before | After | Evidence |
| --- | ---: | ---: | --- |
| Rapid filtering, 20,000 files: render CPU, median of 3 bursts | 79.4 ms | 1.1 ms | `measurements/latency-baseline/file-tree.json`, `measurements/latency-filter/file-tree.json` |
| Known-branch opening, 100 ms per API response: model ready, median of 3 | 582.6 ms | 474.2 ms | `measurements/latency-baseline-controlled/startup.json`, `measurements/latency-startup/startup.json` |
| Same opening: first rendered preview | 636.6 ms | 524.1 ms | Same startup artifacts |
| Repeated source indexing, 24.4 MB: callback stall, median of 8 | ~89 ms | ~0.03 ms | `measurements/latency-index-baseline/source-index.json`, `measurements/latency-index/source-index.json` |
| Uncached source discovery, 24.4 MB: median of 8 scans | ~39.7 ms | ~7.2 ms | `measurements/latency-source-order-baseline/source-order.json`, `measurements/latency-source-order/source-order.json` |
| 90-page edit: worker splitting/packaging | ~47 ms | ~3 ms | `measurements/latency-baseline-profile/measurements.json`, `measurements/latency-svg/measurements.json` |
| 90-page edit: edit-to-preview, median of 8 | ~229 ms | ~185 ms | Same preview artifacts |
| Known-branch opening after both API optimizations: model ready | 582.6 ms | 370.2 ms | `measurements/latency-baseline-controlled/startup.json`, `measurements/latency-tree-api/startup.json` |
| Same opening: first rendered preview | 636.6 ms | 423.1 ms | Same startup artifacts |
| Cold CDN startup: first preview, median of 3 fresh contexts | 6036.6 ms | 5081.9 ms | `measurements/latency-assets-baseline/startup.json`, `measurements/latency-assets/startup.json` |
| Cold path sort, 20,000 files | 50.5 ms | 1.7 ms | `measurements/latency-tree-baseline/file-tree-broad.json`, `measurements/latency-tree/file-tree-broad.json` |
| Paused broad filter, 20,000 matches: query to paint | 457.1 ms | 87.6 ms | Same file-tree artifacts |
| Expanding a 20,000-file folder: click to paint | 364.1 ms | 8.3 ms | Same file-tree artifacts |

The filter listener previously passed its `InputEvent` to `setTimeout` as the delay, bypassing the intended 70 ms debounce. Coalescing rapid input removes intermediate broad-query renders. The final narrow query waits for that debounce: median final-input-to-paint rose from about 49 ms to 83 ms while the whole burst fell from 477 ms to 229 ms. Broad queries and folder expansion are measured separately; the rapid-input result does not establish their performance.

The known-branch change overlaps repository metadata and ref reads. Its controlled startup measurement initializes Monaco and Typst before the timed opening. It excludes runtime downloads and proves the saved API round trip, not an equivalent improvement to cold Internet startup.

The original startup benchmark recorded a loaded, interactive editor model after two frames. Investigation found that Monaco can resolve its loader before its stylesheet loads. Later startup artifacts explicitly require the Monaco stylesheet and define this as `editorReady`; the earlier values above are labeled model readiness. First-preview measurements are independent of that editor-styling check.

The source index chooses the next matching occurrence instead of allocating all matches in all included sources. Equivalence tests cover repeated and overlapping text, included-file order, whitespace fallback, real match lengths, and shorter probes. The first uncached source-discovery scan is measured separately; the small warm median does not hide that initial cost.

Source discovery also avoids redundant optional-prefix regex work and skips function-call scans when the source contains no opening parenthesis. The initial 24.4 MB index callback fell from about 43 ms to 11 ms; subsequent callbacks remain below 0.1 ms in this fixture.

The SVG change replaces a large `startsWith` comparison with bounded `slice(...) === previous` equality. It proves the same string contents and retains the full existing XML parser, malformed-output fallback, page transport, and renderer. A CPU benchmark of the actual parser plus delta comparison on 19.4 MB of SVG records approximately 39.6 ms to 2.8 ms (`measurements/svg-audit/svg-parts.json`). The optional worker profile confirms this improvement in the real browser pipeline.

The second GitHub startup change overlaps commit metadata and tree reads at the same immutable commit ID. It still takes the base tree SHA for future writes from commit metadata. Codeberg retains its ordered tree lookup. Deferred-response tests cover route changes, failures, and the base tree identity.

Runtime initialization starts the WASM downloads before the runtime bundle finishes loading. An optional helper from that same pinned package resolves the default font URLs and overlaps their downloads with WASM. The normal loader remains the fallback. Shared response promises prevent duplicate downloads; failed unused prefetches can retry when consumed. VM interleaving tests cover early rejections, HTTP errors, optional-helper failure, shared initialization, and a late font manifest. The browser independently asks the actual pinned font loader for its list and checks that the same 17 fonts loaded, in order. Real CDN timings remain noisy: these runs show both the removed dependencies and bandwidth contention, so the observed 15.8% gain is not a general Internet guarantee.

The file tree now reuses a lazily initialized collator and virtualizes more than 500 visible folder/file entries with fixed 27 px rows and overscan. The 20,000-file fixture mounts about 48 rows at the top and 47 at the end. The browser checks both scroll directions, file clicks, selection/dirty state after remounting, resize, filtering, collapse, and reset cleanup. The 70 ms filter debounce remains part of the 88 ms broad-filter result. `measurements/latency-tree/measurements.json` records the subsequent whole-app check: typing remains around 18 ms, with no typing long tasks; preview remains around 185 ms.

## Baseline

`measurements/latency-baseline/measurements.json` records 40 typing samples and 8 isolated-edit preview samples for approximately 413 KB of source producing 90 pages. The baseline median typing proxy is about 18 ms and preview latency about 229 ms. The typing measurement runs from keydown to the second animation frame. Preview timing includes browser dispatch, the preview deadline, real WASM compilation, SVG generation/transport, visible DOM mounting, readiness polling, and two animation frames.

`measurements/latency-baseline-profile/measurements.json` records optional worker profiling. The last eight isolated edits spend approximately 24 ms compiling, 79 ms generating full SVG, and 47 ms splitting/packaging roughly 19 MB of SVG. Profiling is test-only source instrumentation; production has no timing hooks.

`measurements/latency-baseline/startup.json` records 3 fresh browser contexts with real CDN transfers. Median home FCP was 52 ms, editor model readiness 3.18 s, and first preview 6.67 s. CDN/OS cache state and network variation affect these results. The separate boot-plus-two-frame value can precede FCP and must not be described as observed paint.

## Reproduction

See [README.md](README.md) for browser dependency and environment setup. There is no application build step. Run correctness checks first:

```sh
node --test tests/*.test.cjs
node --check app.js
node --check typst-worker.js
```

Browser measurements:

```sh
node tests/browser-performance.cjs
node tests/browser-startup.cjs
node tests/browser-file-tree.cjs
node tests/browser-incremental-svg.cjs
```

Set `PERF_ARTIFACT_DIR` to save raw JSON. Set `PERF_PROFILE=1` for worker stage timings. For controlled repository opening set `STARTUP_WARM_RUNTIME=1`, `STARTUP_BRANCH=main`, and `STARTUP_API_DELAY_MS=100`. Set `FILE_TREE_BROAD=1` for paused broad-query and expanded-folder measurements. Set `BASELINE=1` when running the filter benchmark against the original source. `TYPST_APP_DIR` selects another checkout.

CPU microbenchmarks:

```sh
node tests/performance-source-index.cjs
node tests/performance-source-order.cjs
node tests/benchmark-svg-parts.cjs
```

Run timing programs sequentially with the host idle. Keep fixture, browser, source revision, and options identical across a comparison. Small sample counts, scheduler jitter, warmup, garbage collection, and Internet variation limit conclusions. Node microbenchmarks do not measure browser painting. No claim of absolute optimality follows from these fixtures.
