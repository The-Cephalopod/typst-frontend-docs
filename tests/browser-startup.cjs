'use strict';

// Real application boot, Monaco, worker, WASM and fonts; deterministic GitHub reads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

const root = path.resolve(process.env.TYPST_APP_DIR || path.join(__dirname, '..'));
const mirror = process.env.TYPST_CDN_HELPER ? require(process.env.TYPST_CDN_HELPER) : null;
const output = process.env.PERF_ARTIFACT_DIR;
const trialCount = Number(process.env.STARTUP_TRIALS || 3);
const apiDelay = Number(process.env.STARTUP_API_DELAY_MS || 0);
const warmRuntime = process.env.STARTUP_WARM_RUNTIME === '1';
const requestedBranch = process.env.STARTUP_BRANCH || '';
assert(Number.isInteger(trialCount) && trialCount > 0, 'STARTUP_TRIALS must be a positive integer.');
assert(Number.isFinite(apiDelay) && apiDelay >= 0, 'STARTUP_API_DELAY_MS must be nonnegative.');

const source = Buffer.from('= Startup fixture\n\nA small real Typst document for measuring the time until the editor and preview are usable.\n');
const prefix = '/repos/fixture/startup';
const responses = new Map([
  [prefix, { owner: { login: 'fixture' }, name: 'startup', full_name: 'fixture/startup', default_branch: 'main' }],
  [prefix + '/branches', [{ name: 'main' }]],
  [prefix + '/git/ref/heads/main', { object: { sha: 'head' } }],
  [prefix + '/git/commits/head', { tree: { sha: 'tree' } }],
  [prefix + '/git/trees/tree', { tree: [{ path: 'main.typ', type: 'blob', mode: '100644', sha: 'source', size: source.length }] }],
  [prefix + '/git/blobs/source', { content: source.toString('base64') }],
]);
responses.set(prefix + '/git/trees/head', responses.get(prefix + '/git/trees/tree'));

const server = http.createServer((req, res) => {
  if (mirror?.staticAssets(req, res)) return;
  const name = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
  if (name === 'favicon.ico') { res.writeHead(204).end(); return; }
  const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(name)];
  if (!type || !/^[\w.-]+$/.test(name) || !fs.existsSync(path.join(root, name))) {
    res.writeHead(404).end(); return;
  }
  let body = fs.readFileSync(path.join(root, name), 'utf8');
  if (name === 'typst-worker.js') {
    const runtimeImport = 'const { $typst, loadFonts } = await import(RUNTIME_URL);';
    assert(body.includes(runtimeImport), 'Startup instrumentation must expose the real pinned font loader.');
    body = body.replace(runtimeImport, runtimeImport + '\n      globalThis.startupTestLoadFonts = loadFonts;');
    const engineReturn = '  return enginePromise;';
    assert(body.includes(engineReturn), 'Startup instrumentation must observe the shared runtime initialization.');
    body = body.replace(engineReturn, '  enginePromise.then(() => { globalThis.startupEngineReady ??= performance.now(); }, () => {});\n' + engineReturn);
    body += '\nglobalThis.startupTestGetEngine = getEngine;\n';
  }
  if (name === 'app.js') {
    const boot = '  boot().catch(err => {';
    assert(body.includes(boot), 'Startup instrumentation must preserve the real boot path.');
    body = body.replace(boot, `
  window.testApp = { state, ensureMonaco, ensureTypstRuntime };
  window.startupTiming = {};
  window.startStartupTiming = () => {
    const timing = window.startupTiming;
    timing.openStarted = performance.now();
    let editorPending = false;
    let previewPending = false;
    const frame = () => {
      const editorReady = state.openPath === 'main.typ' && state.editor?.getModel() &&
        !document.getElementById('editor-workspace').inert &&
        Boolean(document.querySelector('link[rel="stylesheet"][href*="editor.main.css"]')?.sheet);
      if (editorReady && !editorPending) {
        editorPending = true;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          timing.editorReady = performance.now() - timing.openStarted;
        }));
      }
      const cache = state.previewSvgCache;
      const previewReady = cache?.pages?.some(page => page.group && (!page.visible || page.raw === page.mountedRaw)) &&
        !state.compileTimer && !state.compileInFlight;
      if (previewReady && !previewPending) {
        previewPending = true;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          timing.firstPreview = performance.now() - timing.openStarted;
        }));
      }
      if (!editorPending || !previewPending) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  };
  document.getElementById('open-repo-form').addEventListener('submit', window.startStartupTiming, { capture: true, once: true });
  boot().then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    .then(() => { window.startupTiming.homeReady = performance.now(); }).catch(err => {`);
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(mirror ? mirror.rewrite(body) : body);
});

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], min: sorted[0], max: sorted.at(-1) };
}

