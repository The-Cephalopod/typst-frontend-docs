'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const root = path.resolve(process.env.TYPST_APP_DIR || path.join(__dirname, '..'));
const output = process.env.PERF_ARTIFACT_DIR;
let source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
source = source.replace(/  boot\(\)\.catch\(err => \{[\s\S]*?\n  \}\);\n\}\)\(\);\s*$/, `
  globalThis.appTest = { state, buildSourceSearchOrder };
})();`);
assert(source.includes('globalThis.appTest'));
const context = vm.createContext({
  TextEncoder, TextDecoder, Uint8Array, Map, Set, WeakMap,
  window: {}, document: {}, performance,
});
vm.runInContext(source, context);
const { state, buildSourceSearchOrder } = context.appTest;
state.mainPath = 'main.typ';
for (const name of ['main.typ', 'child.typ', 'notes.txt']) state.fileIndex.set(name, { path: name, type: 'blob' });
state.sourceTextCache.set('child.typ', '#read("notes.txt")');
const fixtures = [];
for (const repeats of [7000, 100000, 400000]) {
  const text = '#include "child.typ"\n' + 'A sentence for a realistic long document with repeated text. '.repeat(repeats);
  state.sourceTextCache.set('main.typ', text);
  const samples = [];
  for (let i = 0; i < 8; i++) {
    const started = performance.now();
    const order = buildSourceSearchOrder();
    samples.push(performance.now() - started);
    assert.deepEqual(Array.from(order), ['main.typ', 'child.typ', 'notes.txt']);
  }
  fixtures.push({ sourceBytes: Buffer.byteLength(text), samples });
}
const result = { scope: 'Node VM CPU time; actual source-order scanner, uncached calls, no browser rendering', node: process.version, fixtures };
console.log(JSON.stringify(result, null, 2));
if (output) {
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'source-order.json'), JSON.stringify(result, null, 2));
}
