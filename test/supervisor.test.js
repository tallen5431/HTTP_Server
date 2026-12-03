'use strict';

// Restart on crash and notifications. Unit tests for the policy and the
// notifier, then end to end: the real manager running programs that crash,
// exit cleanly or keep running, with a local HTTP server standing in for ntfy.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const { planRestart, RESTART_DELAYS_MS, CRASH_WINDOW_MS } = require('../restart-policy');
const notify = require('../notify');

// ---------------------------------------------------------------------------
// Restart policy
// ---------------------------------------------------------------------------
test('planRestart: delays grow with each crash, then it gives up', () => {
  const now = 1_000_000;
  const crashes = [];
  for (let i = 1; i <= RESTART_DELAYS_MS.length; i++) {
    crashes.push(now - 1000 * (RESTART_DELAYS_MS.length - i));
    const plan = planRestart(crashes, now);
    assert.strictEqual(plan.giveUp, false);
    assert.strictEqual(plan.attempt, i);
    assert.strictEqual(plan.delayMs, RESTART_DELAYS_MS[i - 1]);
  }
  crashes.push(now);
  const last = planRestart(crashes, now);
  assert.strictEqual(last.giveUp, true);
  assert.strictEqual(last.crashes, RESTART_DELAYS_MS.length + 1);
});

test('planRestart: crashes older than the window are forgotten', () => {
  const now = 10 * CRASH_WINDOW_MS;
  const old = Array.from({ length: 10 }, (_, i) => now - CRASH_WINDOW_MS - 1000 - i);
  const plan = planRestart([...old, now], now);
  assert.strictEqual(plan.giveUp, false);
  assert.strictEqual(plan.attempt, 1);
  assert.deepStrictEqual(plan.recent, [now]);
});

// ---------------------------------------------------------------------------
// Notifier
// ---------------------------------------------------------------------------
test('parseNtfyUrl: splits server and topic', () => {
  assert.deepStrictEqual(notify.parseNtfyUrl('https://ntfy.sh/my-topic'),
    { endpoint: 'https://ntfy.sh/', topic: 'my-topic' });
  assert.deepStrictEqual(notify.parseNtfyUrl('https://example.com/ntfy/alerts/'),
    { endpoint: 'https://example.com/ntfy/', topic: 'alerts' });
  assert.strictEqual(notify.parseNtfyUrl('https://ntfy.sh/'), null);
  assert.strictEqual(notify.parseNtfyUrl('ftp://ntfy.sh/x'), null);
  assert.strictEqual(notify.parseNtfyUrl('not a url'), null);
});

test('notifier: sends to both channels, never throws, never logs the URLs', async () => {
  const calls = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    if (url.includes('discord')) throw new Error('network down');
    return { ok: true, status: 200 };
  };
  const n = notify.createNotifier({
    ntfyUrl: 'https://ntfy.sh/secret-topic-123',
    ntfyToken: 'tk_abc',
    discordWebhook: 'https://discord.com/api/webhooks/1/secret',
    fetchImpl,
    log: (m) => logs.push(m)
  });
  assert.deepStrictEqual(n.channels, ['ntfy', 'discord']);
  await n.notify({ title: 'Ünïcode app crashed', message: 'Exited with code 3.', priority: 'high', tags: ['warning'] });

  const ntfy = calls.find(c => c.url === 'https://ntfy.sh/');
  assert.deepStrictEqual(ntfy.body, {
    topic: 'secret-topic-123', title: 'Ünïcode app crashed', message: 'Exited with code 3.',
    priority: 4, tags: ['warning']
  });
  assert.strictEqual(ntfy.auth, 'Bearer tk_abc');
  const discord = calls.find(c => c.url.includes('discord'));
  assert.strictEqual(discord.body.content, '**Ünïcode app crashed**\nExited with code 3.');

  assert.strictEqual(logs.length, 1, 'the Discord failure is logged once');
  assert.ok(!logs.join('').includes('secret'), 'URLs and topics are never logged');
});

test('notifier: invalid settings turn a channel off; none configured is a no-op', async () => {
  const logs = [];
  const n = notify.createNotifier({ ntfyUrl: 'nope', discordWebhook: 'also nope', log: (m) => logs.push(m) });
  assert.deepStrictEqual(n.channels, []);
  assert.strictEqual(logs.length, 2);
  await notify.createNotifier().notify({ title: 'x' }); // resolves, sends nothing
});

// ---------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------
const TOKEN = 'supervisor-test-token';
const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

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

