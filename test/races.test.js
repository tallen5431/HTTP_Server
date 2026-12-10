'use strict';

// Races around restart-on-crash, Restart Manager and restore. The window in
// which an automatic restart is under way is normally ~300 ms; holding the
// program's port makes the restart wait for it (up to 3 s), so the tests can
// act inside that window reliably.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const TOKEN = 'races-test-token';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function pgrepCount(pattern) {
  try { return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch (_) { return 0; }
}

// programs: [{ id, script, env?, restartOnCrash? }]
async function startManager(programs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-races-test-'));
  const projects = path.join(dir, 'projects');
  const config = { programs: programs.map(p => {
    fs.mkdirSync(path.join(projects, p.id), { recursive: true });
    fs.writeFileSync(path.join(projects, p.id, 'Start.sh'), `#!/bin/bash\n${p.script}\n`, { mode: 0o755 });
    return { id: p.id, name: p.id, path: path.join(projects, p.id), env: p.env || {}, restartOnCrash: Boolean(p.restartOnCrash) };
  }) };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const received = [];
  const ntfy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { received.push(JSON.parse(body || '{}')); res.end('{}'); });
  });
  const ntfyPort = await freePort();
  await new Promise(r => ntfy.listen(ntfyPort, '127.0.0.1', r));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: TOKEN,
      CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: projects, MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json'), MANAGER_DEVICE_SETTINGS_FILE: path.join(dir, 'ds.json'),
      MANAGER_SETTINGS_FILE: path.join(dir, 'settings.json'), MANAGER_BACKUP_DIR: path.join(dir, 'backups'),
      MANAGER_NTFY_URL: `http://127.0.0.1:${ntfyPort}/t`, INVOCATION_ID: 'test'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  await waitFor(() => output.includes('Server listening'), 10000, 'the manager');
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const status = async (id) => (await api('GET', '/api/programs')).body.find(p => p.id === id);
  const runs = (id) => { try { return (fs.readFileSync(path.join(dir, 'logs', `${id}.log`), 'utf8').match(/--- started /g) || []).length; } catch (_) { return 0; } };
  return {
    dir, projects, api, status, runs, received, child, output: () => output,
    stop: () => { if (child.exitCode === null) child.kill('SIGKILL'); ntfy.close(); setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500); }
  };
}

// Crashes on its first run (exit 3), then stays up. The PORT makes a crash
// restart wait while the test holds that port.
// `seconds` makes its `sleep` findable with pgrep (a shell comment wouldn't be).
async function flakyProgram(tag, seconds = 1001) {
  const port = await freePort();
  const mark = path.join(os.tmpdir(), `races-${tag}-${process.pid}-${port}`);
  return {
    port, mark,
    def: { id: 'flaky', restartOnCrash: true, env: { PORT: String(port) },
      script: `if [ ! -f "${mark}" ]; then touch "${mark}"; exit 3; fi\nexec sleep ${seconds}` }
  };
}

// Crash, take the port, and wait until the restart is under way (inMs 0).
async function crashIntoInFlightRestart(m, flaky) {
  await m.api('POST', '/api/programs/flaky/start');
  await waitFor(async () => (await m.status('flaky')).restart, 5000, 'the crash');
  const holder = await listen(flaky.port);
  await waitFor(async () => { const r = (await m.status('flaky')).restart; return r && r.inMs === 0; }, 5000, 'the restart to start');
  return holder;
}