function serializeMeasurement(value) {
  const records = [];
  return JSON.stringify(value, (key, item) => {
    if (['resources', 'apiRequests'].includes(key) && Array.isArray(item)) {
      return item.map(record => { const index = records.push(JSON.stringify(record)) - 1; return `__TYPST_RECORD_${index}__`; });
    }
    return item;
  }, 2).replace(/"__TYPST_RECORD_(\d+)__"/g, (_match, index) => records[Number(index)]) + '\n';
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({
    ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}),
    ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    headless: true,
  });
  const trials = [];
  try {
    for (let i = 0; i < trialCount; i++) {
      const context = await browser.newContext({ viewport: { width: 1500, height: 960 } });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(120000);
        const errors = [];
        const unexpectedRequests = [];
        const apiRequests = [];
        const resources = [];
        const resourceReads = [];
        let firstRequest;
        context.on('requestfinished', request => {
          if (new URL(request.url()).hostname === 'api.github.com') return;
          resourceReads.push((async () => {
            const timing = request.timing();
            const sizes = await request.sizes().catch(() => null);
            resources.push({ url: request.url(), type: request.resourceType(), ...timing, sizes });
          })());
        });
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', dialog => dialog.dismiss());
        await page.route('https://api.github.com/**', async route => {
          const name = new URL(route.request().url()).pathname;
          const start = performance.now();
          firstRequest ??= start;
          const request = { path: name, startMs: start - firstRequest };
          apiRequests.push(request);
          const json = responses.get(name);
          if (!json) unexpectedRequests.push(name);
          if (apiDelay) await new Promise(resolve => setTimeout(resolve, apiDelay));
          await route.fulfill({ status: json ? 200 : 404, json: json || { message: 'Unexpected fixture request' } });
          request.endMs = performance.now() - firstRequest;
          request.durationMs = request.endMs - request.startMs;
        });
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.waitForFunction(() => window.startupTiming?.homeReady > 0);
        assert(await page.locator('#home-view').isVisible(), 'Home must render before loading a repository.');
        assert.equal(await page.evaluate(() => Boolean(testApp.state.editor || testApp.state.compilerReady)), false,
          'Home must not eagerly initialize the editor or compiler.');
        const warmupMs = warmRuntime ? await page.evaluate(async () => {
          const start = performance.now();
          await Promise.all([testApp.ensureMonaco(), testApp.ensureTypstRuntime()]);
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return performance.now() - start;
        }) : null;
        if (requestedBranch) {
          await page.evaluate(branch => {
            window.startStartupTiming();
            location.hash = '#/repo/fixture/startup?branch=' + encodeURIComponent(branch);
          }, requestedBranch);
        } else {
          await page.locator('#repo-url-input').fill('https://github.com/fixture/startup');
          await page.locator('#open-repo-form button[type="submit"]').click();
        }
        await page.waitForFunction(() => startupTiming.editorReady > 0 && startupTiming.firstPreview > 0);
        const trial = await page.evaluate(() => {
          const navigation = performance.getEntriesByType('navigation')[0];
          return {
            timeOrigin: performance.timeOrigin,
            homeTtfb: navigation.responseStart - navigation.requestStart,
            homeFcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
            homeReady: startupTiming.homeReady,
            repositoryOpenStart: startupTiming.openStarted,
            editorReady: startupTiming.editorReady,
            firstPreview: startupTiming.firstPreview,
            pages: testApp.state.previewSvgCache.pages.length,
            compiledInWorker: typeof window.$typst.compilePreview === 'function',
          };
        });
        assert.equal(trial.pages, 1);
        assert.equal(trial.compiledInWorker, true);
        assert.match(await page.locator('#preview-output').textContent(), /Startup fixture/);
        assert.equal(await page.evaluate(() => testApp.state.editor.getValue()), source.toString());
        assert.deepEqual(errors, []);
        assert.deepEqual(unexpectedRequests, []);
        trial.warmupMs = warmupMs;
        trial.apiRequests = apiRequests;
        await Promise.all(resourceReads);
        trial.resources = resources.map(resource => ({
          ...resource,
          startMs: resource.startTime - trial.timeOrigin,
          endMs: resource.startTime - trial.timeOrigin + resource.responseEnd,
        })).sort((a, b) => a.startMs - b.startMs);
        trial.workerResources = [];
        for (const worker of page.workers()) {
          trial.workerResources.push({
            url: worker.url(),
            ...await worker.evaluate(() => ({ timeOrigin: performance.timeOrigin, engineReady: globalThis.startupEngineReady,
              resources: performance.getEntriesByType('resource').map(entry => entry.toJSON()) })).catch(() => ({ resources: [] })),
          });
          if (new URL(worker.url()).pathname.endsWith('/typst-worker.js')) {
            const workerTiming = trial.workerResources.at(-1);
            trial.runtimeReady = workerTiming.timeOrigin - trial.timeOrigin - trial.repositoryOpenStart + workerTiming.engineReady;
            trial.defaultFonts = await worker.evaluate(async () => {
              const engine = await globalThis.startupTestGetEngine();
              const loadFonts = globalThis.startupTestLoadFonts;
              let expected;
              // Ask the pinned runtime's normal font hook for its own defaults.
              // This probe never fetches/registers fonts or changes the compiler.
              await loadFonts([], { assets: ['text'] })(undefined, {
                builder: {}, ref: { async loadFonts(_builder, urls) { expected = urls; } },
              });
              return { expected, loaded: engine.defaultFontUrls };
            });
            assert.equal(trial.defaultFonts.expected.length, 17);
            assert.deepEqual(trial.defaultFonts.loaded, trial.defaultFonts.expected,
              'Startup must retain every default font in the same resolver order.');
          }
        }
        trial.navigationTimeOrigin = trial.timeOrigin;
        delete trial.timeOrigin;
        trials.push(trial);
        console.log('STARTUP', i + 1, JSON.stringify({ ...trial, resources: trial.resources.length,
          workerResources: trial.workerResources.map(worker => ({ url: worker.url, count: worker.resources.length })),
          defaultFonts: trial.defaultFonts?.loaded.length }));
      } finally { await context.close(); }
    }
    const summary = {
      environment: { browser: browser.version(), freshBrowserContexts: true, cdnMirror: Boolean(mirror), mirror: mirror?.measurementContext || null, apiDelayMs: apiDelay, sourceBytes: source.length, warmRuntime, requestedBranch: requestedBranch || null,
        sourceSha256: Object.fromEntries(['app.js', 'typst-worker.js', 'styles.css'].map(name =>
          [name, createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex')])) },
      methodology: 'Milliseconds. Home timings start at document navigation (TTFB is request-to-responseStart; homeReady is boot plus two animation frames and may precede FCP). Editor and first preview start at the real form submit, or immediately before hash navigation when STARTUP_BRANCH is provided, and finish after two animation frames. STARTUP_WARM_RUNTIME initializes real Monaco/Typst outside the timed repository opening; warmupMs reports this excluded work. GitHub reads use a deterministic fixture; apiRequests start/end are relative to the first API request. resources startMs/endMs are relative to document timeOrigin; workerResources retain worker PerformanceResourceTiming (cross-origin detail may be restricted by Timing-Allow-Origin). CDN transfers remain real unless TYPST_CDN_HELPER is set. Fresh contexts isolate browser HTTP cache and storage, but do not reset OS/CDN caches. This is a paint proxy, not input-to-photon latency.',
      measurementDefinitions: {
        editorReady: 'Model loaded, workspace interactive and Monaco stylesheet loaded, then two animation frames.',
        runtimeReady: 'Worker getEngine promise resolved with compiler, renderer and default fonts; measured from repository opening with worker and document time origins aligned.',
        firstPreview: 'A current visible preview page mounted and compile idle, then two animation frames; independent of editor stylesheet readiness.',
      },
      trials,
      summary: Object.fromEntries(['homeTtfb', 'homeFcp', 'homeReady', 'editorReady', 'runtimeReady', 'firstPreview'].map(name =>
        [name, distribution(trials.map(trial => trial[name]).filter(Number.isFinite))])),
    };
    console.log('SUMMARY', JSON.stringify({ environment: summary.environment, summary: summary.summary }));
    if (output) {
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'startup.json'), serializeMeasurement(summary));
    }
  } finally { await browser.close(); server.close(); }
}

main().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
