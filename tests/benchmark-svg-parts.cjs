'use strict';

// Direct CPU benchmark of the actual worker splitter and transport comparison.
// It excludes WASM compilation, browser painting, and network startup.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const source = fs.readFileSync(path.resolve(__dirname, '../typst-worker.js'), 'utf8');
const count = Number(process.env.BENCH_SAMPLES || 35);
const warmups = Number(process.env.BENCH_WARMUPS || 10);
const glyphs = Number(process.env.BENCH_GLYPHS || 1100);
const changedPages = Math.max(1, Math.min(90, Number(process.env.BENCH_CHANGED_PAGES || 1)));
const comparison = 'svg.slice(start, start + previous.length) === previous';
assert(source.includes(comparison), 'Benchmark must match the production comparison.');

function load(code) {
  const context = vm.createContext({ self: {} });
  vm.runInContext(code + '\nglobalThis.split = splitSvgPages;', context);
  return context.split;
}
const optimized = load(source);
// Restore precisely the previous comparison; all XML parsing stays identical.
const baseline = load(source.replace(comparison, 'svg.startsWith(previous, start)'));
const opening = '<svg style="overflow: visible;" class="typst-doc" viewBox="0 0 595.000 75780.000" width="595.000" height="75780.000" data-width="595.000" data-height="75780.000" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:h5="http://www.w3.org/1999/xhtml">';
const prefix = '<style type="text/css">.typst-page { fill: white; }</style><defs class="glyph"><path id="glyph-1" d="M0 0 L1 1"/></defs><defs class="clip-path"><clipPath id="clip"><path d="M0 0L5 5"/></clipPath></defs><style type="text/css"></style>';
const suffix = '<script type="text/javascript">const fake = \'<g class="typst-page"\'; const compare = (a, b) => a < b;</script>';
const glyph = '<g class="typst-text" transform="translate(12 34)"><use href="#glyph-1"/><foreignObject><h5:div data-note="quoted > text">sample &lt;g class=&quot;typst-page&quot;&gt;</h5:div></foreignObject></g>';
const pages = Array.from({ length: 90 }, (_, i) => '<g class="typst-page" transform="translate(0, ' + (i * 842) + ')" data-tid="page-' + i + '" data-page-width="595" data-page-height="842">' + glyph.repeat(glyphs) + '</g>\n');
const frame = pageList => opening + prefix + pageList.join('') + suffix + '</svg>';
const baseSvg = frame(pages);
const editedPages = pages.slice();
for (let index = 0; index < changedPages; index++) editedPages[index] = editedPages[index].replace('sample', 'edited');
const editedSvg = frame(editedPages);
// Four separately decoded snapshots emulate the WASM-to-JS string boundary
// without retaining one large decoded copy per sample.
const snapshots = Array.from({ length: 4 }, (_, i) => Buffer.from(i % 2 ? editedSvg : baseSvg).toString('utf8'));
const before = baseline(baseSvg);
assert.equal(before.pages.length, 90);
for (const input of [baseSvg, editedSvg, baseSvg.replace(/<\/g>\n/g, '</g>  \n')]) {
  assert.deepEqual(JSON.parse(JSON.stringify(optimized(input, before.pages))), JSON.parse(JSON.stringify(baseline(input, before.pages))));
}

function measure(split) {
  const times = [];
  let previous = split(snapshots[0]).pages;
  for (let i = 0; i < count + warmups; i++) {
    const started = performance.now();
    const next = split(snapshots[(i + 1) % snapshots.length], previous);
    let changed = 0;
    for (let index = 0; index < next.pages.length; index++) if (next.pages[index] !== previous[index]) changed++;
    const elapsed = performance.now() - started;
    assert.equal(changed, changedPages);
    previous = next.pages;
    if (i >= warmups) times.push(elapsed);
  }
  const sorted = times.slice().sort((a, b) => a - b);
  const percentile = q => +sorted[Math.ceil(sorted.length * q) - 1].toFixed(3);
  return { medianMs: percentile(0.5), p95Ms: percentile(0.95), samples: times.length };
}
// Reverse the pair order on the second pass to expose warmup/order effects.
const baselineFirst = measure(baseline);
const optimizedFirst = measure(optimized);
const optimizedSecond = measure(optimized);
const baselineSecond = measure(baseline);
const result = {
  fixture: { pages: pages.length, glyphsPerPage: glyphs, svgBytes: Buffer.byteLength(baseSvg), changedPagesPerEdit: changedPages },
  warmups,
  baseline: [baselineFirst, baselineSecond],
  optimized: [optimizedFirst, optimizedSecond],
  note: 'Synthetic SVG CPU benchmark of split plus delta comparison; excludes WASM, transport, DOM, and paint. Both versions run the same complete XML validation.',
};
console.log(JSON.stringify(result, null, 2));
if (process.env.PERF_ARTIFACT_DIR) {
  fs.mkdirSync(process.env.PERF_ARTIFACT_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.PERF_ARTIFACT_DIR, 'svg-parts.json'), JSON.stringify(result, null, 2) + '\n');
}
