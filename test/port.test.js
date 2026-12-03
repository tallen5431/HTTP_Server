'use strict';

// Port-in-use check: a program whose PORT is already taken isn't started (it
// would only crash with EADDRINUSE); the error names what holds the port.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const { findPortListener, listeningInodes, processGroupFromStat } = require('../port-check');

const HAS_PROC = fs.existsSync('/proc/net/tcp');

test('listeningInodes: picks LISTEN sockets on the port only', () => {
  const table = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1',
    '   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1',
    '   2: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 33333 1', // established
    '   3: 0100007F:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1'  // other port
  ].join('\n');
  assert.deepStrictEqual(listeningInodes(table, 8080), ['11111', '22222']);
  assert.deepStrictEqual(listeningInodes(table, 9999), []);
});

test('processGroupFromStat: copes with spaces and parentheses in the name', () => {
  assert.strictEqual(processGroupFromStat('4321 (my (odd) app) S 1 4300 4300 0 -1'), 4300);
  assert.strictEqual(processGroupFromStat(''), null);
});

test('findPortListener: finds this process listening, nothing on a free port', { skip: !HAS_PROC }, async () => {
  const srv = http.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const holder = findPortListener(port);
  assert.strictEqual(holder.pid, process.pid);
  assert.strictEqual(holder.command, 'node');
  await new Promise(r => srv.close(r));
  assert.strictEqual(findPortListener(port), null);
  assert.strictEqual(findPortListener('not a port'), null);
});

test('isPortListening: any address counts, cheap table read only', { skip: !HAS_PROC }, async () => {
  const { isPortListening } = require('../port-check');
  const srv = http.createServer();
  await new Promise(r => srv.listen(0, '0.0.0.0', r));
  const { port } = srv.address();
  assert.strictEqual(isPortListening(port), true);
  await new Promise(r => srv.close(r));
  assert.strictEqual(isPortListening(port), false);
  assert.strictEqual(isPortListening(0), false);
});

// ---------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------
const TOKEN = 'port-test-token';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

test('port-in-use check: end to end', { skip: !HAS_PROC }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-port-test-'));
  const [webPort, heldPort, crashPort, managerPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const serve = 'exec node -e "require(\'http\').createServer().listen(process.env.PORT, \'127.0.0.1\')"';
  const scripts = {
    web: [serve, webPort],
    'web-twin': [serve, webPort],
    outsider: [serve, heldPort],
    'auto-busy': [serve, heldPort],
    'crash-busy': ['exit 3', crashPort],
    noport: ['exec sleep 1000', null]
  };
  const programs = Object.entries(scripts).map(([id, [body, port]]) => {
    fs.mkdirSync(path.join(dir, 'projects', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects', id, 'Start.sh'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return {
      id, name: id, path: path.join(dir, 'projects', id),
      env: port ? { PORT: String(port) } : {},
      autostart: id === 'auto-busy',
      restartOnCrash: id === 'crash-busy'
    };
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs }));

  // Something outside the manager holds heldPort from before it starts.
  const outsiderHolder = await listen(heldPort);

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(managerPort),
      MANAGER_HOST: '127.0.0.1',
      MANAGER_API_TOKEN: TOKEN,
      CONFIG_FILE: path.join(dir, 'config.json'),
      PROJECTS_DIR: path.join(dir, 'projects'),
      MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'quick-commands.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  let crashHolder = null;
  t.after(() => {
    child.kill('SIGINT');
    outsiderHolder.close();
    if (crashHolder) crashHolder.close();
    setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500);
  });
  await waitFor(() => output.includes('Server listening'), 10000, 'the manager');

  const api = async (method, p) => {
    const res = await fetch(`http://127.0.0.1:${managerPort}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
    return { status: res.status, body: await res.json() };
  };
  const status = async (id) => (await api('GET', '/api/programs')).body.find(p => p.id === id);

  await t.test('autostart skips a program whose port is taken, and says why', async () => {
    await waitFor(() => /auto-busy \(auto-busy\) failed to start: Port \d+ is already in use/.test(output), 5000, 'autostart message');
    assert.strictEqual((await status('auto-busy')).status, 'stopped');
  });

  await t.test('a port held outside the manager is named with its PID', async () => {
    const res = await api('POST', '/api/programs/outsider/start');
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error,
      `Port ${heldPort} is already in use by node (PID ${process.pid}). Stop that, or change this program's PORT.`);
    assert.strictEqual((await status('outsider')).status, 'stopped');
  });

  await t.test('a port held by another managed program names that program', async () => {
    assert.strictEqual((await api('POST', '/api/programs/web/start')).status, 200);
    await waitFor(() => findPortListener(webPort), 5000, 'web to listen');
    const res = await api('POST', '/api/programs/web-twin/start');
    assert.strictEqual(res.status, 409);
    assert.match(res.body.error, new RegExp(`^Port ${webPort} is already in use by your program "web"\\.`));
  });

  await t.test('Restart still works (its own port is freed first)', async () => {
    const before = (await status('web')).pid;
    const res = await api('POST', '/api/programs/web/restart');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const after = await waitFor(async () => { const s = await status('web'); return s.pid && s.pid !== before && s; }, 8000, 'new pid');
    assert.strictEqual(after.status, 'running');
  });

  await t.test('starting a running program still says "already running"', async () => {
    const res = await api('POST', '/api/programs/web/start');
    assert.match(res.body.error, /already running/);
  });

  await t.test('programs without a PORT start as before', async () => {
    assert.strictEqual((await api('POST', '/api/programs/noport/start')).status, 200);
  });

  await t.test('a crash restart that finds its port taken counts as another crash', async () => {
    assert.strictEqual((await api('POST', '/api/programs/crash-busy/start')).status, 200);
    await waitFor(async () => (await status('crash-busy')).restart, 5000, 'the crash');
    crashHolder = await listen(crashPort); // taken before the 2s restart fires
    const s = await waitFor(async () => {
      const r = (await status('crash-busy')).restart;
      return r && r.attempt === 2 && r;
    }, 6000, 'attempt 2');
    assert.strictEqual(s.pending, true);
    const log = fs.readFileSync(path.join(dir, 'logs', 'crash-busy.log'), 'utf8');
    assert.match(log, new RegExp(`Automatic restart failed: Port ${crashPort} is already in use by node \\(PID ${process.pid}\\)`));
    await api('POST', '/api/programs/crash-busy/stop');
  });
});

