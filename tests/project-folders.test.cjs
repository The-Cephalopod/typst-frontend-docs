'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const bytes = data => Uint8Array.from(Buffer.from(data));
const same = (a, b) => Buffer.from(a).equals(b);
const noop = () => {};
const context = { window: {}, Blob, TextEncoder, Uint8Array };
vm.runInNewContext(source('project-folders.js'), context);
const folders = context.window.TypstFolders;

// Minimal directory handles. Opening a new file creates a zero-byte entry,
// and written bytes stay private to the stream until close().
function file(name, value) {
  return {
    name, kind: 'file', data: bytes(value),
    async getFile() { return new Blob([this.data]); },
    async createWritable() {
      let pending;
      return {
        write: async data => { pending = data; },
        close: async () => { this.data = pending; },
        abort: async () => {},
      };
    },
  };
}

function directory(name, children = []) {
  const entries = new Map(children.map(entry => [entry.name, entry]));
  async function lookup(key, kind, { create } = {}) {
    if (!entries.has(key) && create) entries.set(key, kind === 'file' ? file(key, '') : directory(key));
    if (!entries.has(key)) throw new DOMException(key, 'NotFoundError');
    if (entries.get(key).kind !== kind) throw new DOMException(key, 'TypeMismatchError');
    return entries.get(key);
  }
  return {
    name, kind: 'directory', entries, values: () => entries.values(),
    getFileHandle: (key, options) => lookup(key, 'file', options),
    getDirectoryHandle: (key, options) => lookup(key, 'directory', options),
    requestPermission: async () => 'granted',
    removeEntry: async key => { assert.equal(entries.get(key)?.kind, 'file'); entries.delete(key); },
  };
}

test('folder input strips one root, retains nested binary assets and ignores Git metadata', async () => {
  const input = (path, data) => Object.assign(new Blob([bytes(data)]), { webkitRelativePath: 'Work/' + path });
  const result = await folders.read([input('main.typ', 'text'), input('a/image.png', [0, 254]),
    input('.git/config', 'private')], 5, 6, noop);
  assert.equal(result.root, null);
  assert.equal(result.name, 'Work');
  assert.deepEqual([...result.files.keys()], ['main.typ', 'a/image.png']);
  assert.deepEqual(result.files.get('a/image.png'), bytes([0, 254]));
  await assert.rejects(folders.read([input('big', 'abcdef')], 5, 9, noop), /file limit/);
  await assert.rejects(folders.read([input('a', 'abc'), input('b', 'def')], 5, 5, noop), /smaller/);
});

test('folder export creates a fresh directory and never overwrites a file or an existing folder', async () => {
  const parent = directory('Downloads', [file('Paper', 'keep'), directory('Paper (2)')]);
  const files = new Map([['main.typ', bytes('text')], ['images/图.png', bytes([0, 255, 2])]]);
  const name = await folders.exportFolder(parent, 'Paper', files);
  assert.equal(name, 'Paper (3)');
  const copy = await folders.read(parent.entries.get(name), 10, 10, noop);
  assert.deepEqual([...copy.files.keys()], [...files.keys()]);
  for (const [path, data] of files) assert.deepEqual(copy.files.get(path), data);
  assert.deepEqual(parent.entries.get('Paper').data, bytes('keep'));
  assert.equal(parent.entries.get('Paper (2)').entries.size, 0);
});

test('paths must remain inside the project and cannot write Git internals', async () => {
  const parent = directory('Downloads');
  for (const bad of ['../outside', 'a/../b', '/absolute', 'a//b', 'a\\..\\file', 'C:/bad', '.Git/config']) {
    const files = new Map([[bad, bytes('bad')]]);
    await assert.rejects(folders.exportFolder(parent, 'Paper', files), /Unsupported/);
    assert.throws(() => folders.zip('Paper', files), /Unsupported/);
    await assert.rejects(folders.save(parent, files, same, new Map()), /Unsupported/);
  }
  assert.equal(parent.entries.size, 0);
});

test('save checks all changed files before writing and refuses to replace an external edit', async () => {
  const root = directory('Work', [file('a', 'first'), file('b', 'external edit')]);
  const changes = new Map([
    ['a', { type: 'modify', baseBytes: bytes('first'), bytes: bytes('new') }],
    ['b', { type: 'delete', baseBytes: bytes('previous') }],
  ]);
  await assert.rejects(folders.save(root, changes, same, new Map()), /b changed on disk/);
  assert.deepEqual(root.entries.get('a').data, bytes('first'));
  assert.deepEqual(root.entries.get('b').data, bytes('external edit'));
});

test('a partial save reports successful writes and never deletes a rename source before its destination is safe', async () => {
  const root = directory('Work', [file('a', 'first'), file('b', 'second'), file('old', 'keep')]);
  const completed = new Map();
  const changes = new Map([
    ['old', { type: 'delete', baseBytes: bytes('keep') }],
    ['a', { type: 'modify', baseBytes: bytes('first'), bytes: bytes('updated') }],
    ['b', { type: 'modify', baseBytes: bytes('second'), bytes: bytes('new') }],
  ]);
  root.entries.get('b').createWritable = async () => { throw new Error('disk full'); };
  await assert.rejects(folders.save(root, changes, same, completed), /disk full/);
  assert.deepEqual([...completed.keys()], ['a']);
  assert.deepEqual(root.entries.get('old').data, bytes('keep'));
  assert.deepEqual(root.entries.get('b').data, bytes('second'));
});

