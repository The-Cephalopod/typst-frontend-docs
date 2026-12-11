'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

const root = path.resolve(process.env.TYPST_APP_DIR || path.join(__dirname, '..'));
const output = process.env.PERF_ARTIFACT_DIR;
const baseline = process.env.BASELINE === '1';
const broadOnly = process.env.FILE_TREE_BROAD === '1';
const checkVirtual = process.env.REQUIRE_VIRTUAL_TREE === '1';
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1) || 'index.html';
  const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(name)];
  if (!type || !/^[\w.-]+$/.test(name) || !fs.existsSync(path.join(root, name))) {
    res.writeHead(404).end();
    return;
  }
  let body = fs.readFileSync(path.join(root, name), 'utf8');
  if (name === 'app.js') body = body.replace('  boot().catch(err => {', `
    window.fileTreeRuns = [];
    const renderTreeWithoutTiming = renderFileTree;
    renderFileTree = renderFileTree2 = () => {
      const started = performance.now();
      try { return renderTreeWithoutTiming(); }
      finally { window.fileTreeRuns.push({ query: els['file-search-input'].value,
        duration: performance.now() - started, finished: performance.now() }); }
    };
    window.testApp = { state, els, renderFileTree, effectivePaths, resetProjectState,
      useTestFileOpener: () => { openFile = async path => { state.openPath = path; updateFileTreeSelection(path); }; } };
    boot().catch(err => {`);
  res.writeHead(200, { 'Content-Type': type }).end(body);
});

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({
    ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}),
    ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 960 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(() => {
      const { state, els } = testApp;
      els['home-view'].classList.add('hidden');
      els['editor-view'].classList.remove('hidden');
      for (let i = 0; i < 20000; i++) {
        const name = `docs/document-${String(i).padStart(5, '0')}.typ`;
        state.fileIndex.set(name, { path: name, existing: true, type: 'blob', size: 10 });
      }
      window.coldPathSortSamples = [];
      for (let i = 0; i < 5; i++) {
        state.pathsCache = null;
        const sortStarted = performance.now();
        testApp.effectivePaths();
        coldPathSortSamples.push(performance.now() - sortStarted);
      }
      testApp.renderFileTree();
    });
    const samples = [];
    for (let attempt = 0; attempt < (broadOnly ? 0 : 3); attempt++) {
      samples.push(await page.evaluate(async () => {
        const input = testApp.els['file-search-input'];
        const finalQuery = 'document-01999.typ';
        input.value = '';
        testApp.renderFileTree();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        fileTreeRuns = [];
        const frames = [];
        let running = true;
        let lastFrame = performance.now();
        function frame(now) {
          frames.push(now - lastFrame);
          lastFrame = now;
          if (running) requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
        const start = performance.now();
        let finalInputAt;
        await new Promise(resolve => {
          for (let i = 1; i <= finalQuery.length; i++) setTimeout(() => {
            input.value = finalQuery.slice(0, i);
            if (i === finalQuery.length) finalInputAt = performance.now();
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: finalQuery[i - 1] }));
            if (i === finalQuery.length) resolve();
          }, i * 8);
        });
        while (testApp.state.fileTreeRenderTimer != null) await new Promise(resolve => setTimeout(resolve, 5));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        running = false;
        const rows = [...testApp.els['file-tree'].querySelectorAll('.file-row')].map(row => row.dataset.path);
        return {
          renderCount: fileTreeRuns.length,
          renderCpuMs: fileTreeRuns.reduce((sum, run) => sum + run.duration, 0),
          burstToPaintMs: performance.now() - start,
          finalInputToPaintMs: performance.now() - finalInputAt,
          maxFrameGapMs: Math.max(...frames),
          rows,
          runs: fileTreeRuns,
        };
      }));
    }
    for (const sample of samples) {
      assert.deepEqual(sample.rows, ['docs/document-01999.typ']);
      if (!baseline) assert.equal(sample.renderCount, 1, 'Rapid input must coalesce into one final file-tree render.');
    }
    assert.deepEqual(errors, []);
    const broad = [];
    if (broadOnly) {
      for (let attempt = 0; attempt < 3; attempt++) broad.push(await page.evaluate(async () => {
        const { state, els } = testApp;
        const input = els['file-search-input'];
        const tree = els['file-tree'];
        input.value = '';
        state.expandedFolders.clear();
        testApp.renderFileTree();
        tree.scrollTop = 0;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        fileTreeRuns = [];
        input.value = 'document';
        const started = performance.now();
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'document' }));
        while (state.fileTreeRenderTimer != null) await new Promise(resolve => setTimeout(resolve, 5));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const filterToPaintMs = performance.now() - started;
        const filterCpuMs = fileTreeRuns.reduce((sum, run) => sum + run.duration, 0);
        const mountedAtTop = tree.querySelectorAll('.file-row').length;
        const scrollStarted = performance.now();
        tree.scrollTop = tree.scrollHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const scrollToLastPaintMs = performance.now() - scrollStarted;
        const rowsAtEnd = [...tree.querySelectorAll('.file-row')];
        const lastPath = rowsAtEnd.at(-1)?.dataset.path;
        input.value = '';
        state.expandedFolders.clear();
        testApp.renderFileTree();
        tree.scrollTop = 0;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        fileTreeRuns = [];
        const expandStarted = performance.now();
        tree.querySelector('.folder-row').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return {
          filterToPaintMs, filterCpuMs, mountedAtTop, mountedAtEnd: rowsAtEnd.length,
          scrollToLastPaintMs, lastPath,
          expandToPaintMs: performance.now() - expandStarted,
          expandCpuMs: fileTreeRuns.reduce((sum, run) => sum + run.duration, 0),
          expandedMountedRows: tree.querySelectorAll('.file-row').length,
        };
      }));
      for (const sample of broad) assert.equal(sample.lastPath, 'docs/document-19999.typ');
    }
    if (checkVirtual) {
      for (const sample of broad) {
        assert(sample.mountedAtTop < 200 && sample.mountedAtEnd < 200 && sample.expandedMountedRows < 200,
          'Large filters and expanded folders must mount only the viewport plus overscan.');
      }
      await page.evaluate(async () => {
        const { state, els } = testApp;
        const tree = els['file-tree'];
        const input = els['file-search-input'];
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const require = (condition, message) => { if (!condition) throw new Error(message); };
        testApp.useTestFileOpener();
        input.value = '';
        state.expandedFolders.clear();
        testApp.renderFileTree();
        tree.scrollTop = 0;
        await settle();
        require(tree.querySelectorAll('.file-row').length === 0, 'Collapsed folders must hide their files.');
        tree.querySelector('.folder-row').click();
        await settle();
        tree.querySelector('[data-path="docs/document-00000.typ"]').click();
        require(state.openPath === 'docs/document-00000.typ', 'Virtual file rows must keep their click handlers.');
        require(tree.querySelector('.selected')?.dataset.path === state.openPath, 'The clicked file must be selected.');
        state.changes.set('docs/document-19999.typ', { type: 'modify' });
        tree.scrollTop = tree.scrollHeight;
        await settle();
        let last = tree.querySelector('[data-path="docs/document-19999.typ"]');
        require(last?.querySelector('.tree-dirty'), 'An off-screen dirty change must appear when its row mounts.');
        last.click();
        require(last.classList.contains('selected'), 'End-of-tree files must be selectable.');
        tree.scrollTop = 0;
        await settle();
        require(!tree.querySelector('[data-path="docs/document-19999.typ"]'), 'Off-screen rows must unmount.');
        tree.scrollTop = tree.scrollHeight;
        await settle();
        last = tree.querySelector('[data-path="docs/document-19999.typ"]');
        require(last?.classList.contains('selected') && last.querySelector('.tree-dirty'), 'Remounting must restore dirty and selected state.');
        require(state.fileTreeRows.size < 200, 'The row map must retain only mounted rows.');
        tree.style.maxHeight = '180px';
        await settle();
        require(tree.querySelectorAll('.file-row').length < 100, 'A resized viewport must keep a bounded row count.');
        input.value = 'document-19999.typ';
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        while (state.fileTreeRenderTimer != null) await new Promise(resolve => setTimeout(resolve, 5));
        await settle();
        require(tree.querySelectorAll('.file-row').length === 1 && tree.querySelector('.selected .tree-dirty'), 'Narrow filters must retain correct selected/dirty state.');
        input.value = '';
        testApp.renderFileTree();
        tree.scrollTop = 0;
        await settle();
        tree.querySelector('.folder-row').click();
        await settle();
        require(tree.querySelectorAll('.file-row').length === 0 && state.fileTreeRows.size === 0, 'Collapsing must clear virtual file rows.');
        state.expandedFolders.add('docs');
        testApp.renderFileTree();
        state.repositoryLoadSerial++;
        testApp.resetProjectState();
        require(state.fileTreeWindow == null && !state.fileTreeScrollFrame && state.fileTreeResizeObserver == null,
          'Project reset must clean up virtual tree work and observers.');
      });
    }
    const result = { fixtureFiles: 20000, inputIntervalMs: 8, browser: browser.version(),
      sourceSha256: Object.fromEntries(['app.js', 'styles.css'].map(name =>
        [name, createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex')])),
      coldPathSortSamples: await page.evaluate(() => coldPathSortSamples), samples, broad };
    console.log(JSON.stringify(result, null, 2));
    if (output) {
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, broadOnly ? 'file-tree-broad.json' : 'file-tree.json'), JSON.stringify(result, null, 2));
    }
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
