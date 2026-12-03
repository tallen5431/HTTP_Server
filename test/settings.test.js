'use strict';

// Settings page (settings.js + /api/settings) and backup / restore.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const settingsStore = require('../settings');

test('settings store: validates, saves owner-only, clears back to the env value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-store-'));
  const file = path.join(dir, 'settings.json');
  try {
    assert.throws(() => settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.sh/' }), /needs a topic/);
    assert.throws(() => settingsStore.updateNotificationSettings(file, { discordWebhook: 'discord.com/x' }), /https/);
    assert.throws(() => settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.sh/ok', ntfyToken: 'a b' }), /spaces/);
    assert.deepStrictEqual(settingsStore.loadSettings(file), { notifications: {} }, 'a rejected save writes nothing');

    const env = { MANAGER_NTFY_URL: 'https://ntfy.sh/from-env', MANAGER_DISCORD_WEBHOOK: 'https://discord.example/hook' };
    settingsStore.updateNotificationSettings(file, { ntfyUrl: ' https://ntfy.sh/topic1 ', ntfyToken: 'tk_secret' }, env);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    let s = settingsStore.loadSettings(file);
    assert.deepStrictEqual(s.notifications, { ntfyUrl: 'https://ntfy.sh/topic1', ntfyToken: 'tk_secret', ntfyTokenHost: 'ntfy.sh' });

    let eff = settingsStore.effectiveNotificationConfig(s, env);
    assert.deepStrictEqual(eff.sources, { ntfyUrl: 'settings', ntfyToken: 'settings', discordWebhook: 'env' });
    assert.strictEqual(eff.config.ntfyUrl, 'https://ntfy.sh/topic1');

    settingsStore.updateNotificationSettings(file, { ntfyUrl: '' }, env); // token untouched (undefined); same server
    s = settingsStore.loadSettings(file);
    eff = settingsStore.effectiveNotificationConfig(s, env);
    assert.strictEqual(eff.config.ntfyUrl, 'https://ntfy.sh/from-env');
    assert.strictEqual(eff.config.ntfyToken, 'tk_secret');
    assert.strictEqual(settingsStore.hint('tk_secret'), '…cret');
    assert.strictEqual(settingsStore.hint(''), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------
const TOKEN = 'settings-test-token';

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

// A stand-in notification server that records requests and answers `status`.
async function recorder(status = 200) {
  const received = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { received.push({ path: req.url, body: JSON.parse(body || '{}') }); res.statusCode = status; res.end('{}'); });
  });
  const port = await freePort();
  await new Promise(r => srv.listen(port, '127.0.0.1', r));
  return { port, received, close: () => srv.close() };
}

test('settings page and backup: end to end', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-settings-test-'));
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(path.join(projects, 'app'), { recursive: true });
  fs.writeFileSync(path.join(projects, 'app', 'Start.sh'), '#!/bin/bash\nsleep 1000\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [{ id: 'app', name: 'App', path: path.join(projects, 'app'), env: {} }] }));
  const envNtfy = await recorder();
  const uiNtfy = await recorder();
  const brokenDiscord = await recorder(500);
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: TOKEN,
      CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: projects,
      MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'quick-commands.json'),
      MANAGER_DEVICE_SETTINGS_FILE: path.join(dir, 'device-settings.json'),
      MANAGER_SETTINGS_FILE: path.join(dir, 'settings.json'),
      MANAGER_BACKUP_DIR: path.join(dir, 'backups'),
      MANAGER_NTFY_URL: `http://127.0.0.1:${envNtfy.port}/env-topic`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  t.after(() => {
    child.kill('SIGKILL');
    [envNtfy, uiNtfy, brokenDiscord].forEach(r => r.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !output.includes('Server listening'); i++) await new Promise(r => setTimeout(r, 100));

  const api = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };

  await t.test('shows where each value comes from, never the secrets', async () => {
    const { body } = await api('GET', '/api/settings');
    assert.deepStrictEqual(body.notifications.channels, ['ntfy']);
    assert.strictEqual(body.notifications.sources.ntfyUrl, 'env');
    assert.strictEqual(body.notifications.ntfyTokenHint, null);
    assert.strictEqual(body.about.node, process.version);
  });

  await t.test('saving from the UI overrides the env and takes effect at once', async () => {
    const bad = await api('PUT', '/api/settings/notifications', { ntfyUrl: 'nope' });
    assert.strictEqual(bad.status, 400);
    const ok = await api('PUT', '/api/settings/notifications', {
      ntfyUrl: `http://127.0.0.1:${uiNtfy.port}/ui-topic`, ntfyToken: 'tk_abcdef', discordWebhook: `http://127.0.0.1:${brokenDiscord.port}/hook`
    });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(ok.body.notifications.sources, { ntfyUrl: 'settings', ntfyToken: 'settings', discordWebhook: 'settings' });
    assert.strictEqual(ok.body.notifications.ntfyTokenHint, '…cdef');
    assert.ok(!JSON.stringify(ok.body).includes('tk_abcdef'), 'the token itself is never sent back');
  });

  await t.test('Send test reports each channel', async () => {
    const res = await api('POST', '/api/settings/notifications/test');
    assert.strictEqual(res.body.success, false);
    assert.deepStrictEqual(res.body.results, [{ channel: 'ntfy', ok: true }, { channel: 'Discord', ok: false, error: 'HTTP 500' }]);
    assert.strictEqual(uiNtfy.received.at(-1).body.title, 'Test from Server Manager');
    assert.strictEqual(uiNtfy.received.at(-1).body.topic, 'ui-topic');
    assert.ok(!envNtfy.received.some(m => m.body.title === 'Test from Server Manager'), 'env topic overridden');
  });

  let backup;
  await t.test('backup has everything set up in the UI', async () => {
    await api('PUT', '/api/quick-commands/nPi', { commands: [{ label: 'Up', command: 'uptime' }] });
    const res = await fetch(`http://127.0.0.1:${port}/api/backup`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.match(res.headers.get('content-disposition'), /attachment; filename="server-manager-backup-\d{4}-\d{2}-\d{2}\.json"/);
    backup = await res.json();
    assert.strictEqual(backup.kind, 'http-server-manager-backup');
    assert.deepStrictEqual(backup.config.programs.map(p => p.id), ['app']);
    assert.strictEqual(backup.quickCommands.nPi[0].command, 'uptime');
    assert.strictEqual(backup.settings.notifications.ntfyToken, 'tk_abcdef');
  });

  await t.test('restore refuses bad files and leaves everything as it was', async () => {
    assert.strictEqual((await api('POST', '/api/backup/restore', { kind: 'something-else' })).status, 400);
    const outside = JSON.parse(JSON.stringify(backup));
    outside.config.programs.push({ id: 'etc', name: 'etc', path: '/etc', env: {} });
    const res = await api('POST', '/api/backup/restore', outside);
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /etc \(\/etc\)/);
    const programs = (await api('GET', '/api/programs')).body.map(p => p.id);
    assert.deepStrictEqual(programs, ['app']);
  });

  await t.test('restore replaces the setup and keeps a copy of the previous one', async () => {
    fs.mkdirSync(path.join(projects, 'second'), { recursive: true });
    const next = JSON.parse(JSON.stringify(backup));
    next.config.programs.push({ id: 'second', name: 'Second', path: path.join(projects, 'second'), env: {} });
    next.quickCommands = {};
    next.settings = { notifications: {} };
    const res = await api('POST', '/api/backup/restore', next);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.programs, 2);
    assert.deepStrictEqual((await api('GET', '/api/programs')).body.map(p => p.id), ['app', 'second']);
    assert.deepStrictEqual((await api('GET', '/api/quick-commands')).body, {});
    const settings = (await api('GET', '/api/settings')).body;
    assert.strictEqual(settings.notifications.sources.ntfyUrl, 'env', 'settings cleared back to the env');
    const saved = fs.readdirSync(path.join(dir, 'backups'));
    assert.strictEqual(saved.length, 1);
    assert.match(saved[0], /^before-restore-.*\.json$/);
    const previous = JSON.parse(fs.readFileSync(path.join(dir, 'backups', saved[0]), 'utf8'));
    assert.strictEqual(previous.quickCommands.nPi[0].command, 'uptime');
    assert.strictEqual(fs.statSync(path.join(dir, 'backups', saved[0])).mode & 0o777, 0o600);
  });
});

