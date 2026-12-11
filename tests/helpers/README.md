# Controlled startup measurements

`cdn-mirror.cjs` mirrors the exact pinned Monaco, Typst and font dependencies used by the browser checks. It stores downloaded assets outside the repository, in `TYPST_CDN_CACHE_DIR` or the operating system's temporary directory under `typst-frontend-cdn`. A frozen run rejects missing assets instead of using the internet. Only the pinned jsDelivr package/font paths in the helper's allowlist can be downloaded; redirects are rejected.

The following PowerShell commands run from the repository root. Install Playwright and Chromium as described in the main tests README, or use the installed Edge with `BROWSER_CHANNEL=msedge` below.

Create two source snapshots outside the repository. Both contain the current application; the baseline uses the original `getEngine` initialization from commit `a02dd642ad7273e28494fcb2b73873d0038ed23c`. This isolates asset initialization from other application changes. The benchmark runner itself always comes from the current checkout.

```powershell
$env:TYPST_BENCH_DIR = Join-Path ([System.IO.Path]::GetTempPath()) 'typst-frontend-bench'
@'
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const root = process.env.TYPST_BENCH_DIR;
const files = ['index.html', 'app.js', 'styles.css', 'working-state.js',
  'project-tools.js', 'typst-worker.js', 'grammar-worker.js', 'codeberg.js'];
for (const variant of ['baseline', 'current']) {
  const directory = path.join(root, variant);
  fs.mkdirSync(directory, { recursive: true });
  for (const file of files) fs.copyFileSync(file, path.join(directory, file));
}
const old = cp.execFileSync('git', ['show',
  'a02dd642ad7273e28494fcb2b73873d0038ed23c:typst-worker.js'], { encoding: 'utf8' });
const current = fs.readFileSync('typst-worker.js', 'utf8');
const start = 'function getEngine() {';
const end = '// Keep source writes';
assert(old.includes(start) && old.includes(end) && current.includes(start) && current.includes(end));
const originalInitialization = old.slice(old.indexOf(start), old.indexOf(end));
fs.writeFileSync(path.join(root, 'baseline', 'typst-worker.js'),
  current.slice(0, current.indexOf(start)) + originalInitialization + current.slice(current.indexOf(end)));
'@ | node
```

Warm the mirror once using the current snapshot. This downloads real dependencies and is not a performance result. Set `TYPST_CDN_CACHE_DIR` to reuse another cache location if desired.

```powershell
$env:BROWSER_CHANNEL = 'msedge'
$env:TYPST_CDN_HELPER = (Resolve-Path 'tests/helpers/cdn-mirror.cjs').Path
$env:TYPST_MIRROR_FROZEN = '0'
$env:TYPST_MIRROR_DELAY_MS = '0'
$env:STARTUP_TRIALS = '1'
$env:STARTUP_WARM_RUNTIME = '0'
$env:STARTUP_BRANCH = ''
$env:STARTUP_API_DELAY_MS = '0'
$env:TYPST_APP_DIR = Join-Path $env:TYPST_BENCH_DIR 'current'
$env:PERF_ARTIFACT_DIR = Join-Path $env:TYPST_BENCH_DIR 'warmup'
node tests/browser-startup.cjs
```

Then run both snapshots with three fresh browser contexts and a fixed 100 ms delay for every mirrored asset response. Run them sequentially without other performance tests competing for the machine.

```powershell
$env:TYPST_MIRROR_FROZEN = '1'
$env:TYPST_MIRROR_DELAY_MS = '100'
$env:STARTUP_TRIALS = '3'
$env:TYPST_APP_DIR = Join-Path $env:TYPST_BENCH_DIR 'baseline'
$env:PERF_ARTIFACT_DIR = Join-Path $env:TYPST_BENCH_DIR 'results-baseline'
node tests/browser-startup.cjs
$env:TYPST_APP_DIR = Join-Path $env:TYPST_BENCH_DIR 'current'
$env:PERF_ARTIFACT_DIR = Join-Path $env:TYPST_BENCH_DIR 'results-current'
node tests/browser-startup.cjs
```

Each result directory contains `startup.json` with raw samples, request timing/size data, worker resource timing, mirror configuration and default-font parity checks. `runtimeReady` measures worker initialization. `editorReady` waits for the model, interactive workspace and Monaco stylesheet, then two animation frames. `firstPreview` independently measures the first mounted preview plus two frames. All three start at repository opening. Home FCP and the boot/frame proxy are recorded separately.

This controlled test isolates request ordering and initialization work. It serves uncompressed cached assets over local HTTP with an artificial response delay; it does not simulate CDN throughput, HTTP/2 prioritization or a particular internet connection. Compare real-CDN runs separately, and report their variability. To return to real CDN measurement, clear `TYPST_CDN_HELPER` before running the browser benchmark.
