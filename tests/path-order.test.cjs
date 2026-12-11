'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('repository path sorting preserves locale order, stable case ties, deletion and cache invalidation', () => {
  let source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  source = source.replace(/  boot\(\)\.catch\(err => \{[\s\S]*?\n  \}\);\n\}\)\(\);\s*$/, `
    globalThis.appTest = { state, effectivePaths, invalidatePathCaches };
  })();`);
  const context = vm.createContext({ TextEncoder, TextDecoder, window: {}, document: {} });
  vm.runInContext(source, context);
  const { state, effectivePaths, invalidatePathCaches } = context.appTest;
  const names = ['z.typ', 'B.typ', 'b.typ', 'Ä.typ', 'a.typ', 'A.typ', 'dir/二.typ', 'dir/一.typ', 'a-2.typ', 'a-10.typ'];
  names.forEach(name => state.fileIndex.set(name, {}));
  state.deletedPaths.add('z.typ');
  const expected = names.filter(name => name !== 'z.typ').sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));
  const result = effectivePaths();
  assert.deepEqual(Array.from(result), expected);
  assert(result.indexOf('B.typ') < result.indexOf('b.typ'));
  assert(result.indexOf('a.typ') < result.indexOf('A.typ'));
  assert.equal(effectivePaths(), result, 'Unchanged path lists must reuse the cache.');
  state.fileIndex.set('0.typ', {});
  invalidatePathCaches();
  assert.deepEqual(Array.from(effectivePaths()), ['0.typ', ...expected]);
});
