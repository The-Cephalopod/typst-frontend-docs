'use strict';

// Test-only mirror. Download pinned dependencies once, then benchmark a frozen
// cache with a fixed response delay. No third-party assets belong in the repo.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(process.env.TYPST_CDN_CACHE_DIR || path.join(os.tmpdir(), 'typst-frontend-cdn'));
const delay = Number(process.env.TYPST_MIRROR_DELAY_MS || 0);
const frozen = process.env.TYPST_MIRROR_FROZEN === '1';
if (!Number.isFinite(delay) || delay < 0 || delay > 60000) throw new Error('TYPST_MIRROR_DELAY_MS must be between 0 and 60000.');
const pending = new Map();
const origin = 'https://cdn.jsdelivr.net/';
const prefixes = [
  'npm/@myriaddreamin/typst.ts@0.8.0-rc3/',
  'npm/@myriaddreamin/typst-ts-web-compiler@0.8.0-rc3/',
  'npm/@myriaddreamin/typst-ts-renderer@0.8.0-rc3/',
  'npm/monaco-editor@0.56.0/',
  'gh/typst/typst-assets@v0.13.1/files/fonts/',
  'gh/typst/typst-dev-assets@v0.15.0/files/fonts/',
];

function rewrite(body) { return body.replaceAll(origin, '/cdn/'); }

async function asset(name) {
  if (!/^[a-zA-Z0-9@._/+\-]+$/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..') ||
      !prefixes.some(prefix => name.startsWith(prefix))) throw new Error('Asset is outside the pinned CDN allowlist.');
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) throw new Error('Invalid mirror asset path.');
  const url = origin + name;
  const meta = file + '.meta.json';
  if (fs.existsSync(file) && fs.existsSync(meta)) {
    const record = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (record.url !== url || typeof record.contentType !== 'string' || /[\r\n]/.test(record.contentType) ||
        !Number.isInteger(record.bytes) || record.bytes !== fs.statSync(file).size) throw new Error('Invalid cached CDN asset metadata: ' + name);
    return { file, ...record };
  }
  if (frozen) throw new Error('Uncached asset requested in frozen mirror: ' + name);
  if (!pending.has(file)) {
    pending.set(file, (async () => {
      const response = await fetch(url, { redirect: 'error' });
      if (!response.ok) throw new Error('CDN download failed (' + response.status + '): ' + url);
      const body = Buffer.from(await response.arrayBuffer());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      const record = { url, contentType: response.headers.get('content-type') || 'application/octet-stream', bytes: body.length };
      fs.writeFileSync(meta, JSON.stringify(record));
      console.log('MIRROR CACHED', name, body.length);
      return { file, ...record };
    })().finally(() => pending.delete(file)));
  }
  return pending.get(file);
}

function staticAssets(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/cdn/')) return false;
  if (req.method && !['GET', 'HEAD'].includes(req.method)) { res.writeHead(405).end(); return true; }
  let name;
  try { name = decodeURIComponent(url.pathname.slice('/cdn/'.length)); }
  catch { res.writeHead(400).end('Invalid CDN asset path.'); return true; }
  asset(name).then(async record => {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const raw = fs.readFileSync(record.file);
    const textual = /(?:javascript|text|json|xml|css)/i.test(record.contentType) || /\.(?:js|mjs|css|json)$/.test(record.file);
    res.writeHead(200, {
      'Content-Type': record.contentType,
      'Cache-Control': 'no-store',
      'Timing-Allow-Origin': '*',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(req.method === 'HEAD' ? undefined : textual ? rewrite(raw.toString('utf8')) : raw);
  }).catch(error => { console.error(error.message); res.writeHead(502).end(error.message); });
  return true;
}

module.exports = { staticAssets, rewrite,
  measurementContext: { responseDelayMs: delay, frozenCache: frozen, cacheRoot: root } };