test('ZIP fallback preserves UTF-8 names, binary data, CRC and central directory offsets', async () => {
  const blob = folders.zip('Paper', new Map([['fig/图.png', bytes([0, 255, 1])], ['main.typ', bytes('main')]]));
  const data = Buffer.from(await blob.arrayBuffer());
  const end = data.length - 22;
  assert.equal(data.readUInt32LE(end), 0x06054b50);
  assert.equal(data.readUInt16LE(end + 10), 2);
  let index = data.readUInt32LE(end + 16);
  for (const [name, content] of [['Paper/fig/图.png', bytes([0, 255, 1])], ['Paper/main.typ', bytes('main')]]) {
    assert.equal(data.readUInt32LE(index), 0x02014b50);
    const offset = data.readUInt32LE(index + 42);
    assert.equal(data.readUInt32LE(offset), 0x04034b50);
    const length = data.readUInt16LE(offset + 26);
    const start = offset + 30 + length;
    assert.equal(data.subarray(offset + 30, start).toString(), name);
    assert.deepEqual(data.subarray(start, start + content.length), Buffer.from(content));
    assert.equal(data.readUInt32LE(offset + 14), data.readUInt32LE(index + 16));
    index += 46 + length;
  }
  assert.equal(index, end);
});

function harness() {
  const messages = [];
  function element() {
    const classes = new Set();
    return {
      classList: {
        toggle: (c, v) => v ? classes.add(c) : classes.delete(c),
        contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c),
      },
      querySelector: () => ({}), setAttribute: noop, replaceChildren: noop, style: {},
    };
  }
  const context = vm.createContext({
    window: { TypstFolders: folders, showDirectoryPicker: noop }, document: { getElementById: element },
    navigator: { onLine: true }, location: { hash: '#/' }, history: { pushState: noop },
    TextEncoder, TextDecoder, Map, Set, Uint8Array, DOMException, atob, clearTimeout, setTimeout,
    console, messages, confirm: () => true,
  });
  const script = source('app.js').split('  boot().catch(err => {')[0];
  vm.runInContext(script + [
    'cacheElements();',
    'ensureMonaco = ensureTypstRuntime = hydrateCompilerFS = async () => {};',
    'renderFileTree = scheduleCompile = renderOfflineProjects = () => {};',
    'openFile = async path => { state.openPath = path; };',
    'toast = message => messages.push(message);',
    'globalThis.app = { state, els, github, indexRevision, openLocalProject, saveLocalProject,',
    '  collectProjectFiles, exportProject, setWorkingFile, getFileBytes, resetProjectState };',
    '})();',
  ].join('\n'), context);
  return { ...context.app, window: context.window, messages };
}

test('open, edit, and save local files without an account, repository, or remote draft', async () => {
  const { state, els, window, messages, openLocalProject, getFileBytes, setWorkingFile, saveLocalProject, resetProjectState } = harness();
  const root = directory('Notes', [file('main.typ', 'base'), directory('images', [file('x.png', [0, 255])])]);
  window.showDirectoryPicker = async () => root;
  await openLocalProject();
  assert.deepEqual(messages, []);
  assert.equal(state.mainPath, 'main.typ');
  assert.equal(state.repo, null);
  assert.equal(state.draft, null);
  assert(els['commit-btn'].classList.contains('hidden'));
  assert(!els['save-local-btn'].classList.contains('hidden'));
  assert.deepEqual(await getFileBytes('images/x.png'), bytes([0, 255]));
  await setWorkingFile('chapters/part.typ', bytes('new'));
  state.editor = { getValue: () => 'just typed' };
  state.editorSyncPending = true;
  state.editorSyncPath = 'main.typ';
  root.requestPermission = async () => 'denied';
  await saveLocalProject();
  assert.deepEqual(root.entries.get('main.typ').data, bytes('base'));
  assert.match(messages.at(-1), /Write access denied/);
  root.requestPermission = async () => 'granted';
  await saveLocalProject();
  assert.match(messages.at(-1), /Saved to Notes/);
  assert.deepEqual(root.entries.get('main.typ').data, bytes('just typed'));
  assert.deepEqual(root.entries.get('chapters').entries.get('part.typ').data, bytes('new'));
  assert.equal(state.changes.size, 0);
  resetProjectState();
  assert.equal(state.localProject, null);
  assert(!els['commit-btn'].classList.contains('hidden'));
  assert(els['save-local-btn'].classList.contains('hidden'));
});

test('remote export includes the pending editor buffer and unopened files, omits deletions and keeps edits pending', async () => {
  const { state, github, indexRevision, window, messages, exportProject, collectProjectFiles } = harness();
  const parent = directory('Downloads');
  window.showDirectoryPicker = async () => parent;
  state.headSha = 'base';
  state.repo = { name: 'Project', owner: { login: 'writer' } };
  state.rawTree = ['main.typ', 'img/a.png', 'old.typ'].map(path => ({ path, type: 'blob', sha: path, size: 2 }));
  state.fileIndex = indexRevision(state.rawTree);
  state.fileBytes.set('main.typ', bytes('hi'));
  state.originalBytes.set('main.typ', bytes('hi'));
  state.deletedPaths.add('old.typ');
  state.openPath = state.editorSyncPath = 'main.typ';
  state.editorSyncPending = true;
  state.editor = { getValue: () => 'latest' };
  github.getBlob = async (owner, repo, sha) => {
    assert.equal(sha, 'img/a.png');
    return { content: Buffer.from([0, 123]).toString('base64') };
  };
  await exportProject(false);
  assert.match(messages.at(-1), /Exported 2 files/);
  const copy = await folders.read(parent.entries.get('Project'), 10, 10, noop);
  assert.deepEqual(copy.files.get('main.typ'), bytes('latest'));
  assert.deepEqual(copy.files.get('img/a.png'), bytes([0, 123]));
  assert(!copy.files.has('old.typ'));
  assert(state.changes.has('main.typ'));
  state.treeTruncated = true;
  await assert.rejects(collectProjectFiles(), /incomplete/);
});