test('Stop while an automatic restart is under way cancels it', async (t) => {
  const flaky = await flakyProgram('stop');
  const m = await startManager([flaky.def]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  const holder = await crashIntoInFlightRestart(m, flaky);
  const res = await m.api('POST', '/api/programs/flaky/stop');
  assert.strictEqual(res.body.data.status, 'restart cancelled');
  holder.close();
  await sleep(3500);
  const s = await m.status('flaky');
  assert.deepStrictEqual([s.status, s.restart, m.runs('flaky')], ['stopped', null, 1], 'nothing came back');
});

test('a manual Start during an automatic restart wins, with no false crash alert', async (t) => {
  const flaky = await flakyProgram('manual');
  const m = await startManager([flaky.def]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  const holder = await crashIntoInFlightRestart(m, flaky);
  await new Promise(r => holder.close(r));
  const res = await m.api('POST', '/api/programs/flaky/start');
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  await sleep(3500);
  const s = await m.status('flaky');
  assert.strictEqual(s.status, 'running');
  assert.strictEqual(s.restart, null);
  assert.strictEqual(m.received.filter(n => n.title === 'flaky crashed').length, 1, 'only the real crash was reported');
  assert.doesNotMatch(fs.readFileSync(path.join(m.dir, 'logs', 'flaky.log'), 'utf8'), /Automatic restart failed/);
  await m.api('POST', '/api/programs/flaky/stop');
});

test('Restart Manager during an automatic restart leaves nothing running', async (t) => {
  const flaky = await flakyProgram('shutdown', 1011);
  const m = await startManager([flaky.def]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  const holder = await crashIntoInFlightRestart(m, flaky);
  await m.api('POST', '/api/restart-manager');
  holder.close();
  await waitFor(() => m.child.exitCode !== null, 15000, 'the manager to exit');
  await sleep(3500); // past the restart's port wait
  assert.strictEqual(pgrepCount('sleep 1011'), 0, 'no orphaned program');
});

test('deleting a program clears its pending restart; re-adding it starts clean', async (t) => {
  const flaky = await flakyProgram('delete');
  const m = await startManager([flaky.def]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  await m.api('POST', '/api/programs/flaky/start');
  await waitFor(async () => (await m.status('flaky')).restart, 5000, 'the crash');
  assert.strictEqual((await m.api('DELETE', '/api/programs/flaky')).status, 200);
  const readd = await m.api('POST', '/api/programs', { ...flaky.def, path: path.join(m.projects, 'flaky'), name: 'flaky' });
  assert.strictEqual(readd.status, 200, JSON.stringify(readd.body));
  const s = await m.status('flaky');
  assert.strictEqual(s.restart, null);
  await sleep(2500);
  assert.strictEqual(m.runs('flaky'), 1, 'the old restart never fired');
});

test('restore stops running programs that the backup does not have', async (t) => {
  const m = await startManager([{ id: 'keeper', script: 'exec sleep 1012' }, { id: 'dropped', script: 'exec sleep 1013' }]);
  t.after(() => m.stop());
  await m.api('POST', '/api/programs/dropped/start');
  await waitFor(() => pgrepCount('sleep 1013') === 1, 5000, 'dropped to run');
  const backup = (await m.api('GET', '/api/backup')).body;
  backup.config.programs = backup.config.programs.filter(p => p.id === 'keeper');
  const res = await m.api('POST', '/api/backup/restore', backup);
  assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  assert.strictEqual(pgrepCount('sleep 1013'), 0, 'stopped before the list was swapped');
});

test('Restart Manager waits for a slow program to exit before the manager does', async (t) => {
  const marker = path.join(os.tmpdir(), `races-slow-${process.pid}-${Date.now()}`);
  const m = await startManager([{ id: 'slow', script: `trap 'sleep 3; touch "${marker}"; exit 0' TERM\nwhile true; do sleep 0.2; done` }]);
  t.after(() => { m.stop(); fs.rmSync(marker, { force: true }); });
  await m.api('POST', '/api/programs/slow/start');
  await sleep(500);
  await m.api('POST', '/api/restart-manager');
  await waitFor(() => m.child.exitCode !== null, 15000, 'the manager to exit');
  assert.ok(fs.existsSync(marker), 'the program had finished stopping when the manager exited');
  assert.strictEqual(m.child.exitCode, 75);
});

test('during a restore, Restart Manager, Update and program starts are refused', async (t) => {
  const m = await startManager([
    { id: 'slowstop', script: "trap 'sleep 3; exit 0' TERM\nwhile true; do sleep 0.2; done" },
    { id: 'other', script: 'exec sleep 1031' }
  ]);
  t.after(() => m.stop());
  await m.api('POST', '/api/programs/slowstop/start');
  await sleep(500);
  const backup = (await m.api('GET', '/api/backup')).body;
  backup.config.programs = backup.config.programs.filter(p => p.id === 'other');
  const restoring = m.api('POST', '/api/backup/restore', backup); // waits ~3 s for slowstop
  await sleep(500);
  const restart = await m.api('POST', '/api/restart-manager');
  assert.strictEqual(restart.status, 409);
  assert.match(restart.body.error, /restored/);
  assert.strictEqual((await m.api('POST', '/api/manager/update')).status, 409);
  const start = await m.api('POST', '/api/programs/other/start');
  assert.notStrictEqual(start.status, 200, 'no start while the program list is being replaced');
  assert.strictEqual(pgrepCount('sleep 1031'), 0);
  assert.strictEqual((await restoring).status, 200);
  assert.strictEqual(m.child.exitCode, null, 'the manager is still running');
  assert.strictEqual((await m.api('POST', '/api/programs/other/start')).status, 200, 'starts work again afterwards');
  await m.api('POST', '/api/programs/other/stop');
});

test('Restart Manager also stops what Start.sh left running after bash exits', async (t) => {
  // Start.sh starts its app without `exec`, and the app ignores SIGTERM:
  // bash exits at once, the app keeps the process group (and its port) alive.
  const m = await startManager([{ id: 'stubborn', script: "(trap '' TERM; exec sleep 1032) &\nwait" }]);
  t.after(() => m.stop());
  await m.api('POST', '/api/programs/stubborn/start');
  await waitFor(() => pgrepCount('sleep 1032') === 1, 5000, 'the app to run');
  await m.api('POST', '/api/restart-manager');
  await waitFor(() => m.child.exitCode !== null, 20000, 'the manager to exit');
  assert.strictEqual(pgrepCount('sleep 1032'), 0, 'the app was killed before the manager exited');
});

test('a crashed program that a restore drops forgets its crash state', async (t) => {
  const flaky = await flakyProgram('restore-drop');
  const m = await startManager([flaky.def, { id: 'keeper', script: 'exec sleep 1033' }]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  await m.api('POST', '/api/programs/flaky/start');
  await waitFor(async () => (await m.status('flaky')).restart, 5000, 'the crash');
  const backup = (await m.api('GET', '/api/backup')).body;
  backup.config.programs = backup.config.programs.filter(p => p.id === 'keeper');
  assert.strictEqual((await m.api('POST', '/api/backup/restore', backup)).status, 200);
  await sleep(3000); // past the first restart delay
  assert.strictEqual(m.runs('flaky'), 1, 'the pending restart never fired');
});

test('Stop force-kills an app that Start.sh left behind and that ignores SIGTERM', async (t) => {
  const m = await startManager([{ id: 'stubborn', script: "(trap '' TERM; exec sleep 1034) &\nwait" }]);
  t.after(() => { m.stop(); try { execFileSync('pkill', ['-9', '-f', 'sleep 1034']); } catch (_) { /* none */ } });
  await m.api('POST', '/api/programs/stubborn/start');
  await waitFor(() => pgrepCount('sleep 1034') === 1, 5000, 'the app to run');
  await m.api('POST', '/api/programs/stubborn/stop');
  await waitFor(() => pgrepCount('sleep 1034') === 0, 15000, 'the app to be killed');
});

test('a crash restart due during a restore happens once the restore is done', async (t) => {
  const flaky = await flakyProgram('restore-keep', 1035);
  const m = await startManager([flaky.def, { id: 'slowstop', script: "trap 'sleep 4; exit 0' TERM\nwhile true; do sleep 0.2; done" }]);
  t.after(() => { m.stop(); fs.rmSync(flaky.mark, { force: true }); });
  await m.api('POST', '/api/programs/slowstop/start');
  await sleep(300);
  const backup = (await m.api('GET', '/api/backup')).body;
  backup.config.programs = backup.config.programs.filter(p => p.id === 'flaky');
  await m.api('POST', '/api/programs/flaky/start');
  await waitFor(async () => (await m.status('flaky')).restart, 5000, 'the crash'); // restart in 2 s
  const restoring = m.api('POST', '/api/backup/restore', backup); // ~4 s
  assert.strictEqual((await restoring).status, 200);
  await waitFor(async () => (await m.status('flaky')).status === 'running', 8000, 'the delayed restart');
  assert.strictEqual(m.runs('flaky'), 2);
  await m.api('POST', '/api/programs/flaky/stop');
});

test('systemctl stop/restart (SIGTERM) stops the programs before the manager exits', async (t) => {
  const m = await startManager([
    { id: 'plain', script: 'exec sleep 1041' },
    { id: 'stubborn', script: "(trap '' TERM; exec sleep 1042) &\nwait" }
  ]);
  t.after(() => { m.stop(); try { execFileSync('pkill', ['-9', '-f', 'sleep 104[12]']); } catch (_) { /* none */ } });
  await m.api('POST', '/api/programs/plain/start');
  await m.api('POST', '/api/programs/stubborn/start');
  await waitFor(() => pgrepCount('sleep 1041') === 1 && pgrepCount('sleep 1042') === 1, 5000, 'both to run');
  m.child.kill('SIGTERM');
  await waitFor(() => m.child.exitCode !== null, 15000, 'the manager to exit');
  assert.strictEqual(m.child.exitCode, 0);
  assert.strictEqual(pgrepCount('sleep 1041'), 0, 'no orphaned program');
  assert.strictEqual(pgrepCount('sleep 1042'), 0, 'not even one that ignores SIGTERM');
});
