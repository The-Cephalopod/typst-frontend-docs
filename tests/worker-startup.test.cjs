'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const workerPath = path.resolve(process.env.WORKER_SOURCE || path.join(__dirname, '../typst-worker.js'));
const source = fs.readFileSync(workerPath, 'utf8');
const compilerUrl = 'https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-web-compiler@0.8.0-rc3/pkg/typst_ts_web_compiler_bg.wasm';
const rendererUrl = 'https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-renderer@0.8.0-rc3/pkg/typst_ts_renderer_bg.wasm';
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

function harness({ pendingFonts = false } = {}) {
  const calls = [];
  const imports = deferred(), manifest = deferred();
  const fontUrls = Array.from({ length: 17 }, (_, i) => `https://font.fixture/default-${i}.otf`);
  const requests = new Map();
  const initialized = [];
  const compiler = {}, renderer = {};
  let compilerOptions, rendererOptions;
  const runtime = {
    setCompilerInitOptions(options) { compilerOptions = options; },
    setRendererInitOptions(options) { rendererOptions = options; },
    async getCompiler() {
      const response = await compilerOptions.getModule().module_or_path;
      for (const hook of compilerOptions.beforeBuild) await hook();
      initialized.push(['compiler', response]);
      return compiler;
    },
    async getRenderer() {
      initialized.push(['renderer', await rendererOptions.getModule().module_or_path]);
      return renderer;
    },
  };
  const context = vm.createContext({
    self: {},
    fetch(url) {
      calls.push(['fetch', url]);
      const request = deferred();
      if (!requests.has(url)) requests.set(url, []);
      requests.get(url).push(request);
      if (fontUrls.includes(url) && !pendingFonts) request.resolve({ ok: true, status: 200, url });
      return request.promise;
    },
    importModule(url) {
      calls.push(['import', url]);
      return url.endsWith('/options.init.mjs') ? manifest.promise : imports.promise;
    },
  });
  const instrumented = source.replace(/import\((RUNTIME_URL|FONT_OPTIONS_URL)\)/g, 'importModule($1)');
  assert.notEqual(instrumented, source, 'Intercept only the real pinned dynamic imports.');
  vm.runInContext(instrumented + '\nglobalThis.testGetEngine = getEngine;', context, { filename: workerPath });
  return {
    getEngine: context.testGetEngine, calls, imports, manifest, requests, initialized, compiler, renderer, fontUrls,
    resolveRuntime() {
      imports.resolve({ $typst: runtime, loadFonts(userFonts, options) {
        assert.equal(userFonts.length, 0);
        assert.deepEqual(Array.from(options.assets), ['text']);
        return async () => { await Promise.all(fontUrls.map(url => options.fetcher(url))); };
      } });
    },
    resolveManifest() {
      manifest.resolve({ _resolveAssets(options) {
        assert.deepEqual(Array.from(options.assets), ['text']);
        return fontUrls;
      } });
    },
    resolveModules() {
      for (const url of [compilerUrl, rendererUrl]) requests.get(url).at(-1).resolve({ ok: true, status: 200, url });
    },
  };
}

test('worker overlaps both WASM downloads with runtime import and shares initialization', async () => {
  const h = harness();
  const first = h.getEngine();
  assert.equal(h.getEngine(), first);
  assert.deepEqual(h.calls.slice(0, 2), [['fetch', compilerUrl], ['fetch', rendererUrl]]);
  assert.equal(h.calls.filter(([kind]) => kind === 'import').length, 2);
  assert.equal(h.initialized.length, 0);
  h.resolveManifest();
  await tick();
  assert.equal(h.calls.filter(([kind]) => kind === 'fetch').length, 19,
    'Every default font transfer must start while the runtime bundle is unresolved.');
  h.resolveRuntime();
  await tick();
  assert.equal(h.initialized.length, 0, 'The runtime must still wait for streaming WASM responses.');
  h.resolveModules();
  const engine = await first;
  assert.equal(engine.compiler, h.compiler);
  assert.equal(engine.renderer, h.renderer);
  assert.deepEqual(Array.from(engine.defaultFontUrls), h.fontUrls,
    'The normal font loader retains every default font in resolver order.');
  assert.equal(h.getEngine(), first);
  assert([...h.requests.values()].every(requests => requests.length === 1),
    'Prefetched response bodies must be consumed once without duplicate requests.');
});

test('font helper failure falls back to the runtime defaults without blocking startup', async () => {
  const h = harness();
  const first = h.getEngine();
  h.manifest.reject(new Error('Optional helper unavailable'));
  await tick();
  h.resolveRuntime(); h.resolveModules();
  const engine = await first;
  assert.deepEqual(Array.from(engine.defaultFontUrls), h.fontUrls);
  assert.equal(h.requests.size, 19);
});

test('a late optional font helper reuses transfers already requested by the normal loader', async () => {
  const h = harness();
  const first = h.getEngine();
  h.resolveRuntime(); h.resolveModules();
  const engine = await first;
  assert.deepEqual(Array.from(engine.defaultFontUrls), h.fontUrls);
  h.resolveManifest();
  await tick();
  assert.equal(h.requests.size, 19);
  assert([...h.requests.values()].every(requests => requests.length === 1));
  assert.equal(h.getEngine(), first);
});

test('failed early WASM prefetch retries when the runtime consumes it', async () => {
  const h = harness();
  const first = h.getEngine();
  h.requests.get(compilerUrl)[0].reject(new Error('Early compiler network failure'));
  await tick();
  h.resolveManifest(); h.resolveRuntime();
  await tick();
  assert.equal(h.requests.get(compilerUrl).length, 2);
  h.resolveModules();
  assert.equal((await first).compiler, h.compiler);
});

test('failed early font prefetch retries through the normal font fetcher', async () => {
  const h = harness({ pendingFonts: true });
  const first = h.getEngine();
  h.resolveManifest();
  await tick();
  const failedUrl = h.fontUrls[5];
  for (const url of h.fontUrls) {
    if (url === failedUrl) h.requests.get(url)[0].reject(new Error('Early font network failure'));
    else h.requests.get(url)[0].resolve({ ok: true, status: 200, url });
  }
  await tick();
  h.resolveRuntime(); h.resolveModules();
  await tick();
  assert.equal(h.requests.get(failedUrl).length, 2);
  h.requests.get(failedUrl)[1].resolve({ ok: true, status: 200, url: failedUrl });
  assert.deepEqual(Array.from((await first).defaultFontUrls), h.fontUrls);
});

test('runtime import failure handles all abandoned asset failures', async () => {
  const h = harness({ pendingFonts: true });
  const first = h.getEngine();
  const rejected = assert.rejects(first, /Controlled runtime import failure/);
  h.resolveManifest();
  await tick();
  h.imports.reject(new Error('Controlled runtime import failure'));
  await rejected;
  for (const requests of h.requests.values()) requests[0].reject(new Error('Abandoned asset download'));
  await tick();
  assert.equal(h.initialized.length, 0);
});

test('a consumed HTTP WASM error is surfaced and does not loop retries', async () => {
  const h = harness();
  const first = h.getEngine();
  const rejected = assert.rejects(first, /503/);
  h.resolveManifest(); h.resolveRuntime();
  await tick();
  h.requests.get(compilerUrl)[0].resolve({ ok: false, status: 503 });
  h.requests.get(rendererUrl)[0].resolve({ ok: true, status: 200 });
  await rejected;
  assert.equal(h.requests.get(compilerUrl).length, 1);
  assert(!h.initialized.some(([kind]) => kind === 'compiler'));
});
