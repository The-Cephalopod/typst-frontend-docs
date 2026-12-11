'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function harness(files, rendered) {
  const timers = [];
  let source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  source = source.replace(/  boot\(\)\.catch\(err => \{[\s\S]*?\n  \}\);\n\}\)\(\);\s*$/, `
    globalThis.appTest = { state, els, schedulePreviewSourceAnchorIndexing };
  })();`);
  const context = vm.createContext({
    TextEncoder, TextDecoder, Uint8Array, Map, Set, WeakMap,
    window: {}, document: {}, performance: { now: () => 0 },
    setTimeout: callback => (timers.push(callback), timers.length), clearTimeout() {},
  });
  vm.runInContext(source, context);
  const { state, els, schedulePreviewSourceAnchorIndexing } = context.appTest;
  for (const [name, text] of Object.entries(files)) {
    state.fileIndex.set(name, { path: name, type: 'blob' });
    state.sourceTextCache.set(name, text);
  }
  state.mainPath = Object.keys(files)[0];
  const elements = rendered.map(text => ({ tagName: 'g', textContent: text, querySelector: () => null }));
  els['preview-output'] = { querySelectorAll: () => elements };
  schedulePreviewSourceAnchorIndexing();
  while (timers.length) timers.shift()();
  return Array.from(state.previewSourceAnchors, ({ path, offset, length, probeIndex }) => ({ path, offset, length, probeIndex }));
}

test('source index advances repeated text and wraps only after its final occurrence', () => {
  assert.deepEqual(harness({ 'main.typ': 'repeat repeat repeat' }, ['repeat', 'repeat', 'repeat', 'repeat']), [
    { path: 'main.typ', offset: 0, length: 6, probeIndex: 0 },
    { path: 'main.typ', offset: 7, length: 6, probeIndex: 0 },
    { path: 'main.typ', offset: 14, length: 6, probeIndex: 0 },
    { path: 'main.typ', offset: 0, length: 6, probeIndex: 0 },
  ]);
});

test('source index preserves non-overlapping repeated matches', () => {
  assert.deepEqual(harness({ 'main.typ': 'aaaaaa' }, ['aaa', 'aaa', 'aaa']), [
    { path: 'main.typ', offset: 0, length: 3, probeIndex: 0 },
    { path: 'main.typ', offset: 3, length: 3, probeIndex: 0 },
    { path: 'main.typ', offset: 0, length: 3, probeIndex: 0 },
  ]);
});

test('source index honors included-file order before falling back to an earlier occurrence', () => {
  const files = { 'main.typ': '#include "child.typ"\nrepeat', 'child.typ': 'repeat repeat' };
  const result = harness(files, ['repeat', 'repeat', 'repeat', 'repeat']);
  assert.deepEqual(result, [
    { path: 'main.typ', offset: files['main.typ'].indexOf('repeat'), length: 6, probeIndex: 0 },
    { path: 'child.typ', offset: 0, length: 6, probeIndex: 0 },
    { path: 'child.typ', offset: 7, length: 6, probeIndex: 0 },
    { path: 'main.typ', offset: files['main.typ'].indexOf('repeat'), length: 6, probeIndex: 0 },
  ]);
});

test('source index prefers exact spacing over whitespace fallback within each source', () => {
  const result = harness({ 'main.typ': 'alpha\n beta -- alpha beta' }, ['alpha beta', 'alpha beta']);
  assert.deepEqual(result, [
    { path: 'main.typ', offset: 15, length: 10, probeIndex: 0 },
    { path: 'main.typ', offset: 15, length: 10, probeIndex: 0 },
  ]);
});

test('source index retains actual whitespace match length and skips missing text', () => {
  assert.deepEqual(harness({ 'main.typ': 'alpha\n  beta' }, ['missing', 'alpha beta']), [
    { path: 'main.typ', offset: 0, length: 12, probeIndex: 0 },
  ]);
});

test('source index searches shorter probes only when its longer probe has no matches', () => {
  const text = 'one two three four five six seven eight nine ten';
  const result = harness({ 'main.typ': text }, [text + ' unknown']);
  assert.equal(result.length, 1);
  assert.equal(result[0].offset, 0);
  assert.equal(result[0].length, text.length);
  assert.equal(result[0].probeIndex, 1);
});

test('source index discovers text assets with optional hashes and whitespace in stable order', () => {
  const files = {
    'main.typ': '#  read("data/a.txt")\nplaincsv("data/b.csv")\nread("data/a.txt")\n#read ("/root.txt")',
    'data/a.txt': 'payload', 'data/b.csv': 'payload', 'root.txt': 'payload',
  };
  const result = harness(files, ['payload', 'payload', 'payload']);
  assert.deepEqual(result.map(({ path }) => path), ['data/a.txt', 'data/b.csv', 'root.txt']);
});
