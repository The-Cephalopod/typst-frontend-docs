# Regression checks

## Local folders and export

- From the home page, choose **Open local folder** and select a project, for example a subfolder of Downloads. Verify the main file opens, #include paths resolve and nested images appear in the preview. No GitHub or Codeberg connection is required.
- In browsers with directory write support, use **Save folder** or Ctrl/⌘+S and grant write access. Only changed files are written. Confirm any deletions. Edit a file externally and verify saving a conflicting edit stops and offers a separate export. Local sessions live in memory, so save before leaving.
- In **Files**, choose **Export folder** and select a parent directory. Check the new subfolder includes unsaved edits, renames, unopened files and binary assets, with deleted files omitted. Repeat and check the first export remains unchanged. This exports the working files of the open branch without Git history or credentials.
- **ZIP** downloads the same project as an archive. Browsers without directory access import a copy with the folder input and use ZIP downloads to preserve edits. They cannot save directly into the original folder.

The 25 MB file and 80 MB project limits apply to opening and exporting folders. Truncated trees and Git submodules prevent a complete export.

## Offline editing

Open a GitHub branch over HTTPS or localhost and choose **Edit document offline** in Files. Wait for **Ready offline** before disconnecting. Reopen from **Offline documents** in the same browser profile. Keep the browser session open if your GitHub token is session-only. Clearing site data removes unsynced edits.

Reconnect and choose **Sync documents** to publish all pending changes to the current branch. Resolve conflicting edits, then sync again. A successful sync removes the branch snapshot and draft. The shared editor, compiler and fonts remain cached. Uncached external packages require a connection. Preparation needs a complete tree and uses the 80 MB project and 25 MB file limits.

The working-state browser check reloads the editor and home page with networking disabled and verifies manual sync, recovery from a rejected push and cleanup using native IndexedDB.

## Automated checks

Run from the repository root with Node.js 18 or later. No dependencies or build step are required:

```sh
node --test tests/*.test.cjs
node --check app.js
node --check typst-worker.js
node --check grammar-worker.js
node --check codeberg.js
node --check working-state.js
node --check offline-worker.js
node --check project-tools.js
node --check project-folders.js
```

The tests evaluate the actual `app.js` in a Node VM with startup disabled, minimal DOM doubles and controlled GitHub, Monaco and Typst responses. They cover shared dependency startup, retries, bounded import discovery, cache isolation, overlapping editor/data loading and cancellation when routes change.

The behavior checks cover data loading, startup, editor synchronization, SVG transport, input scheduling, worker failures, local grammar checks, GitHub commits and the Codeberg API contract. They verify that keystrokes never read the entire editor or synchronously call the compiler, continuous input cannot postpone the 16 ms preview deadline, and a worker failure cannot enable compilation on the input thread.

The VM checks do not execute CDN libraries, WebAssembly or browser rendering. The separate browser check does:

```sh
npm install --no-save playwright pngjs
npx playwright install chromium
node tests/browser-performance.cjs
node tests/browser-interactions.cjs
node tests/browser-fonts.cjs
node tests/browser-branch-workflow.cjs
node tests/browser-project-tools.cjs
node tests/browser-working-state.cjs
node tests/browser-file-tree.cjs
node tests/browser-startup.cjs
node tests/browser-incremental-svg.cjs
node tests/performance-source-index.cjs
node tests/performance-source-order.cjs
```

Alternatively set `BROWSER_CHANNEL=msedge` to use an installed Microsoft Edge. The app itself remains dependency-free and needs no build step. Playwright and the differential check's PNG decoder are only test dependencies. The test serves the source on a temporary localhost port and uses a fresh headless browser with the real pinned Monaco/Typst CDN modules and fonts. It does not connect to a GitHub account or modify any repository.

The fixture is approximately 413 KB of Typst source producing 90 pages. The test records 40 typing samples and eight isolated-edit preview samples, then checks viewport mounting, unchanged-page reuse, scrolling, zoom, navigation in both directions, PDF export, syntax recovery, changing page counts and project reset.

`browser-interactions.cjs` binds the application's real event handlers and clicks rendered text in a project with an included file. It checks that line 183 remains visible after deferred layout, repeated preview clicks preserve undo history, a real mouse click closes Find while its Escape tooltip is present, keyboard Escape still closes Find, and tooltips containing documentation links remain interactive. This catches viewport and hit-testing bugs that checking the selected text alone cannot detect.

