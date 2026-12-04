'use strict';

// Serves the web page's own files (public/) quickly over slow links, such as
// a phone on Tailscale relayed through a DERP server:
//
//   - gzip: the scripts and styles shrink to about a quarter (built-in zlib,
//     compressed once per file version and kept in memory);
//   - index.html refers to each script and stylesheet with its content hash
//     (app.js?v=1a2b3c...), and those versioned URLs may be cached for good.
//     A repeat visit then costs one small check of index.html instead of one
//     round trip per file; after an update the hashes change, so the browser
//     fetches exactly the files that changed.
//
// Anything it doesn't recognize is passed on (express.static still runs
// after it for the rest).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.txt', '.map']);
const MIN_GZIP_BYTES = 1024;
const FOREVER = 'public, max-age=31536000, immutable';
// Files index.html may refer to by a relative name; these get versioned.
const VERSIONED_REF = /(\s(?:src|href)=")([A-Za-z0-9_.-]+\.(?:js|css|svg|png|webmanifest))(")/g;

function createAssetServer({ root }) {
  const rootDir = path.resolve(root);
  const cache = new Map(); // absolute path -> asset
  let indexCache = null;

  // The file's bytes, hash and gzip, reloaded only when it changes on disk.
  function load(file) {
    let st;
    try { st = fs.statSync(file); } catch (_) { return null; }
    if (!st.isFile()) return null;
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    const body = fs.readFileSync(file);
    const hash = crypto.createHash('sha1').update(body).digest('hex').slice(0, 12);
    const ext = path.extname(file).toLowerCase();
    const gz = COMPRESSIBLE.has(ext) && body.length >= MIN_GZIP_BYTES ? zlib.gzipSync(body, { level: 9 }) : null;
    const asset = { mtimeMs: st.mtimeMs, size: st.size, body, hash, ext, gz: gz && gz.length < body.length ? gz : null };
    cache.set(file, asset);
    return asset;
  }

  // index.html with ?v=<hash> on every local script, stylesheet and icon.
  function loadIndex() {
    const raw = load(path.join(rootDir, 'index.html'));
    if (!raw) return null;
    const refs = [];
    const html = raw.body.toString('utf8').replace(VERSIONED_REF, (all, pre, name, post) => {
      const asset = load(path.join(rootDir, name));
      if (!asset) return all;
      refs.push(`${name}:${asset.hash}`);
      return `${pre}${name}?v=${asset.hash}${post}`;
    });
    const key = `${raw.hash}|${refs.join(',')}`;
    if (indexCache && indexCache.key === key) return indexCache.asset;
    const body = Buffer.from(html, 'utf8');
    const gz = zlib.gzipSync(body, { level: 9 });
    const asset = {
      body, ext: '.html', gz: gz.length < body.length ? gz : null,
      hash: crypto.createHash('sha1').update(body).digest('hex').slice(0, 12)
    };
    indexCache = { key, asset };
    return asset;
  }

  // Sends one loaded asset: 304 when the browser has it, gzip when accepted.
  function send(req, res, asset, { cacheControl }) {
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const useGzip = Boolean(asset.gz && acceptsGzip);
    // A different ETag per encoding: the two bodies are different bytes.
    const etag = `"${asset.hash}${useGzip ? '-gz' : ''}"`;
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', etag);
    res.type(asset.ext);
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && inm.split(',').some(t => t.trim().replace(/^W\//, '') === etag)) {
      return res.status(304).end();
    }
    const body = useGzip ? asset.gz : asset.body;
    if (useGzip) res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', body.length);
    if (req.method === 'HEAD') return res.end();
    return res.end(body);
  }

  // Middleware for public/.
  function middleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let rel;
    try { rel = decodeURIComponent(req.path); } catch (_) { return next(); }
    if (rel === '/' || rel === '/index.html') {
      const index = loadIndex();
      if (!index) return next();
      // Always checked with the server (cheap: a 304), so updates show at once.
      return send(req, res, index, { cacheControl: 'no-cache' });
    }
    if (rel.includes('\0')) return next();
    const file = path.resolve(rootDir, `.${rel}`);
    if (!file.startsWith(rootDir + path.sep)) return next();
    const asset = load(file);
    if (!asset) return next();
    const versioned = req.query && req.query.v === asset.hash;
    return send(req, res, asset, { cacheControl: versioned ? FOREVER : 'no-cache' });
  }

  // For files outside public/ (the terminal's xterm.js): gzip and 304s.
  function sendFile(req, res, file) {
    const asset = load(file);
    if (!asset) return res.status(404).end();
    return send(req, res, asset, { cacheControl: 'no-cache' });
  }

  return { middleware, sendFile };
}

module.exports = { createAssetServer };