// ---------------------------------------------------------------------------
// Optional web health check (program.healthPath)
// ---------------------------------------------------------------------------
test('health path: only paths on the program itself', () => {
  const { isValidHealthPath } = require('../server.js');
  for (const ok of ['/', '/health', '/api/status?full=1']) assert.ok(isValidHealthPath(ok), ok);
  for (const bad of ['health', 'http://x/health', '//evil.example/x', '/a b', '', '/' + 'x'.repeat(300), null]) {
    assert.ok(!isValidHealthPath(bad), String(bad));
  }
});

test('health check result handling: unhealthy after 3 failures in a row, notify once, all-clear', () => {
  const { nextHttpHealth } = require('../server.js');
  let state = { healthy: null, failures: 0 };
  const step = (result) => { const r = nextHttpHealth(state, result); state = r.next; return r.event; };
  assert.strictEqual(step({ status: 200 }), null);
  assert.strictEqual(state.healthy, true);
  assert.strictEqual(step({ status: 500 }), null);
  assert.strictEqual(step({ error: 'connection refused' }), null);
  assert.strictEqual(state.healthy, true, 'two failures: still healthy');
  assert.strictEqual(step({ status: 503 }), 'failing');
  assert.deepStrictEqual([state.healthy, state.failures, state.detail], [false, 3, 'HTTP 503']);
  assert.strictEqual(step({ status: 503 }), null, 'not repeated');
  assert.strictEqual(step({ status: 302 }), 'recovered', 'a redirect counts as healthy');
  assert.strictEqual(state.failures, 0);
});

test('checkHealthPath: real requests, status or a readable error', async () => {
  const { checkHealthPath } = require('../server.js');
  const srv = http.createServer((req, res) => { res.statusCode = req.url === '/health' ? 204 : 500; res.end(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  assert.deepStrictEqual(await checkHealthPath(port, '/health'), { status: 204 });
  assert.deepStrictEqual(await checkHealthPath(port, '/other'), { status: 500 });
  await new Promise(r => srv.close(r));
  const refused = await checkHealthPath(port, '/health');
  assert.match(refused.error, /refused|ECONN|EHOST/);
});
