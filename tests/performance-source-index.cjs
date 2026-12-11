'use strict';

// CPU-only benchmark of the application's real idle source-link indexer.
// Controlled timers exclude its deliberate 250 ms quiet period and 30 ms yields.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const root = path.resolve(process.env.TYPST_APP_DIR || path.join(__dirname, '..'));
const output = process.env.PERF_ARTIFACT_DIR;
const queue = new Map();
let timer = 0;
let source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
source = source.replace(/  boot\(\)\.catch\(err => \{[\s\S]*?\n  \}\);\n\}\)\(\);\s*$/, `
  globalThis.appTest = { state, els, schedulePreviewSourceAnchorIndexing };
})();`);
assert(source.includes('globalThis.appTest'));
const context = vm.createContext({
  TextEncoder, TextDecoder, Uint8Array, Map, Set, WeakMap,
  window: {}, document: {}, performance,
  setTimeout: callback => (queue.set(++timer, callback), timer),
  clearTimeout: id => queue.delete(id),
});
vm.runInContext(source, context);
const { state, els, schedulePreviewSourceAnchorIndexing } = context.appTest;
state.mainPath = 'main.typ';
state.fileIndex.set('main.typ', { path: 'main.typ', type: 'blob' });
const sentence = 'A sentence for a realistic long document with repeated text. ';
const visibleAnchors = Array.from({ length: 8 }, () => ({ tagName: 'g', textContent: sentence.trim(), querySelector: () => null }));
els['preview-output'] = { querySelectorAll: () => visibleAnchors };
const fixtures = [];
for (const repeats of [7000, 100000, 400000]) {
  const text = sentence.repeat(repeats);
  state.sourceTextCache.set('main.typ', text);
  state.sourceSearchOrder = null;
  const samples = [];
  for (let i = 0; i < 8; i++) {
    schedulePreviewSourceAnchorIndexing();
    let callbacks = 0;
    let maxCallbackMs = 0;
    let cpuMs = 0;
    while (queue.size) {
      const [id, callback] = queue.entries().next().value;
      queue.delete(id);
      const started = performance.now();
      callback();
      const elapsed = performance.now() - started;
      cpuMs += elapsed;
      maxCallbackMs = Math.max(maxCallbackMs, elapsed);
      callbacks++;
    }
    assert.equal(state.previewSourceAnchors.length, 8);
    for (let j = 0; j < 8; j++) assert.equal(state.previewSourceAnchors[j].offset, j * sentence.length);
    samples.push({ cpuMs, maxCallbackMs, callbacks });
  }
  fixtures.push({ sourceBytes: Buffer.byteLength(text), repeats, visibleAnchors: visibleAnchors.length, samples });
}
const result = { scope: 'Node VM CPU time; actual application indexer, controlled idle scheduling, no browser rendering', node: process.version, fixtures };
console.log(JSON.stringify(result, null, 2));
if (output) {
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'source-index.json'), JSON.stringify(result, null, 2));
}
