'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { webcrypto } = require('node:crypto');

const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const bytes = value => Uint8Array.from(Buffer.from(value));
const text = value => Buffer.from(value).toString();
const base = 'one\ntwo\nthree\n';
const local = 'first\ntwo\nthree\n';

// Exercise the application with a versioned storage double. The Playwright
// working-state test covers the actual IndexedDB and service worker lifecycle.
function harness(storage = new Map()) {
  const noop = () => {};
  const element = () => ({
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    appendChild: noop, replaceChildren: noop, setAttribute: noop,
  });
  const messages = [];
  const context = vm.createContext({
    window: { crypto: webcrypto }, crypto: webcrypto, navigator: { onLine: true }, indexedDB: {},
    document: { getElementById: element, createElement: element },
    atob, btoa, TextEncoder, TextDecoder, Uint8Array, Map, Set, messages, setTimeout, clearTimeout, console,
  });
  vm.runInContext(source('working-state.js'), context);
  const working = context.window.TypstWorkingState;
  Object.assign(working, {
    listOffline: async () => [...storage.values()].filter(item => item.offline),
    readDraft: async scope => structuredClone(storage.get(scope)),
    async writeDraft(header, updates, version, from, snapshot, id) {
      const saved = storage.get(header.scope);
      if ((saved?.version || 0) !== version || saved?.offline?.id !== id) throw new Error('Stale tab');
      if (!header.keep) {
        storage.delete(header.scope);
        return 0;
      }
      const changes = new Map(saved?.files.map(file => [file.path, file]));
      for (const [path, value] of updates) {
        if (value) changes.set(path, { ...value, path });
        else changes.delete(path);
      }
      storage.set(header.scope, structuredClone({ ...header, version: version + 1,
        files: [...changes.values()], snapshot: snapshot || saved?.snapshot }));
      return version + 1;
    },
  });
  const script = source('app.js').split('  boot().catch(err => {')[0];
  vm.runInContext(script + [
    'cacheElements();',
    'prepareEditorAssets = async () => {};',
    'toast = message => messages.push(message);',
    'renderFileTree = scheduleCompile = openSyncResolution = () => {};',
    'globalThis.app = { github, state, indexRevision, draftScope, getFileBytes, persistDraft, setWorkingFile,',
    '  prepareOfflineCopy, openOfflineCopy, syncDocuments, resolveSyncConflicts };',
    '})();',
  ].join('\n'), context);
  const { state, github, indexRevision, draftScope } = context.app;
  const tree = [
    { path: 'main.typ', type: 'blob', sha: 'main', mode: '100644', size: base.length },
    { path: 'images/unused.png', type: 'blob', sha: 'image', mode: '100644', size: 3 },
  ];
  Object.assign(state, {
    token: 'fixture-token', profile: { id: 1, login: 'writer' }, branch: 'main',
    repo: { owner: { login: 'writer' }, name: 'paper', default_branch: 'main', private: true },
    headSha: 'base', baseTreeSha: 'tree-base', openPath: 'main.typ', mainPath: 'main.typ',
    rawTree: tree, baseFiles: indexRevision(tree), fileIndex: indexRevision(tree),
  });
  state.originalBytes.set('main.typ', bytes(base));
  state.fileBytes.set('main.typ', bytes(base));
  state.draft = { scope: draftScope('user:1'), account: 'user:1', paths: new Set() };
  const remote = {
    head: 'base', reads: [], pushes: [], uploads: [], blobs: { image: bytes([0, 255, 1]) },
    edit(value) {
      this.head = 'advanced';
      this.tree = [{ ...tree[0], sha: 'changed', size: value.length }, tree[1]];
      this.blobs.changed = bytes(value);
    },
  };
  Object.assign(github, {
    getBlob: async (o, r, sha) => {
      remote.reads.push(sha);
      return { content: Buffer.from(remote.blobs[sha]).toString('base64') };
    },
    getBranches: async () => [{ name: 'main' }],
    getRef: async () => ({ object: { sha: remote.head } }),
    getCommit: async () => ({ tree: { sha: 'tree-' + remote.head } }),
    getTree: async () => ({ tree: remote.tree }),
    createBlob: async (o, r, data) => ({ sha: 'upload-' + remote.uploads.push(text(data)) }),
    createTree: async (o, r, tree) => { remote.treeBase = tree; return { sha: 'new-tree' }; },
    createCommit: async (o, r, message, tree, parent) => { remote.parent = parent; return { sha: 'published' }; },
    updateRef: async (owner, name, branch, sha) => {
      if (remote.onPush) await remote.onPush();
      remote.pushes.push(branch);
      remote.head = sha;
    },
  });
  return { ...context.app, storage, remote, messages, navigator: context.navigator,
    async reopen() {
      const fresh = harness(storage);
      fresh.state.profile = null;
      fresh.navigator.onLine = false;
      assert(await fresh.openOfflineCopy('Writer', 'PAPER', null, 0));
      return fresh;
    },
  };
}