The interaction check also uses the keyboard to switch themes, verifies that both theme buttons reflect the same preference after reload, and checks that switching themes preserves the Monaco model, selection and undo history without scheduling a compile.

`browser-fonts.cjs` uses mocked GitHub branches and blobs with the real Typst worker. It verifies that a repository font changes preview glyph metrics, appears in the exported PDF, can be replaced after a damaged upload, and is isolated by branch. Set `TYPST_REPO_FONT` to a local copy of the Roboto fixture to skip its CDN download.

`browser-branch-workflow.cjs` uses a mocked GitHub API to verify branch creation at the loaded revision, selective commits, draft migration, retry after a failed push or pull request, and the final pull request link. It reloads the browser between retries to exercise stored progress.

`browser-project-tools.cjs` uses mocked GitHub reads to check search across pending and unopened files, selective replacements with stale-match detection, undo in Monaco, and the outline of the preview document and its included sources.

`browser-working-state.cjs` uses mocked GitHub responses and real browser IndexedDB to check autosave recovery, account isolation, stale drafts, partial commits, edits during a push, conflict resolution, and persistent discard.

Optional environment variables:

- `PERF_ARTIFACT_DIR`: save `measurements.json` and `preview.png` in this directory.
- `TYPST_APP_DIR`: test another extracted source directory.
- `BASELINE=1`: measure an older version without asserting the new virtualization behavior.
- `QUICK=1`: skip timing loops while running browser correctness checks.
- `ENABLE_TEST_DRAFTS=1`: include real IndexedDB autosave in the performance run.
- `BROWSER_EXECUTABLE`: use a specific installed Chromium executable.
- `TYPST_CDN_HELPER`: serve a local mirror of the pinned CDN assets through a CommonJS module exposing `staticAssets(req, res)` and `rewrite(body)`.

The typing metric runs from the page's keydown handler to the second animation frame. It is a conservative browser paint proxy, not an operating-system input-to-photon measurement. Preview timing includes Playwright dispatch, the compile deadline, real WASM compilation/SVG rendering, DOM mounting, readiness polling and two animation frames. The browser suite asserts correctness and bounded mounted content, not machine-specific millisecond limits.

`browser-file-tree.cjs` measures a burst of real input events against 20,000 repository paths, including render CPU time, final-input-to-two-frame paint time, and final filter correctness. `FILE_TREE_BROAD=1` measures a paused broad query and opening a folder containing all 20,000 files, with scrolling to the last result. `REQUIRE_VIRTUAL_TREE=1` additionally checks bounded mounted rows, selection and dirty state after scrolling away and back, file clicks, viewport resizing, folder collapse, narrow filters and observer cleanup on project reset. Set `BASELINE=1` when measuring the original filter listener. Cold path-sort samples are recorded separately from filter response time.

`performance-source-index.cjs` and `performance-source-order.cjs` require only Node. They execute the application's real functions in a VM using 427 KB, 6.1 MB and 24.4 MB source fixtures. Source indexing records total CPU time and the longest callback; controlled timers exclude deliberate quiet periods and idle scheduling. Source-order measurements call the scanner without its result cache. These are CPU measurements, without browser DOM layout or painting. Both save their JSON evidence when `PERF_ARTIFACT_DIR` is set.

`browser-startup.cjs` measures home, styled editor, compiler/runtime and first-preview readiness, records browser/worker request waterfalls, and checks that all 17 default fonts remain intact. [Controlled startup instructions](helpers/README.md) include exact source-snapshot, cache warm-up and frozen baseline/current commands using the portable `helpers/cdn-mirror.cjs`. The helper caches real pinned dependencies outside the repository and supports a fixed per-response delay; downloaded assets are never included in Git.

`browser-incremental-svg.cjs` runs the production native SVG path with a test-only full-render oracle. It compares every page's selectable text and dimensions and decodes visible PNG screenshots across 13 edit/font/image/reset scenarios. At most four pixels may differ by one channel value for Chromium card-corner rounding; larger differences fail. The oracle must never fall back silently. Its extra full renders are excluded from performance measurements. `benchmark-svg-parts.cjs` separately measures the actual splitter against its original string comparison; `BENCH_CHANGED_PAGES=90` checks a complete-document change. See [PERFORMANCE.md](PERFORMANCE.md) for the measured rounds, final results, and limitations.
