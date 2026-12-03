'use strict';

// config.json safety: saves are atomic (no temp files left, valid JSON), and a
// manager whose config.json was left broken starts from the newest good backup
// instead of refusing to start.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const TOKEN = 'config-test-token';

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

async function startManager(dir) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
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
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`manager did not start:\n${output}`)), 10000);
    const check = setInterval(() => {
      if (output.includes('Server listening')) { clearTimeout(timer); clearInterval(check); resolve(); }
    }, 50);
    child.on('exit', () => { clearTimeout(timer); clearInterval(check); reject(new Error(`manager exited:\n${output}`)); });
  });
  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  };
  return { api, output: () => output, stop: () => child.kill('SIGKILL') };
}

function makeProject(dir, id) {
  const p = path.join(dir, 'projects', id);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'Start.sh'), '#!/bin/bash\nsleep 1000\n', { mode: 0o755 });
  return { id, name: id, path: p, env: {} };
}

test('a broken config.json falls back to the newest good backup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const older = { programs: [makeProject(dir, 'old-app')] };
  const newer = { programs: [makeProject(dir, 'old-app'), makeProject(dir, 'new-app')] };
  fs.writeFileSync(path.join(dir, 'config.json.backup.1000'), JSON.stringify(older));
  fs.writeFileSync(path.join(dir, 'config.json.backup.2000'), JSON.stringify(newer));
  fs.writeFileSync(path.join(dir, 'config.json.backup.3000'), '{ "programs": [ truncated');
  fs.writeFileSync(path.join(dir, 'config.json'), '{ "programs": [ {"id": "half-writ');

  const manager = await startManager(dir);
  t.after(manager.stop);
  const ids = (await manager.api('GET', '/api/programs')).map(p => p.id);
  assert.deepStrictEqual(ids, ['old-app', 'new-app'], 'newest backup that parses (3000 is broken too)');
  assert.match(manager.output(), /unreadable; running from the backup config\.json\.backup\.2000/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), '{ "programs": [ {"id": "half-writ',
    'the broken file is left alone for the user');
});

test('saving config is atomic: valid JSON, no temp files left behind', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [makeProject(dir, 'app')] }));

  const manager = await startManager(dir);
  t.after(manager.stop);
  for (const on of [true, false, true]) {
    const res = await manager.api('PUT', '/api/programs/app', { autostart: on, restartOnCrash: !on });
    assert.strictEqual(res.success, true);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.strictEqual(saved.programs[0].autostart, true);
  assert.strictEqual(saved.programs[0].restartOnCrash, false);
  assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), []);
});

test('pin and note: saved, validated, shown in status, kept through rediscovery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [makeProject(dir, 'app')] }));
  const manager = await startManager(dir);
  t.after(manager.stop);

  assert.strictEqual((await manager.api('PUT', '/api/programs/app', { pinned: true, note: '  Minecraft, port 25565 ' })).success, true);
  let status = (await manager.api('GET', '/api/programs'))[0];
  assert.strictEqual(status.pinned, true);
  assert.strictEqual(status.note, 'Minecraft, port 25565');
  const tooLong = await manager.api('PUT', '/api/programs/app', { note: 'x'.repeat(201) });
  assert.strictEqual(tooLong.success, false);
  assert.match(tooLong.error, /under 200/);
  await manager.api('PUT', '/api/programs/app', { pinned: false, note: '' });
  status = (await manager.api('GET', '/api/programs'))[0];
  assert.deepStrictEqual([status.pinned, status.note], [false, '']);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).programs[0];
  assert.ok(!('pinned' in saved) && !('note' in saved), 'cleared fields are removed, not stored empty');

  const { mergeExistingProgramOverrides } = require('../server.js');
  const fresh = { id: 'app', name: 'app', path: '/x', env: {} };
  mergeExistingProgramOverrides(fresh, { pinned: true, note: 'keep me', healthPath: '/health' });
  assert.deepStrictEqual([fresh.pinned, fresh.note, fresh.healthPath], [true, 'keep me', '/health']);
});

test('saving keeps config.json permissions; a rejected edit changes nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = makeProject(dir, 'app');
  app.env = { SECRET: 'x' };
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ programs: [app] }));
  fs.chmodSync(file, 0o600);
  const manager = await startManager(dir);
  t.after(manager.stop);

  await manager.api('PUT', '/api/programs/app', { pinned: true });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'owner-only stays owner-only');
  fs.chmodSync(file, 0o644);
  await manager.api('PUT', '/api/programs/app', { pinned: false });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644, 'and a readable file stays readable');

  const rejected = await manager.api('PUT', '/api/programs/app', { name: 'Renamed', env: {}, healthPath: 'no-slash' });
  assert.strictEqual(rejected.success, false);
  const cfg = await manager.api('GET', '/api/config');
  assert.strictEqual(cfg.programs[0].name, 'app', 'nothing from the rejected edit is visible');
  assert.deepStrictEqual(cfg.programs[0].env, { SECRET: 'x' });
  await manager.api('PUT', '/api/programs/app', { note: 'unrelated' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).programs[0];
  assert.deepStrictEqual([saved.name, saved.env, saved.note], ['app', { SECRET: 'x' }, 'unrelated'], 'nor saved later');
});
