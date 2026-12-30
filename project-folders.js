/* Local file access stays inside the directory the user picked. */
(() => {
  'use strict';

  const ignored = name => /^(?:\.git|\.DS_Store)$/i.test(name);

  function parts(path) {
    const names = path.split('/');
    if (names.some(name => !name || name === '.' || name === '..' ||
        /^\.git$/i.test(name) || /[\\:\x00-\x1f]/.test(name))) {
      throw new Error('Unsupported project path: ' + path);
    }
    return names;
  }

  async function* walk(directory, prefix = '') {
    for await (const entry of directory.values()) {
      if (ignored(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.kind === 'directory') yield* walk(entry, path + '/');
      else yield [path, await entry.getFile()];
    }
  }

  // A directory input prefixes every path with the selected folder name.
  function* imported(files, name) {
    for (const file of files) {
      if (!file.webkitRelativePath.startsWith(name + '/')) throw new Error('Choose one project folder.');
      const path = file.webkitRelativePath.slice(name.length + 1);
      if (!path.split('/').some(ignored)) yield [path, file];
    }
  }

  async function read(source, maxFile, maxProject, checkCurrent) {
    const root = source.kind === 'directory' ? source : null;
    const name = root ? root.name : source[0]?.webkitRelativePath?.split('/')[0];
    if (!name || ignored(name)) throw new Error('Choose a project folder containing files.');
    const files = new Map();
    let total = 0;
    for await (const [path, file] of root ? walk(root) : imported(source, name)) {
      checkCurrent();
      parts(path);
      if (files.has(path)) throw new Error('Duplicate file: ' + path);
      if (file.size > maxFile) throw new Error(path + ' exceeds the 25 MB file limit.');
      total += file.size;
      if (total > maxProject) throw new Error('Choose a smaller project folder (80 MB maximum).');
      files.set(path, new Uint8Array(await file.arrayBuffer()));
    }
    return { name, root, files };
  }

  async function lookup(root, path, create) {
    const names = parts(path);
    const name = names.pop();
    let parent = root;
    try {
      for (const part of names) parent = await parent.getDirectoryHandle(part, { create });
      const handle = await parent.getFileHandle(name, { create });
      return { parent, name, handle };
    } catch (error) {
      if (!create && error.name === 'NotFoundError') return null;
      throw error;
    }
  }

  async function checkFile(root, path, original, sameBytes) {
    const entry = await lookup(root, path, false);
    if (!entry && !original) return null;
    if (entry && original) {
      const file = await entry.handle.getFile();
      if (file.size === original.length && sameBytes(new Uint8Array(await file.arrayBuffer()), original)) return entry;
    }
    throw new Error(path + ' changed on disk. Export a separate copy before reopening the folder.');
  }

  async function write(handle, bytes) {
    const stream = await handle.createWritable();
    try {
      await stream.write(bytes);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  }

  // Check the whole batch first. Recheck each file before touching it and
  // record only completed operations so a partial save can be retried.
  async function save(root, changes, sameBytes, completed) {
    for (const [path, change] of changes) {
      await checkFile(root, path, change.baseBytes, sameBytes);
    }
    for (const deleting of [false, true]) {
      for (const [path, change] of changes) {
        if ((change.type === 'delete') !== deleting) continue;
        const entry = await checkFile(root, path, change.baseBytes, sameBytes);
        if (deleting) {
          await entry.parent.removeEntry(entry.name);
        } else {
          const target = entry || await lookup(root, path, true);
          await write(target.handle, change.bytes);
        }
        completed.set(path, change);
      }
    }
  }

  async function newFolder(parent, name) {
    parts(name);
    if (name.includes('/')) throw new Error('Choose a valid project name.');
    for (let i = 1; i <= 1000; i++) {
      const candidate = i === 1 ? name : name + ' (' + i + ')';
      try {
        await parent.getDirectoryHandle(candidate);
      } catch (error) {
        if (error.name === 'TypeMismatchError') continue; // A file already uses this name.
        if (error.name !== 'NotFoundError') throw error;
        return parent.getDirectoryHandle(candidate, { create: true });
      }
    }
    throw new Error('Choose a different destination folder.');
  }

  async function exportFolder(parent, name, files) {
    for (const path of files.keys()) parts(path);
    const folder = await newFolder(parent, name);
    try {
      for (const [path, bytes] of files) {
        // Case-insensitive file systems can collapse distinct Git paths.
        if (await lookup(folder, path, false)) throw new Error('File name collision: ' + path);
        const { handle } = await lookup(folder, path, true);
        await write(handle, bytes);
      }
      return folder.name;
    } catch (error) {
      throw new Error('Export incomplete in ' + folder.name + '. ' + error.message);
    }
  }

  // Stored (uncompressed) ZIP entries keep the fallback offline and preserve
  // binary files byte for byte. The editor's project limit fits classic ZIP.
  function zip(name, files) {
    parts(name);
    const encoder = new TextEncoder();
    const table = Uint32Array.from({ length: 256 }, (_, value) => {
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
      return value;
    });
    const chunks = [], index = [];
    let offset = 0, indexSize = 0;
    if (files.size >= 65535) throw new Error('Too many files for a ZIP download.');
    for (const [path, bytes] of files) {
      parts(path);
      const filename = encoder.encode(name + '/' + path);
      if (filename.length > 65535) throw new Error('File path is too long: ' + path);
      let crc = 0xffffffff;
      for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
      const header = new DataView(new ArrayBuffer(30));
      header.setUint32(0, 0x04034b50, true);
      header.setUint16(4, 20, true);
      header.setUint16(6, 0x800, true); // UTF-8 names
      header.setUint16(12, 33, true); // 1980-01-01
      header.setUint32(14, crc ^ 0xffffffff, true);
      header.setUint32(18, bytes.length, true);
      header.setUint32(22, bytes.length, true);
      header.setUint16(26, filename.length, true);
      chunks.push(header, filename, bytes);

      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(header.buffer, 4));
      central.setUint32(42, offset, true);
      index.push(central, filename);
      indexSize += central.byteLength + filename.length;
      offset += header.byteLength + filename.length + bytes.length;
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.size, true);
    end.setUint16(10, files.size, true);
    end.setUint32(12, indexSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...index, end], { type: 'application/zip' });
  }

  window.TypstFolders = { read, save, exportFolder, zip };
})();
