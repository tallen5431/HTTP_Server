'use strict';

// Fast page loads over slow links: gzip, versioned (cache-forever) asset URLs,
// 304s; and Tailscale lookups that never hold up a request.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const express = require('express');
const { createAssetServer } = require('../static-assets');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

// Raw GET (fetch would unzip silently).
function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('static assets: versioned index, gzip, 304s, cache forever only for the current version', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-test-'));
  const big = `/* ${'x'.repeat(5000)} */\nconsole.log(1);\n`;
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head><link rel="stylesheet" href="style.css"><script src="app.js"></script><script src="missing.js"></script></head></html>');
  fs.writeFileSync(path.join(dir, 'app.js'), big);
  fs.writeFileSync(path.join(dir, 'style.css'), 'body{}');
  const app = express();
  app.use(createAssetServer({ root: dir }).middleware);
  app.use((req, res) => res.status(404).end('nope'));
  const port = await freePort();
  const srv = app.listen(port, '127.0.0.1');
  t.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise(r => srv.once('listening', r));

  const index = await get(port, '/', { 'Accept-Encoding': 'gzip' });
  assert.strictEqual(index.headers['content-encoding'], 'gzip');
  assert.strictEqual(index.headers['cache-control'], 'no-cache');
  const html = zlib.gunzipSync(index.body).toString();
  const v = /app\.js\?v=([0-9a-f]{12})/.exec(html);
  assert.ok(v, html);
  assert.match(html, /style\.css\?v=[0-9a-f]{12}/);
  assert.match(html, /src="missing\.js"/, 'files that do not exist are left alone');

  const versioned = await get(port, `/app.js?v=${v[1]}`, { 'Accept-Encoding': 'gzip, deflate' });
  assert.strictEqual(versioned.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.strictEqual(versioned.headers['content-encoding'], 'gzip');
  assert.match(versioned.headers['content-type'], /javascript/);
  assert.ok(versioned.body.length < big.length / 4);
  assert.strictEqual(zlib.gunzipSync(versioned.body).toString(), big);
  assert.strictEqual(versioned.headers.vary, 'Accept-Encoding');

  const plain = await get(port, '/app.js');
  assert.strictEqual(plain.headers['content-encoding'], undefined, 'no gzip unless asked');
  assert.strictEqual(plain.body.toString(), big);
  assert.strictEqual(plain.headers['cache-control'], 'no-cache', 'unversioned: always checked');
  assert.strictEqual((await get(port, '/app.js', { 'If-None-Match': plain.headers.etag })).status, 304);
  assert.strictEqual((await get(port, '/app.js?v=old', {})).headers['cache-control'], 'no-cache', 'an old version is not cached forever');

  assert.strictEqual((await get(port, '/style.css', { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined, 'tiny files are sent as they are');
  assert.strictEqual((await get(port, '/../../etc/passwd')).status, 404);
  assert.strictEqual((await get(port, '/%2e%2e/%2e%2e/etc/passwd')).status, 404);

  // An edit changes the version in index.html (and the old ETag no longer matches).
  fs.writeFileSync(path.join(dir, 'app.js'), `${big}// v2\n`);
  const html2 = (await get(port, '/', { 'If-None-Match': index.headers.etag })).body.toString();
  const v2 = /app\.js\?v=([0-9a-f]{12})/.exec(html2);
  assert.ok(v2 && v2[1] !== v[1]);
  assert.strictEqual((await get(port, '/app.js', { 'If-None-Match': plain.headers.etag })).status, 200);
});

test('a slow tailscale command never holds up requests', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slow-tailscale-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ Self: { DNSName: 'box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'] }, Peer: {} }));
  fs.writeFileSync(path.join(bin, 'tailscale'), `#!/bin/sh\nsleep 2\ncat "${path.join(dir, 'status.json')}"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'projects', 'web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'web', 'Start.sh'), '#!/bin/bash\nexec sleep 1000\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [{ id: 'web', name: 'Web', path: path.join(dir, 'projects', 'web'), env: { PORT: '18123' } }] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: 'tok',
      CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: path.join(dir, 'projects'), MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json'), MANAGER_DEVICE_SETTINGS_FILE: path.join(dir, 'ds.json'),
      MANAGER_SETTINGS_FILE: path.join(dir, 'settings.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !output.includes('Server listening'); i++) await new Promise(r => setTimeout(r, 100));

  const programs = async () => {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/programs`, { headers: { Authorization: 'Bearer tok' } });
    return { ms: Date.now() - started, urls: (await res.json())[0].urls };
  };
  const first = await programs();
  assert.ok(first.ms < 1000, `answered in ${first.ms} ms while tailscale was still busy`);
  // Once the background lookup is done, the MagicDNS name is used.
  let later;
  for (let i = 0; i < 50; i++) {
    later = await programs();
    if (later.urls.some(u => u.url.includes('box.tail.ts.net'))) break;
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(later.urls.some(u => u.url === 'http://box.tail.ts.net:18123'), JSON.stringify(later.urls));
  assert.ok(later.ms < 1000);
});

test('status pages get a "still here" message they can see, so a dead connection is noticed', async (t) => {
  const WebSocket = require('ws');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-ping-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: 'tok', MANAGER_WS_PING_MS: '300',
      CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: dir, MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json'), MANAGER_DEVICE_SETTINGS_FILE: path.join(dir, 'ds.json'),
      MANAGER_SETTINGS_FILE: path.join(dir, 'settings.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !output.includes('Server listening'); i++) await new Promise(r => setTimeout(r, 100));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, ['manager', `bearer.${Buffer.from('tok').toString('base64url')}`]);
  const types = [];
  ws.on('message', (m) => types.push(JSON.parse(m).type));
  await new Promise(r => setTimeout(r, 1000));
  ws.close();
  assert.strictEqual(types[0], 'status');
  assert.ok(types.filter(x => x === 'ping').length >= 2, JSON.stringify(types));
});
