'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const workerPath = path.resolve(__dirname, '../typst-worker.js');
const source = fs.readFileSync(workerPath, 'utf8');
const options = { mainFilePath: '/repo/main.typ', root: '/repo', diagnostics: 'full' };
const svg = '<svg><g class="typst-page"><path /></g></svg>';
const vector = new Uint8Array([1]);
const pdf = new Uint8Array([37, 80, 68, 70]);

function harness({ native = false } = {}) {
  const calls = [];
  const control = { invalid: false, renderFails: false, badPatch: false };
  const nativeResources = '<defs class="glyph"><path id="glyph-a" d="M0 0"/></defs><defs class="clip-path"></defs><style type="text/css"></style>';
  const nativePage = '<g class="typst-page" data-tid="p1"><path/></g>';
  const wrapper = '<svg><style type="text/css">.typst-page{fill:white}</style><script type="text/javascript">/* static */</script></svg>';
  const compiler = {
    compiler: {
      create_incr_server() {
        calls.push('server opened');
        return { free() { calls.push('server freed'); } };
      },
      snapshot(root, mainPath) {
        calls.push(['snapshot', root, mainPath]);
        return {
          incr_compile(server, diagnostics) {
            assert(server);
            assert.equal(diagnostics, 3);
            return control.invalid ? { diagnostics: [{ message: 'Expected expression' }] } : { result: vector };
          },
          free() { calls.push('world freed'); },
        };
      },
    },
    async runWithWorld(_options, run) {
      return run({
        vector() { calls.push('full vector'); return { result: vector }; },
        pdf() { calls.push('pdf'); return { result: pdf }; },
      });
    },
    async reset() { calls.push('compiler reset'); },
    resetShadow() { calls.push('shadow reset'); },
    mapShadow() {},
    unmapShadow() {},
    setFonts(resolver) { calls.push(['font set', ...resolver.fonts]); },
    compilerJs: { TypstFontResolverBuilder: class {
      constructor() { this.fonts = []; }
      get_font_info(bytes) { return { info: bytes[0] ? [bytes[0]] : [] }; }
      add_lazy_font(info, load) { assert.equal(load()[0], info.info[0]); this.fonts.push(info.info[0]); }
      async build() { return { fonts: this.fonts, free() {} }; }
      free() {}
    } },
  };
  const renderer = {
    async runWithSession(run) {
      calls.push('session opened');
      try {
        let fresh = true;
        const session = {
          manipulateData({ action, data }) { assert.equal(data, vector); calls.push(action); },
          async renderSvg(options = {}) {
            if (control.renderFails) throw new Error('Renderer failed');
            if (options.data_selection) {
              assert.deepEqual(JSON.parse(JSON.stringify(options.data_selection)), { css: true, js: true });
              calls.push('static wrapper');
              return wrapper;
            }
            if (native) { calls.push('full snapshot'); return '<svg>' + nativeResources + nativePage + '</svg>'; }
            return svg;
          },
        };
        if (native) session.renderSvgDiff = () => {
          calls.push('native svg');
          if (fresh) { fresh = false; return '<svg>' + nativeResources + nativePage + '</svg>'; }
          const page = control.badPatch
            ? '<g class="typst-page" data-tid="bad" data-reuse-from="missing"></g>'
            : '<g class="typst-page" data-tid="p1" data-reuse-from="p1"></g>';
          return '<svg>' + nativeResources + page + '</svg>';
        };
        return await run(session);
      } finally {
        calls.push('session freed');
      }
    },
  };
  const runtime = { async svg() { calls.push('full svg'); return svg; } };
  const context = vm.createContext({ self: {}, engine: { compiler, renderer, runtime, defaultFontUrls: [] }, Uint8Array });
  vm.runInContext(source + '\ngetEngine = async () => engine; globalThis.workerMethods = methods; globalThis.expireNative = () => { incrementalPreview.svgDeltaBytes = MAX_NATIVE_SVG_DELTA_BYTES; };', context, { filename: workerPath });
  return { methods: context.workerMethods, calls, control, compiler, expireNative: context.expireNative };
}

test('incremental preview keeps its base across invalid source and PDF export', async () => {
  const { methods, calls, control } = harness();
  const first = await methods.compilePreview({ options, partsOnly: true });
  assert(first.svgParts);
  control.invalid = true;
  const invalid = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert.equal(invalid.svgParts, null);
  assert.equal(invalid.diagnostics[0].message, 'Expected expression');
  assert.equal(await methods.pdf({ options }), pdf);
  control.invalid = false;
  const recovered = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert.equal(recovered.svgDelta.patches.length, 0);
  assert.deepEqual(calls.filter(call => typeof call === 'string'), [
    'server opened', 'session opened', 'world freed', 'reset', 'world freed', 'pdf', 'world freed', 'merge',
  ]);
  await methods.reset();
  assert.deepEqual(calls.slice(-3), ['session freed', 'server freed', 'compiler reset']);
});

test('a different main or shadow reset frees the matching server and renderer', async () => {
  const { methods, calls } = harness();
  const first = await methods.compilePreview({ options, partsOnly: true });
  const newOptions = { ...options, mainFilePath: '/repo/chapter.typ' };
  const next = await methods.compilePreview({ options: newOptions, partsOnly: true, baseRevision: first.svgParts.revision });
  assert(next.svgDelta);
  assert.deepEqual(calls.slice(5, 9), ['session freed', 'server freed', 'server opened', 'session opened']);
  await methods.resetShadow();
  assert.deepEqual(calls.slice(-3), ['session freed', 'server freed', 'shadow reset']);
  const fresh = await methods.compilePreview({ options: newOptions, partsOnly: true, baseRevision: next.svgDelta.revision });
  assert(fresh.svgParts);
  await methods.reset();
});