test('a Settings-page ntfy URL never borrows the env file\'s token', () => {
  const env = { MANAGER_NTFY_URL: 'https://ntfy.home.example/alerts', MANAGER_NTFY_TOKEN: 'tk_private' };
  const fromEnv = settingsStore.effectiveNotificationConfig({ notifications: {} }, env);
  assert.deepStrictEqual([fromEnv.config.ntfyUrl, fromEnv.config.ntfyToken], ['https://ntfy.home.example/alerts', 'tk_private']);
  const overridden = settingsStore.effectiveNotificationConfig({ notifications: { ntfyUrl: 'https://ntfy.sh/random' } }, env);
  assert.deepStrictEqual([overridden.config.ntfyToken, overridden.sources.ntfyToken], ['', null]);
  const paired = settingsStore.effectiveNotificationConfig({ notifications: { ntfyUrl: 'https://ntfy.sh/random', ntfyToken: 'tk_mine' } }, env);
  assert.strictEqual(paired.config.ntfyToken, 'tk_mine');
});

test('an ntfy token is only ever sent to the server it was saved for', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-host-'));
  const file = path.join(dir, 'settings.json');
  try {
    const env = { MANAGER_NTFY_URL: 'https://ntfy.home.example/alerts', MANAGER_NTFY_TOKEN: 'tk_env' };
    // A token typed while the env file's server is in use belongs to that server.
    settingsStore.updateNotificationSettings(file, { ntfyToken: 'tk_home' }, env);
    let eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    assert.deepStrictEqual([eff.config.ntfyUrl, eff.config.ntfyToken], ['https://ntfy.home.example/alerts', 'tk_home']);
    // Point at another server: the saved token must not follow it there, and
    // isn't kept out of sight either.
    settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.sh/elsewhere' }, env);
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    assert.deepStrictEqual([eff.config.ntfyToken, eff.sources.ntfyToken], ['', null]);
    assert.strictEqual(settingsStore.loadSettings(file).notifications.ntfyToken, undefined);
    // Back on the env file's server: the env file's own token fits it.
    settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.home.example/other' }, env);
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    assert.deepStrictEqual([eff.config.ntfyToken, eff.sources.ntfyToken], ['tk_env', 'env']);
    // A token saved for a Settings URL isn't sent to the env file's server when that URL is cleared...
    settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.sh/mine', ntfyToken: 'tk_mine' }, env);
    settingsStore.updateNotificationSettings(file, { ntfyUrl: '' }, env);
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    // ...the env file's own token, which fits that server, is used instead.
    assert.deepStrictEqual([eff.config.ntfyUrl, eff.config.ntfyToken, eff.sources.ntfyToken], ['https://ntfy.home.example/alerts', 'tk_env', 'env']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ntfy tokens saved before hosts were recorded, and restored ones, keep their server', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-legacy-'));
  const file = path.join(dir, 'settings.json');
  try {
    // An older settings.json: URL and token, no host.
    fs.writeFileSync(file, JSON.stringify({ notifications: { ntfyUrl: 'https://ntfy.home.example/a', ntfyToken: 'tk_old' } }));
    let eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), {});
    assert.strictEqual(eff.config.ntfyToken, 'tk_old', 'still works as before');
    settingsStore.updateNotificationSettings(file, { ntfyUrl: 'https://ntfy.sh/b' }, {});
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), {});
    assert.strictEqual(eff.config.ntfyToken, '', 'not sent to the new server');

    // A restore passes the backup's host along instead of guessing from today's URL.
    const env = { MANAGER_NTFY_URL: 'https://ntfy.sh/x' };
    settingsStore.updateNotificationSettings(file, { ntfyUrl: '', ntfyToken: 'tk_home', ntfyTokenHost: 'ntfy.home.example' }, env);
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    assert.deepStrictEqual([eff.config.ntfyUrl, eff.config.ntfyToken], ['https://ntfy.sh/x', ''], 'the env server never gets it');
    // An old backup without a host: only with a Settings-page URL, as before.
    settingsStore.updateNotificationSettings(file, { ntfyUrl: '', ntfyToken: 'tk_home', ntfyTokenHost: '' }, env);
    eff = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(file), env);
    assert.strictEqual(eff.config.ntfyToken, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