test('offline reopening needs no network and only manual sync publishes and removes the copy', async () => {
  const a = harness();
  await a.setWorkingFile('main.typ', bytes(local));
  await a.prepareOfflineCopy();
  assert.deepEqual(a.remote.reads, ['image']);
  assert.doesNotMatch(JSON.stringify([...a.storage.values()]), /fixture-token/);
  const b = await a.reopen();
  assert.equal(text(await b.getFileBytes('main.typ')), local);
  assert.deepEqual([...(await b.getFileBytes('images/unused.png'))], [0, 255, 1]);
  assert.equal(text(b.state.originalBytes.get('main.typ')), base);
  await b.setWorkingFile('main.typ', bytes('offline'));
  await b.persistDraft();
  await b.syncDocuments();
  assert.equal(b.remote.reads.length, 0);
  assert.equal(b.remote.pushes.length, 0);
  const c = await b.reopen();
  c.navigator.onLine = true;
  assert.equal(c.remote.pushes.length, 0);
  await c.syncDocuments();
  assert.deepEqual(c.remote.uploads, ['offline']);
  assert.deepEqual(c.remote.pushes, ['main']);
  assert.equal(c.storage.size, 0);
});

test('partial downloads, oversized files and truncated trees cannot mark a branch ready', async () => {
  for (const setup of [
    a => { a.state.treeTruncated = true; },
    a => { a.remote.blobs.image = bytes([1]); },
    a => { a.state.baseFiles.get('main.typ').size = 26 * 1024 ** 2; },
  ]) {
    const a = harness();
    setup(a);
    await a.prepareOfflineCopy();
    assert(!a.state.draft.offline);
    assert.equal(a.storage.size, 0);
  }
});

test('failed push after a merge preserves both the merged edits and updated base', async () => {
  const a = harness();
  await a.prepareOfflineCopy();
  await a.setWorkingFile('main.typ', bytes(local));
  a.remote.edit('one\ntwo\nthird\n');
  a.remote.onPush = () => { throw new Error('Protected branch'); };
  await a.syncDocuments();
  assert.equal(a.remote.parent, 'advanced');
  assert.equal(a.remote.treeBase, 'tree-advanced');
  assert.match(a.messages.at(-1), /Protected branch/);
  const b = await a.reopen();
  assert.equal(text(await b.getFileBytes('main.typ')), 'first\ntwo\nthird\n');
  assert.equal(text(b.state.originalBytes.get('main.typ')), 'one\ntwo\nthird\n');
  b.remote.head = 'advanced';
  b.navigator.onLine = true;
  await b.syncDocuments();
  assert.deepEqual(b.remote.pushes, ['main']);
  assert.equal(b.storage.size, 0);
});

