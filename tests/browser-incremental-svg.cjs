'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const { rewriteWorker } = require('./helpers/native-svg-worker.cjs');
const root = path.resolve(__dirname, '..');
const output = process.env.PERF_ARTIFACT_DIR;
const server = http.createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  const file = path.resolve(root, '.' + (req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0]));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
  let body = fs.readFileSync(file, 'utf8');
  if (file.endsWith('typst-worker.js')) body = rewriteWorker(body);
  if (file.endsWith('app.js')) body = body.replace(/  boot\(\)\.catch\(err => \{[\s\S]*?\n  \}\);\n\}\)\(\);\s*$/, `
    cacheElements();
    window.testApp = { state, els, ensureMonaco, ensureTypstRuntime, openFile, onEditorChanged,
      installPreviewSvg, setPreviewZoom, resetProjectState, handlePreviewClick };
  })();`).replace('      if (result.svgParts) previewParts = result.svgParts;',
    '      if (result.__fullReference) window.nativeSvgReference = result.__fullReference;\n      if (result.__nativeProfile) (window.nativeProfiles ||= []).push(result.__nativeProfile);\n      if (result.svgParts) previewParts = result.svgParts;');
  res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(body);
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}), ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 960 } });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', msg => { if (msg.type() === 'error') console.log(msg.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async () => {
      const { state, els, ensureMonaco, ensureTypstRuntime, openFile, onEditorChanged } = testApp;
      els['home-view'].classList.add('hidden'); els['editor-view'].classList.remove('hidden');
      await Promise.all([ensureMonaco(), ensureTypstRuntime()]);
      state.repo = { owner: { login: 'fixture' }, name: 'project' };
      state.mainPath = 'main.typ'; state.compilerHydrated = true;
      const source = '#set page(width: 595pt, height: 842pt)\n' + Array.from({ length: 45 }, (_, i) => '= Page ' + (i + 1) + '\n\n' + 'A sentence for a realistic long document with repeated text. '.repeat(150)).join('\n#pagebreak()\n');
      const bytes = new TextEncoder().encode(source);
      state.fileIndex.set('main.typ', { existing: true, size: bytes.length });
      state.fileBytes.set('main.typ', bytes); state.originalBytes.set('main.typ', bytes);
      await openFile('main.typ'); onEditorChanged({});
    });
    const settle = async () => {
      await page.waitForFunction(() => testApp.state.previewSvgCache && !testApp.state.compileInFlight && !testApp.state.compileTimer && testApp.state.previewSvgCache.pages.every(p => !p.visible || p.raw === p.mountedRaw));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    const results = [];
    async function compare(name, selectedPage = 0) {
      await settle();
      await page.evaluate(index => { testApp.state.previewSvgCache.pages[index].node.scrollIntoView(); }, selectedPage);
      await page.waitForTimeout(80);
      await settle();
      const metadata = await page.evaluate(() => {
        const cache = testApp.state.previewSvgCache;
        const candidate = { opening: cache.opening, prefix: cache.prefix, suffix: cache.suffix, closing: '</svg>', pages: cache.pages.map(p => p.raw) };
        window.nativeSvgCandidate = candidate;
        const reference = nativeSvgReference;
        const texts = markup => [...markup.matchAll(/<h5:div class="tsel"[^>]*>([\s\S]*?)<\/h5:div>/g)].map(match => match[1]);
        const candidateText = candidate.pages.map(texts);
        const fullText = reference.pages.map(texts);
        const geometry = markup => /data-page-width="([^"]+)" data-page-height="([^"]+)"/.exec(markup)?.slice(1);
        return { pages: candidate.pages.length, referencePages: reference.pages.length, textRuns: candidateText.flat().length, textEqual: JSON.stringify(candidateText) === JSON.stringify(fullText), geometryEqual: JSON.stringify(candidate.pages.map(geometry)) === JSON.stringify(reference.pages.map(geometry)), candidateBytes: candidate.pages.reduce((n, p) => n + p.length, 0) };
      });
      assert.equal(metadata.pages, metadata.referencePages, name + ' page count');
      assert(metadata.textEqual, name + ' text semantics differ');
      assert(metadata.textRuns > 0, name + ' must compare real selectable text');
      assert(metadata.geometryEqual, name + ' page geometry differs');
      const candidateImage = await page.locator('#preview-scroll').screenshot({ animations: 'disabled' });
      await page.evaluate(() => testApp.installPreviewSvg('', nativeSvgReference));
      await settle();
      const fullImage = await page.locator('#preview-scroll').screenshot({ animations: 'disabled' });
      if (output) {
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, name + '-candidate.png'), candidateImage);
        fs.writeFileSync(path.join(output, name + '-full.png'), fullImage);
      }
      const candidatePng = PNG.sync.read(candidateImage), fullPng = PNG.sync.read(fullImage);
      assert.equal(candidatePng.width, fullPng.width); assert.equal(candidatePng.height, fullPng.height);
      let changedPixels = 0, maxChannelDelta = 0;
      for (let index = 0; index < candidatePng.data.length; index += 4) {
        let changed = false;
        for (let channel = 0; channel < 4; channel++) {
          const delta = Math.abs(candidatePng.data[index + channel] - fullPng.data[index + channel]);
          maxChannelDelta = Math.max(maxChannelDelta, delta); changed ||= delta > 0;
        }
        if (changed) changedPixels++;
      }
      // Chromium can round a clipped card corner by one channel value after
      // repainting. Document/text differences remain a hard failure.
      assert(changedPixels <= 4 && maxChannelDelta <= 1, name + ' visible pixels differ: ' + JSON.stringify({ changedPixels, maxChannelDelta }));
      await page.evaluate(() => testApp.installPreviewSvg('', nativeSvgCandidate));
      results.push({ name, ...metadata, pixelsEqualWithinRounding: true, changedPixels, maxChannelDelta });
    }
    await compare('initial');
    await page.evaluate(() => { testApp.state.editor.setPosition({ lineNumber: 4, column: 1 }); testApp.state.editor.focus(); });
    for (let index = 0; index < 3; index++) { await page.keyboard.type('q'); await compare('edit-' + index); }
    await compare('middle-page', 40);
    await page.evaluate(() => { window.longSource = testApp.state.editor.getValue(); testApp.state.editor.setValue('= Short\n\n#rect(width: 50pt, height: 20pt, fill: red)\n#pagebreak()\nSecond page.'); });
    await compare('page-removal');
    await page.evaluate(() => testApp.state.editor.setValue('= Inserted\n#pagebreak()\n' + longSource));
    await compare('page-insertion');
    await page.evaluate(() => testApp.state.editor.setValue('#let broken = ('));
    await page.waitForFunction(() => !testApp.state.compileInFlight && testApp.state.diagnostics.length > 0);
    await page.evaluate(async () => {
      const encode = text => new TextEncoder().encode(text);
      await $typst.mapShadow('/repo/chapter.typ', encode('= Included source\n\n#image("figure.svg", width: 120pt)\n\n#rect(width: 120pt, height: 30pt, fill: gradient.linear(red, blue))\n\n#box(width: 60pt, height: 25pt, clip: true, image("figure.svg", width: 120pt, height: 60pt))\n\nText after an image.'));
      await $typst.mapShadow('/repo/figure.svg', encode('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="red"/><circle cx="60" cy="30" r="20" fill="blue"/></svg>'));
      testApp.state.editor.setValue('#include "chapter.typ"');
    });
    await compare('include-image-recovery');
    await page.evaluate(async () => {
      await $typst.mapShadow('/repo/figure.svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="green"/><circle cx="60" cy="30" r="20" fill="yellow"/></svg>'));
      testApp.state.editor.setValue('#include "chapter.typ"\n\nUpdated image.');
    });
    await compare('image-update');
    await page.evaluate(async () => {
      const response = await fetch('https://cdn.jsdelivr.net/gh/typst/typst-dev-assets@v0.15.0/files/fonts/Roboto-Regular.ttf');
      if (!response.ok) throw new Error('Repository font fixture failed.');
      await $typst.mapShadow('/repo/Roboto.ttf', new Uint8Array(await response.arrayBuffer()));
      testApp.state.editor.setValue('#set text(font: "Roboto")\n= Repository font\n\n#include "chapter.typ"');
    });
    await compare('repository-font');
    await page.evaluate(() => testApp.state.editor.setValue('#set text(font: "Roboto")\n= Repository font edited\n\n#include "chapter.typ"'));
    await compare('repository-font-edit');
    assert.equal(await page.evaluate(async () => new TextDecoder().decode((await $typst.pdf({ mainFilePath: '/repo/main.typ', root: '/repo' })).slice(0, 5))), '%PDF-');
    await page.evaluate(() => testApp.state.editor.setValue('#set text(font: "Roboto")\n= After PDF export\n\n#include "chapter.typ"'));
    await compare('after-pdf');
    await page.evaluate(async () => {
      await $typst.resetShadow();
      testApp.state.editor.setValue('= Reset project\n\nFresh default-font text.');
    });
    await compare('shadow-reset');
    assert.deepEqual(errors, []);
    const profiles = await page.evaluate(() => nativeProfiles);
    const result = { note: 'Test-only full-vs-native reconstruction. Compares text and geometry for every page and visible decoded PNG pixels; permits at most four corner-rounding pixels differing by one channel value.', results, profiles };
    console.log(JSON.stringify({ results, profiles }, null, 2));
    if (output) fs.writeFileSync(path.join(output, 'differential.json'), JSON.stringify(result, null, 2) + '\n');
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
