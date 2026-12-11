'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = vm.createContext({ self: {} });
vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../typst-worker.js'), 'utf8') + '\nglobalThis.split = splitSvgPages; globalThis.createCache = createNativeSvgCache;', context);
const split = context.split;
const createNativeSvgCache = context.createCache;
const builtins = '<style type="text/css">.tsel { color: transparent; }</style>';
const definitions = '<defs class="glyph"><path id="glyph-a" d="M0 0"/></defs><defs class="clip-path"></defs><style type="text/css">.fill-a{fill:red}</style>';
const prefix = builtins + definitions;
const group = (tid, body = '', attrs = '') => `<g data-tid="${tid}"${attrs}>${body}</g>`;
const page = (tid, body = '', attrs = '') => `<g class="typst-page" data-tid="${tid}"${attrs}>${body}</g>`;
const svg = (pages, shared = definitions, opening = '<svg>') => opening + shared + pages.join('') + '</svg>';
const basePages = [page('p1', group('text', '<use href="#glyph-a"/><foreignObject><h5:div>old &lt; text</h5:div></foreignObject>')), page('p2', group('stable', '<path d="M0 0"/>'))];
const cacheFor = pages => createNativeSvgCache(split(svg(pages, prefix)), split);

test('shared-resource limits reject oversized bootstrap and patches without committing them', () => {
  const initial = split(svg(basePages, prefix));
  assert.throws(() => createNativeSvgCache(initial, split, 8), /cache limit/);
  const cache = createNativeSvgCache(initial, split, initial.prefix.length * 2 + 20);
  const extra = '<defs class="glyph"><path id="large" d="' + 'M0 0 '.repeat(100) + '"/></defs>';
  const stablePages = basePages.map((_, index) => page('p' + (index + 1), '', ' data-reuse-from="p' + (index + 1) + '"'));
  assert.throws(() => cache.apply(svg(stablePages, extra)), /cache limit/);
  assert.equal(cache.apply(svg(stablePages)).pages[0], basePages[0]);
});

test('nested patches preserve opaque elements and reuse unchanged pages', () => {
  const cache = cacheFor(basePages);
  const changed = page('p1next', group('text-next', '<use href="#glyph-b"/><foreignObject><h5:div>new &lt; text</h5:div></foreignObject>', ' data-reuse-from="text"'), ' data-reuse-from="p1"');
  const patch = svg([changed, page('p2', '', ' data-reuse-from="p2"')], '<defs class="glyph"><path id="glyph-b" d="M1 1"/></defs><defs class="clip-path"></defs><style type="text/css">.fill-b{fill:blue}</style>');
  const next = cache.apply(patch);
  assert.equal(next.pages[0], changed.replace(/ data-reuse-from="[^"]*"/g, ''));
  assert.equal(next.pages[1], basePages[1]);
  assert(next.prefix.includes('glyph-a') && next.prefix.includes('glyph-b'));
  assert.equal(next.prefix.match(/\.tsel/g).length, 1);
  assert.equal(next.prefix.match(/\.fill-a/g).length, 1);
  assert.equal(next.prefix.match(/\.fill-b/g).length, 1);
});

test('duplicate unchanged reuse is copied while missing or exhausted dirty resources fail', () => {
  const cache = cacheFor([page('p1', group('a', '<path/>'))]);
  const next = cache.apply(svg([page('p1next', group('a', '', ' data-reuse-from="a"') + group('a', '', ' data-reuse-from="a"'), ' data-reuse-from="p1"')]));
  assert.equal(next.pages[0], page('p1next', group('a', '<path/>') + group('a', '<path/>')));
  assert.throws(() => cache.apply(svg([page('wrong', '', ' data-reuse-from="missing"')])), /missing reusable/);
});

test('page insertion, deletion, new geometry and same-identity repositioning survive', () => {
  const cache = cacheFor(basePages);
  const inserted = page('p3', group('new', '<path d="M3 3"/>'));
  const next = cache.apply(svg([inserted, page('p2', '', ' transform="translate(0, 200)" data-reuse-from="p2"')], definitions, '<svg width="900">'));
  assert.equal(next.opening, '<svg width="900">');
  assert.equal(next.pages.length, 2);
  assert.equal(next.pages[0], inserted);
  assert.equal(next.pages[1], basePages[1].replace('data-tid="p2"', 'data-tid="p2" transform="translate(0, 200)"'));
  const removed = cache.apply(svg([page('p3', '', ' data-reuse-from="p3"')]));
  assert.deepEqual(Array.from(removed.pages), [inserted]);
});

test('resource/style accumulation deduplicates identities and rejects divergent bases', () => {
  const cache = cacheFor(basePages);
  const unchanged = basePages.map((_, index) => page('p' + (index + 1), '', ` data-reuse-from="p${index + 1}"`));
  const first = cache.apply(svg(unchanged));
  const second = cache.apply(svg(unchanged));
  assert.equal(second.prefix, first.prefix);
  assert.throws(() => cache.apply(svg(unchanged, definitions.replace('d="M0 0"', 'd="M1 1"'))), /definition identity changed/);
  assert.throws(() => cache.apply('<svg><g class="typst-page"></svg>'), /malformed SVG/);
  assert.throws(() => cache.apply(svg([page('p1', '<path/>', ' data-reuse-from="p1"')])), /unchanged group contains/);
});