test('a renderer failure releases incremental state and retries through the full preview path', async () => {
  const { methods, calls, control } = harness();
  const first = await methods.compilePreview({ options, partsOnly: true });
  control.renderFails = true;
  const retried = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert(retried.svgDelta);
  assert.deepEqual(calls.slice(-6), ['world freed', 'merge', 'session freed', 'server freed', 'full vector', 'full svg']);
  control.renderFails = false;
  await methods.resetShadow();
  await methods.compilePreview({ options });
  assert.equal(calls.filter(call => call === 'server opened').length, 1);
  assert.deepEqual(calls.slice(-3), ['shadow reset', 'full vector', 'full svg']);
});

test('the full worker preview remains usable without native incremental bindings', async () => {
  const { methods, calls, compiler } = harness();
  delete compiler.compiler;
  const result = await methods.compilePreview({ options });
  assert.equal(result.svg, svg);
  assert.deepEqual(calls, ['full vector', 'full svg']);
});

test('native SVG retains its transport base across syntax errors and PDF without extra worlds', async () => {
  const { methods, calls, control } = harness({ native: true });
  const first = await methods.compilePreview({ options, partsOnly: true });
  assert(first.svgParts.prefix.includes('.typst-page'));
  control.invalid = true;
  const invalid = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert.equal(invalid.svgParts, null);
  assert.equal(await methods.pdf({ options }), pdf);
  control.invalid = false;
  const next = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert.equal(next.svgDelta.patches.length, 0);
  assert.equal(calls.filter(call => call === 'static wrapper').length, 1);
  assert.equal(calls.filter(call => call === 'native svg').length, 2);
  assert(!calls.includes('full snapshot') && !calls.includes('full vector'));
  await methods.reset();
});

test('an invalid native patch falls back once while retaining the incremental compiler and retries after reset', async () => {
  const { methods, calls, control } = harness({ native: true });
  await methods.compilePreview({ options, partsOnly: true });
  control.badPatch = true;
  const fallback = await methods.compilePreview({ options, partsOnly: true });
  assert(fallback.svgParts);
  await methods.compilePreview({ options, partsOnly: true });
  assert.equal(calls.filter(call => call === 'native svg').length, 2);
  assert.equal(calls.filter(call => call === 'full snapshot').length, 2);
  assert.equal(calls.filter(call => call === 'server opened').length, 1);
  assert(!calls.includes('full vector'));
  await methods.resetShadow();
  control.badPatch = false;
  await methods.compilePreview({ options, partsOnly: true });
  assert.equal(calls.filter(call => call === 'native svg').length, 3);
  assert.equal(calls.filter(call => call === 'server opened').length, 2);
  await methods.reset();
});

test('native retained-data limit rebases the paired renderer and compiler before the next snapshot', async () => {
  const { methods, calls, expireNative } = harness({ native: true });
  const first = await methods.compilePreview({ options, partsOnly: true });
  expireNative();
  const rebased = await methods.compilePreview({ options, partsOnly: true, baseRevision: first.svgParts.revision });
  assert(rebased.svgDelta);
  assert.equal(rebased.svgDelta.patches.length, 0);
  assert.equal(calls.filter(call => call === 'server opened').length, 2);
  assert.equal(calls.filter(call => call === 'server freed').length, 1);
  assert.equal(calls.filter(call => call === 'native svg').length, 2);
  assert.equal(calls.filter(call => call === 'static wrapper').length, 1);
  await methods.reset();
});

test('repository fonts update once per changed set and are shared by preview and PDF', async () => {
  const { methods, calls } = harness();
  const font = '/repo/custom.ttf';
  const fontUpdates = () => calls.filter(call => Array.isArray(call) && call[0] === 'font set');
  await methods.compilePreview({ options });
  assert.deepEqual(fontUpdates(), []);

  await methods.mapShadow({ path: font, bytes: new Uint8Array([42]) });
  await methods.pdf({ options });
  assert.deepEqual(fontUpdates(), [['font set', 42]]);
  await methods.mapShadow({ path: '/repo/main.typ', bytes: new Uint8Array([123]) });
  await methods.compilePreview({ options });
  await methods.resetShadow();
  await methods.mapShadow({ path: font, bytes: new Uint8Array([42]) });
  await methods.compilePreview({ options });
  assert.deepEqual(fontUpdates(), [['font set', 42]], 'Typing and rehydration of unchanged assets must reuse the resolver');

  await methods.mapShadow({ path: font, bytes: new Uint8Array([0]) });
  const damaged = await methods.compilePreview({ options });
  assert.equal(damaged.diagnostics[0].path, font);
  assert.match(damaged.diagnostics[0].message, /valid TrueType or OpenType/);
  assert.deepEqual(fontUpdates(), [['font set', 42], ['font set']]);

  await methods.unmapShadow({ path: font });
  const cleaned = await methods.compilePreview({ options });
  assert.equal(cleaned.diagnostics.length, 0);
  assert.deepEqual(fontUpdates(), [['font set', 42], ['font set']]);
});