async function startEverything() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-supervisor-test-'));
  const projects = path.join(dir, 'projects');
  const scripts = {
    crasher: 'echo boom; exit 3',
    quitter: 'echo done; exit 0',
    plain: 'exit 1',
    sleeper: 'exec sleep 1000'
  };
  const programs = Object.entries(scripts).map(([id, body]) => {
    fs.mkdirSync(path.join(projects, id), { recursive: true });
    fs.writeFileSync(path.join(projects, id, 'Start.sh'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return { id, name: id, path: path.join(projects, id), env: {}, restartOnCrash: id !== 'plain' };
  });
  // Set to autostart, but its Start.sh is gone: the boot-time failure is reported.
  fs.mkdirSync(path.join(projects, 'broken-auto'), { recursive: true });
  programs.push({ id: 'broken-auto', name: 'broken-auto', path: path.join(projects, 'broken-auto'), env: {}, autostart: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs }));

  // Stand-in for ntfy: records every notification.
  const received = [];
  const ntfy = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ path: req.url, ...JSON.parse(body) });
      res.end('{}');
    });
  });
  const ntfyPort = await freePort();
  await new Promise(r => ntfy.listen(ntfyPort, '127.0.0.1', r));

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      MANAGER_HOST: '127.0.0.1',
      MANAGER_API_TOKEN: TOKEN,
      CONFIG_FILE: path.join(dir, 'config.json'),
      PROJECTS_DIR: projects,
      MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'quick-commands.json'),
      MANAGER_NTFY_URL: `http://127.0.0.1:${ntfyPort}/test-topic`,
      // Behave as a systemd service: Restart Manager exits for systemd to
      // restart it, rather than starting a replacement process of its own.
      INVOCATION_ID: 'test'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  await waitFor(() => output.includes('Server listening'), 10000, 'the manager to start');

  const base = `http://127.0.0.1:${port}`;
  const api = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
    return res.json();
  };
  const status = async (id) => (await api('GET', '/api/programs')).find(p => p.id === id);
  // Runs are counted from the on-disk log: the in-memory one restarts each run.
  const runs = (id) => {
    try {
      return (fs.readFileSync(path.join(dir, 'logs', `${id}.log`), 'utf8').match(/--- started /g) || []).length;
    } catch (_) { return 0; }
  };

  return {
    api, status, runs, received, child,
    output: () => output,
    stop: () => {
      if (child.exitCode === null) child.kill('SIGKILL');
      ntfy.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('restart on crash and notifications: end to end', async (t) => {
  const env = await startEverything();
  t.after(env.stop);
  const { api, status, runs, received } = env;

  await t.test('manager start is announced', async () => {
    const msg = await waitFor(() => received.find(m => /Server Manager started/.test(m.title)), 5000, 'startup ping');
    assert.strictEqual(msg.topic, 'test-topic');
    assert.match(msg.message, /5 program\(s\), 1 set to autostart/);
  });

  await t.test('a program that fails to autostart is reported', async () => {
    const msg = await waitFor(() => received.find(m => /didn't autostart/.test(m.title)), 5000, 'autostart ping');
    assert.strictEqual(msg.title, "1 program didn't autostart");
    assert.match(msg.message, /^broken-auto: Start\.sh not found/);
    assert.strictEqual(msg.priority, 4);
  });

  await t.test('a crash schedules a restart and notifies; Stop cancels it', async () => {
    await api('POST', '/api/programs/crasher/start');
    const s = await waitFor(async () => (await status('crasher')).restart, 5000, 'a pending restart');
    assert.deepStrictEqual({ pending: s.pending, attempt: s.attempt, maxAttempts: s.maxAttempts },
      { pending: true, attempt: 1, maxAttempts: 5 });
    const msg = await waitFor(() => received.find(m => m.title === 'crasher crashed'), 5000, 'crash ping');
    assert.match(msg.message, /code 3\. Restarting in 2s \(attempt 1 of 5\)/);
    assert.strictEqual(msg.priority, 4);

    const stopped = await api('POST', '/api/programs/crasher/stop');
    assert.strictEqual(stopped.data.status, 'restart cancelled');
    assert.strictEqual((await status('crasher')).restart, null);
    await sleep(2600); // past the 2s delay
    assert.strictEqual(runs('crasher'), 1, 'no restart after Stop');
  });

  await t.test('the restart happens after the delay, and the next delay is longer', async () => {
    const before = runs('crasher');
    await api('POST', '/api/programs/crasher/start');
    await waitFor(() => runs('crasher') >= before + 2, 6000, 'the automatic restart');
    const s = await waitFor(async () => {
      const r = (await status('crasher')).restart;
      return r && r.attempt === 2 && r;
    }, 5000, 'attempt 2');
    assert.ok(s.inMs > 2000 && s.inMs <= 5000, `second delay is 5s (got ${s.inMs}ms left)`);
    await api('POST', '/api/programs/crasher/stop');
  });

  await t.test('a clean exit is not a crash', async () => {
    const count = received.length;
    await api('POST', '/api/programs/quitter/start');
    await sleep(1200);
    assert.strictEqual((await status('quitter')).restart, null);
    assert.strictEqual(runs('quitter'), 1);
    assert.strictEqual(received.length, count, 'no notification');
  });

  await t.test('with the switch off, a crash is reported but not restarted', async () => {
    await api('POST', '/api/programs/plain/start');
    const msg = await waitFor(() => received.find(m => m.title === 'plain crashed'), 5000, 'crash ping');
    assert.match(msg.message, /Restart on crash is off/);
    await sleep(2600);
    assert.strictEqual(runs('plain'), 1);
  });

  await t.test('the switch is saved through the API', async () => {
    const res = await api('PUT', '/api/programs/plain', { restartOnCrash: true });
    assert.strictEqual(res.success, true);
    assert.strictEqual((await status('plain')).restartOnCrash, true);
  });

  // Restart Manager stops every program, then waits a moment before exiting:
  // long enough for those exits to be mistaken for crashes.
  await t.test('restarting the manager is not a crash', async () => {
    await api('POST', '/api/programs/sleeper/start');
    await sleep(500);
    const count = received.length;
    await api('POST', '/api/restart-manager');
    await waitFor(() => env.child.exitCode !== null, 15000, 'the manager to exit');
    assert.strictEqual(env.child.exitCode, 75, 'exits with the code systemd restarts on');
    await sleep(300);
    assert.deepStrictEqual(received.slice(count), [], 'no crash notification for programs stopped on the way out');
    assert.doesNotMatch(env.output(), /restarting in/i);
  });
});

// ---------------------------------------------------------------------------
// "Not answering" alerts (5 minutes of real time, so driven directly)
// ---------------------------------------------------------------------------
test('not answering: alert once after 5 min, all-clear when it answers, again if it stops', () => {
  const server = require('../server.js');
  const sent = [];
  server.__setNotifierForTests({ channels: ['test'], notify: (m) => { sent.push(m); return Promise.resolve(); } });
  const program = { id: 'web', name: 'Web App' };
  const proc = { spawnDate: Date.now() - 6 * 60 * 1000 };

  server.trackNotAnswering('web', proc, program, 8080, false);
  assert.deepStrictEqual(sent.map(m => m.title), ["Web App isn't answering"]);
  assert.match(sent[0].message, /running 6 min, but nothing is listening on port 8080/);
  server.trackNotAnswering('web', proc, program, 8080, false);
  assert.strictEqual(sent.length, 1, 'once per episode');

  server.trackNotAnswering('web', proc, program, 8080, true);
  assert.strictEqual(sent[1].title, 'Web App is answering again');

  server.trackNotAnswering('web', proc, program, 8080, false);
  assert.strictEqual(sent.length, 2, 'just stopped: not yet');
  proc.unreachableSince = Date.now() - 5 * 60 * 1000;
  server.trackNotAnswering('web', proc, program, 8080, false);
  assert.match(sent[2].message, /stopped accepting connections on port 8080 5 min ago/);

  const fresh = { spawnDate: Date.now() - 60 * 1000 };
  server.trackNotAnswering('web', fresh, program, 8080, false);
  assert.strictEqual(sent.length, 3, 'a program still starting up gets its 5 minutes');
});

test('containers: restart via the container only when our exit ends it', () => {
  const { containerMainProcess } = require('../server.js');
  const tree = (procs) => (pid) => {
    const p = procs[pid];
    if (!p) throw new Error(`no ${pid}`);
    return { comm: p[0], ppid: p[1], pgrp: p[2] || 1, ttyNr: p[3] || 0 };
  };
  const inContainer = () => true;
  assert.strictEqual(containerMainProcess({ pid: 1, inContainer: () => false }), true, 'PID 1');
  assert.strictEqual(containerMainProcess({ pid: 7, ppid: 1, inContainer: () => false, stat: tree({}) }), false, 'not a container');
  // docker run --init: tini -> node
  assert.strictEqual(containerMainProcess({ pid: 7, ppid: 1, inContainer, stat: tree({ 1: ['tini', 0], self: ['node', 1, 7] }) }), true);
  // CMD npm start: npm -> sh -> node
  assert.strictEqual(containerMainProcess({ pid: 9, ppid: 8, inContainer, stat: tree({ 1: ['npm start', 0], 8: ['sh', 1], self: ['node', 8, 1] }) }), true);
  // dev container: PID 1 sleeps, the manager was started from `docker exec`
  assert.strictEqual(containerMainProcess({ pid: 9, ppid: 8, inContainer, stat: tree({ 1: ['sleep', 0], 8: ['bash', 0], self: ['node', 8, 9] }) }), false);
  // docker run -it image bash, then `./start-manager.sh &`: its own process group
  assert.strictEqual(containerMainProcess({ pid: 9, ppid: 1, inContainer, stat: tree({ 1: ['bash', 0, 1, 34816], self: ['node', 1, 9, 34816] }) }), false);
  // docker run -it with CMD sh -c "node server.js": same group as PID 1
  assert.strictEqual(containerMainProcess({ pid: 9, ppid: 1, inContainer, stat: tree({ 1: ['sh', 0, 1, 34816], self: ['node', 1, 1, 34816] }) }), true);
});
