'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const helperPath = require.resolve('./helpers/cdn-mirror.cjs');
const names = ['TYPST_CDN_CACHE_DIR', 'TYPST_MIRROR_FROZEN', 'TYPST_MIRROR_DELAY_MS'];

function serve(helper, url, method = 'GET') {
  return new Promise(resolve => {
    const response = {
      writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
      end(body) { resolve({ status: this.status, headers: this.headers, body: body?.toString() }); },
    };
    if (!helper.staticAssets({ url, method }, response)) resolve(null);
  });
}

test('CDN mirror caches pinned assets, rewrites URLs, freezes reads and rejects unrelated paths', async t => {
  const cache = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'typst-cdn-helper-'));
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const previousFetch = global.fetch;
  const previousError = console.error;
  t.after(() => {
    global.fetch = previousFetch;
    console.error = previousError;
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    delete require.cache[helperPath];
    assert.equal(path.dirname(cache), fs.realpathSync(os.tmpdir()));
    assert(path.basename(cache).startsWith('typst-cdn-helper-'));
    fs.rmSync(cache, { recursive: true, force: true });
  });
  process.env.TYPST_CDN_CACHE_DIR = cache;
  process.env.TYPST_MIRROR_FROZEN = '0';
  process.env.TYPST_MIRROR_DELAY_MS = '0';
  console.error = () => {};
  let fetches = 0;
  global.fetch = async (url, options) => {
    fetches++;
    assert.equal(url, 'https://cdn.jsdelivr.net/npm/monaco-editor@0.56.0/min/vs/loader.js');
    assert.equal(options.redirect, 'error');
    return new Response('const asset="https://cdn.jsdelivr.net/npm/example.js";', {
      status: 200, headers: { 'content-type': 'text/javascript' },
    });
  };
  const helper = require(helperPath);
  const url = '/cdn/npm/monaco-editor@0.56.0/min/vs/loader.js';
  const first = await serve(helper, url);
  assert.equal(first.status, 200);
  assert.equal(first.body, 'const asset="/cdn/npm/example.js";');
  assert.equal((await serve(helper, url)).body, first.body);
  assert.equal(fetches, 1);
  assert.equal(await serve(helper, '/app.js'), null);
  for (const forbidden of ['/cdn/npm/other-package@1/index.js', '/cdn/npm/monaco-editor@0.56.0/min/%5Cescape.js', '/cdn/%ZZ']) {
    assert([400, 502].includes((await serve(helper, forbidden)).status));
  }
  assert.equal((await serve(helper, url, 'POST')).status, 405);
  assert.equal(fetches, 1);

  process.env.TYPST_MIRROR_FROZEN = '1';
  delete require.cache[helperPath];
  const frozen = require(helperPath);
  global.fetch = () => { throw new Error('A frozen mirror must never fetch.'); };
  assert.equal((await serve(frozen, url)).status, 200);
  assert.equal((await serve(frozen, '/cdn/npm/monaco-editor@0.56.0/min/vs/missing.js')).status, 502);
  assert.equal(frozen.measurementContext.frozenCache, true);
});