test('conflicts wait for resolution and a second explicit sync', async () => {
  const a = harness();
  await a.prepareOfflineCopy();
  await a.setWorkingFile('main.typ', bytes(local));
  a.remote.edit('remote\ntwo\nthree\n');
  await a.syncDocuments();
  assert.equal(a.remote.uploads.length, 0);
  const entry = a.state.syncPlan.entries[0];
  assert(entry.conflict);
  entry.choice = { value: 'manual' };
  entry.input = { value: 'combined' };
  await a.resolveSyncConflicts();
  assert.equal(a.remote.pushes.length, 0);
  assert.equal(text((await a.reopen()).state.fileBytes.get('main.typ')), 'combined');
  await a.syncDocuments();
  assert.deepEqual(a.remote.uploads, ['combined']);
  assert.equal(a.storage.size, 0);
});

test('edits during publication stay offline on the new base and stale tabs cannot delete them', async () => {
  const a = harness();
  await a.prepareOfflineCopy();
  const stale = await a.reopen();
  await a.setWorkingFile('main.typ', bytes('sent'));
  a.remote.onPush = () => a.setWorkingFile('main.typ', bytes('later'));
  await a.syncDocuments();
  assert.deepEqual(a.remote.uploads, ['sent']);
  const b = await a.reopen();
  assert.equal(text(b.state.originalBytes.get('main.typ')), 'sent');
  assert.equal(text(b.state.fileBytes.get('main.typ')), 'later');
  stale.navigator.onLine = true;
  await stale.syncDocuments();
  assert.match(stale.messages.at(-1), /Stale tab/);
  assert.equal(stale.storage.size, 1);
  assert.equal(stale.remote.pushes.length, 0);
});

test('branch and account isolation, with no empty commit on clean sync', async () => {
  const a = harness();
  await a.prepareOfflineCopy();
  const b = harness(a.storage);
  assert.equal(await b.openOfflineCopy('writer', 'paper', 'other', 0), false);
  b.state.profile = { id: 2 };
  assert.equal(await b.openOfflineCopy('writer', 'paper', 'main', 0), false);
  b.state.profile = null;
  b.state.token = 'unrelated';
  assert.equal(await b.openOfflineCopy('writer', 'paper', 'main', 0), false);
  await a.syncDocuments();
  assert.equal(a.remote.pushes.length, 0);
  assert.equal(a.storage.size, 0);
});

test('offline worker serves the editor under a subpath and ignores credentials and GitHub', async () => {
  const scope = 'https://fixture.test/editor/';
  const handlers = {};
  const files = new Map();
  const cache = {
    match: async key => files.get(key),
    addAll: async urls => { for (const url of urls) files.set(url, url); },
  };
  vm.runInNewContext(source('offline-worker.js'), {
    URL, self: { registration: { scope }, addEventListener: (event, handle) => { handlers[event] = handle; } },
    caches: { open: async () => cache, match: cache.match }, fetch: async () => { throw new Error('offline'); },
  });
  const prepare = async assets => {
    let promise, response;
    handlers.message({ data: { type: 'prepare', assets }, ports: [{ postMessage: data => { response = data; } }],
      waitUntil: task => { promise = task; } });
    await promise;
    return response;
  };
  const compiler = 'https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-web-compiler@0.8.0-rc3/pkg/typst_ts_web_compiler_bg.wasm';
  const provider = 'https://api.github.com/repos/fixture/work/git/blobs/secret';
  assert((await prepare([compiler])).ready);
  assert((await prepare([provider])).error);
  assert(!files.has(provider));
  const serve = (url, options = {}) => {
    let result;
    handlers.fetch({ request: { url, method: 'GET', headers: new Headers(), ...options },
      respondWith: promise => { result = promise; } });
    return result;
  };
  assert.equal(await serve(scope + 'index.html?query=1', { mode: 'navigate' }), scope);
  for (const path of ['app.js', 'working-state.js', 'grammar-worker.js', 'typst-worker.js', 'project-tools.js', 'styles.css']) {
    assert.equal(await serve(scope + path), scope + path);
  }
  assert.equal(await serve(compiler), compiler);
  assert.equal(serve(compiler, { method: 'POST' }), undefined);
  assert.equal(serve(compiler, { headers: new Headers({ Authorization: 'test' }) }), undefined);
  assert.equal(serve(provider), undefined);
  assert.equal(serve(scope + 'private.typ'), undefined);
});
