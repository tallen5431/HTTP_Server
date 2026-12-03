'use strict';

// Updating the manager from its git checkout (self-update.js), against real
// throwaway repositories: a bare "origin", the manager's checkout, and a
// second clone that publishes new commits. Then end to end: the version
// endpoint, and Restart Manager outside systemd coming back up.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const { createUpdater } = require('../self-update');

const GIT_ID = ['-c', 'push.negotiate=false', '-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'init.defaultBranch=main'];
const git = (cwd, ...args) => execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' }).trim();

function write(dir, file, content) {
  fs.writeFileSync(path.join(dir, file), content);
}

function commitAll(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

// origin (bare) <- publisher pushes; checkout is the "installed manager".
function makeRepos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-update-test-'));
  const origin = path.join(root, 'origin.git');
  const publisher = path.join(root, 'publisher');
  const checkout = path.join(root, 'checkout');
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'clone', '-q', origin, publisher);
  write(publisher, 'server.js', 'module.exports = {};\n');
  write(publisher, 'package.json', '{"name":"x","version":"1.0.0"}\n');
  write(publisher, 'package-lock.json', '{"lockfileVersion":3}\n');
  commitAll(publisher, 'first');
  git(publisher, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', '-b', 'main', origin, checkout);
  const publish = (file, content, message) => {
    write(publisher, file, content);
    commitAll(publisher, message);
    git(publisher, 'push', '-q', 'origin', 'HEAD:main');
    return git(publisher, 'rev-parse', 'HEAD');
  };
  return { root, origin, publisher, checkout, publish, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function updaterFor(checkout, overrides = {}) {
  const calls = { installDeps: 0, smokeTest: 0 };
  const updater = createUpdater({
    cwd: checkout,
    installDeps: async () => { calls.installDeps++; },
    smokeTest: async () => { calls.smokeTest++; },
    ...overrides
  });
  return { updater, calls };
}

test('status: up to date, then updates available after a fetch', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater } = updaterFor(r.checkout);

  let st = await updater.status({ fetch: true });
  assert.strictEqual(st.branch, 'main');
  assert.strictEqual(st.behind, 0);
  assert.strictEqual(st.canUpdate, false);
  assert.strictEqual(st.reason, 'Already up to date.');

  r.publish('server.js', 'module.exports = { v: 2 };\n', 'Add version two');
  st = await updater.status(); // no fetch: hasn't seen it yet
  assert.strictEqual(st.behind, 0);
  st = await updater.status({ fetch: true });
  assert.strictEqual(st.behind, 1);
  assert.strictEqual(st.canUpdate, true);
  assert.deepStrictEqual(st.newCommits.map(c => c.subject), ['Add version two']);
  assert.ok(st.checkedAt);
});

test('apply: fast-forwards; npm ci only when packages changed', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater, calls } = updaterFor(r.checkout);

  const v2 = r.publish('server.js', 'module.exports = { v: 2 };\n', 'code only');
  let res = await updater.apply();
  assert.strictEqual(res.to, v2);
  assert.strictEqual(res.depsInstalled, false);
  assert.strictEqual(git(r.checkout, 'rev-parse', 'HEAD'), v2);
  assert.deepStrictEqual(calls, { installDeps: 0, smokeTest: 1 });

  const v3 = r.publish('package.json', '{"name":"x","version":"1.1.0"}\n', 'bump deps');
  res = await updater.apply();
  assert.strictEqual(res.to, v3);
  assert.strictEqual(res.depsInstalled, true);
  assert.deepStrictEqual(calls, { installDeps: 1, smokeTest: 2 });
});

test('a package-lock.json only reformatted by npm is restored, not a blocker', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater } = updaterFor(r.checkout);
  write(r.checkout, 'package-lock.json', '{\n  "lockfileVersion": 3\n}\n'); // what local npm did
  const v2 = r.publish('server.js', 'module.exports = { v: 2 };\n', 'update');

  const st = await updater.status({ fetch: true });
  assert.strictEqual(st.lockfileOnly, true);
  assert.strictEqual(st.canUpdate, true);
  await updater.apply();
  assert.strictEqual(git(r.checkout, 'rev-parse', 'HEAD'), v2);
  assert.strictEqual(git(r.checkout, 'status', '--porcelain'), '');
});

test('hand edits and local commits block the update; nothing is touched', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater } = updaterFor(r.checkout);
  r.publish('server.js', 'module.exports = { v: 2 };\n', 'update');
  const before = git(r.checkout, 'rev-parse', 'HEAD');

  write(r.checkout, 'server.js', '// my tweak\n');
  let st = await updater.status({ fetch: true });
  assert.strictEqual(st.canUpdate, false);
  assert.match(st.reason, /edited by hand \(server\.js\)/);
  await assert.rejects(updater.apply(), /edited by hand/);
  assert.strictEqual(fs.readFileSync(path.join(r.checkout, 'server.js'), 'utf8'), '// my tweak\n');

  git(r.checkout, 'checkout', '--', 'server.js');
  write(r.checkout, 'notes.txt', 'mine\n');
  commitAll(r.checkout, 'my own commit');
  st = await updater.status({ fetch: true });
  assert.strictEqual(st.canUpdate, false);
  assert.match(st.reason, /1 commit\(s\) that origin\/main doesn't/);
  assert.notStrictEqual(git(r.checkout, 'rev-parse', 'HEAD'), before, 'own commit kept');
});

test('a new version that fails to load is rolled back, packages too', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater, calls } = updaterFor(r.checkout, {
    smokeTest: async () => { throw new Error("Cannot find module './missing'"); }
  });
  const before = git(r.checkout, 'rev-parse', 'HEAD');
  r.publish('server.js', "require('./missing');\n", 'broken release');

  await assert.rejects(updater.apply(), /Update failed and was undone: Cannot find module/);
  assert.strictEqual(git(r.checkout, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(git(r.checkout, 'status', '--porcelain'), '');
  assert.strictEqual(calls.installDeps, 0, 'packages unchanged, so nothing to reinstall');
});

test('rollback restores the old packages without a second install', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  let installs = 0;
  const updater = createUpdater({
    cwd: r.checkout,
    installDeps: async () => { installs++; },
    smokeTest: async () => { throw new Error('boom'); }
  });
  r.publish('package-lock.json', '{"lockfileVersion":3,"x":1}\n', 'deps');
  await assert.rejects(updater.apply(), /undone/);
  assert.strictEqual(installs, 1, 'only the new packages; the old node_modules is moved back, not reinstalled');
});

test('switching to main from a branch you were testing', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  git(r.publisher, 'checkout', '-q', '-b', 'feature');
  write(r.publisher, 'feature.txt', 'f\n');
  commitAll(r.publisher, 'feature work');
  git(r.publisher, 'push', '-q', 'origin', 'feature');
  git(r.checkout, 'fetch', '-q', 'origin');
  git(r.checkout, 'checkout', '-q', '-b', 'feature', '--track', 'origin/feature');
  git(r.checkout, 'branch', '-q', '-D', 'main'); // as on a checkout that only ever had the branch
  git(r.publisher, 'checkout', '-q', 'main');
  git(r.publisher, 'merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature');
  git(r.publisher, 'push', '-q', 'origin', 'main');
  const merged = git(r.publisher, 'rev-parse', 'HEAD');

  const { updater } = updaterFor(r.checkout);
  const st = await updater.status({ fetch: true, branch: 'main' });
  assert.strictEqual(st.switching, true);
  assert.strictEqual(st.canUpdate, true);
  const res = await updater.apply({ branch: 'main' });
  assert.strictEqual(res.branch, 'main');
  assert.strictEqual(git(r.checkout, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.strictEqual(git(r.checkout, 'rev-parse', 'HEAD'), merged);
  assert.strictEqual(git(r.checkout, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
});

test('not a git checkout, or a detached commit: explains instead of updating', async (t) => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-update-plain-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  let st = await createUpdater({ cwd: plain }).status();
  assert.strictEqual(st.isGit, false);
  assert.match(st.reason, /isn't a git checkout/);

  const r = makeRepos();
  t.after(r.cleanup);
  git(r.checkout, 'checkout', '-q', '--detach');
  st = await createUpdater({ cwd: r.checkout }).status();
  assert.strictEqual(st.canUpdate, false);
  assert.match(st.reason, /detached/);
});

// ---------------------------------------------------------------------------
// End to end with the real manager
// ---------------------------------------------------------------------------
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

test('version endpoint, and Restart Manager outside systemd comes back up', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-restart-test-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [] }));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: 'tok',
    CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: path.join(dir, 'projects'),
    MANAGER_LOG_DIR: path.join(dir, 'logs'), MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json') };
  delete env.INVOCATION_ID; // not a systemd service
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'), env, stdio: 'ignore'
  });
  const api = (method, p) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: 'Bearer tok' } })
    .then(r => r.json());
  const up = async () => { try { await api('GET', '/api/health'); return true; } catch (_) { return false; } };
  let replacementPid = null;
  t.after(() => {
    child.kill('SIGKILL');
    if (replacementPid) { try { process.kill(replacementPid, 'SIGKILL'); } catch (_) { /* gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !(await up()); i++) await sleep(100);

  const version = await api('GET', '/api/manager/version');
  const repoHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim();
  assert.strictEqual(version.isGit, true);
  assert.strictEqual(version.current.commit, repoHead);
  assert.deepStrictEqual(version.restart, { managedBy: 'self', canRestart: true });

  const res = await api('POST', '/api/restart-manager');
  assert.strictEqual(res.success, true);
  for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
  assert.strictEqual(child.exitCode, 0, 'the old process exits');

  // The replacement waits ~2s for the port, then serves again.
  let back = false;
  for (let i = 0; i < 80 && !back; i++) { await sleep(100); back = await up(); }
  assert.ok(back, 'a new manager answers on the same port');
  const { findPortListener } = require('../port-check');
  const holder = findPortListener(port);
  replacementPid = holder && holder.pid;
  assert.ok(replacementPid && replacementPid !== child.pid);
});

// ---------------------------------------------------------------------------
// Review fixes: packages restored as they were, one git operation at a time,
// single-branch clones, npm found next to the running node.
// ---------------------------------------------------------------------------
test('a failed package install puts the old node_modules back exactly; success discards the backup', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const modules = path.join(r.checkout, 'node_modules');
  fs.mkdirSync(path.join(modules, 'old-pkg'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'old-pkg', 'index.js'), 'old');
  const install = async () => {
    fs.mkdirSync(path.join(modules, 'new-pkg'), { recursive: true }); // what npm ci would build
    fs.writeFileSync(path.join(modules, 'new-pkg', 'index.js'), 'new');
  };

  const failing = createUpdater({ cwd: r.checkout, installDeps: install, smokeTest: async () => { throw new Error('boom'); } });
  r.publish('package-lock.json', '{"lockfileVersion":3,"v":2}\n', 'deps v2');
  await assert.rejects(failing.apply(), /Update failed and was undone: boom/);
  assert.deepStrictEqual(fs.readdirSync(modules), ['old-pkg'], 'exactly the old packages, no reinstall needed');
  assert.ok(!fs.existsSync(path.join(r.checkout, 'node_modules.before-update')));

  const working = createUpdater({ cwd: r.checkout, installDeps: install, smokeTest: async () => {} });
  await working.apply();
  assert.deepStrictEqual(fs.readdirSync(modules), ['new-pkg']);
  for (let i = 0; i < 20 && fs.existsSync(path.join(r.checkout, 'node_modules.before-update')); i++) await new Promise(res => setTimeout(res, 50));
  assert.ok(!fs.existsSync(path.join(r.checkout, 'node_modules.before-update')), 'backup removed after success');
});

test('git operations never overlap: a status check waits for a running update', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const events = [];
  let release;
  const gate = new Promise(res => { release = res; });
  const updater = createUpdater({
    cwd: r.checkout,
    installDeps: async () => {},
    smokeTest: async () => { events.push('smoke-start'); await gate; events.push('smoke-end'); }
  });
  r.publish('server.js', 'module.exports = { v: 2 };\n', 'v2');
  const applying = updater.apply();
  while (!events.includes('smoke-start')) await new Promise(res => setTimeout(res, 20));
  const checking = updater.status().then((st) => { events.push('status'); return st; });
  await new Promise(res => setTimeout(res, 200));
  assert.ok(!events.includes('status'), 'status is still waiting');
  release();
  await applying;
  const st = await checking;
  assert.deepStrictEqual(events, ['smoke-start', 'smoke-end', 'status']);
  assert.strictEqual(st.reason, 'Already up to date.', 'and sees the finished update');
});

test('switching to main works from a single-branch clone', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  git(r.publisher, 'checkout', '-q', '-b', 'feature');
  write(r.publisher, 'f.txt', 'f\n');
  commitAll(r.publisher, 'feature');
  git(r.publisher, 'push', '-q', 'origin', 'feature');
  const single = path.join(r.root, 'single');
  git(r.root, 'clone', '-q', '--single-branch', '-b', 'feature', r.origin, single);
  const updater = createUpdater({ cwd: single, installDeps: async () => {}, smokeTest: async () => {} });
  const st = await updater.status({ fetch: true, branch: 'main' });
  assert.strictEqual(st.canUpdate, true, st.reason);
  await updater.apply({ branch: 'main' });
  assert.strictEqual(git(single, 'symbolic-ref', '--short', 'HEAD'), 'main');
  const missing = await updater.status({ fetch: true, branch: 'nope' });
  assert.match(missing.reason, /has no branch "nope"|Couldn't reach/);
});

// The layout of normal Node installs (apt, nodejs.org, nvm, setup-node): npm
// ships next to node. Some runners (e.g. `npx node@18`) have no npm there.
const NPM_NEXT_TO_NODE = [
  path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
].some(f => fs.existsSync(f));

test('npm is run with the node that runs the manager (works without node on PATH)', { skip: !NPM_NEXT_TO_NODE && 'no npm next to this node' }, async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  write(r.checkout, 'package.json', '{"name":"x","version":"1.0.0","private":true}\n');
  write(r.checkout, 'package-lock.json', JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: '1.0.0' } } }) + '\n');
  commitAll(r.checkout, 'empty lockfile');
  git(r.checkout, 'push', '-q', 'origin', 'HEAD:main');
  git(r.publisher, 'pull', '-q', 'origin', 'main');
  r.publish('package-lock.json', JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: '1.0.0' } }, v: 2 }) + '\n', 'deps touch');
  const original = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin'; // like systemd's default: no nvm or /opt/node
  t.after(() => { process.env.PATH = original; });
  const updater = createUpdater({ cwd: r.checkout, smokeTest: async () => {} }); // the real npm ci
  const res = await updater.apply();
  assert.strictEqual(res.depsInstalled, true);
});

test('started from a terminal: no self-restart that would leave the terminal; update asks for a manual restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-tty-test-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs: [] }));
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: 'tok',
    CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: path.join(dir, 'projects'),
    MANAGER_LOG_DIR: path.join(dir, 'logs'), MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json') };
  delete env.INVOCATION_ID;
  // The terminal's pseudo-terminal helper gives the manager a real TTY, as in `./start-manager.sh`.
  const child = spawn('python3', [path.join(__dirname, '..', 'remote-hosts', 'pty-bridge.py'), '24', '80', '--',
    process.execPath, path.join(__dirname, '..', 'server.js')], { cwd: path.join(__dirname, '..'), env, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => { child.kill('SIGTERM'); setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500); });
  const api = (method, p) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: 'Bearer tok' } }).then(r => r.json().then(b => ({ status: r.status, body: b })));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); up = await api('GET', '/api/health').then(() => true, () => false); }
  assert.ok(up, 'manager started in the pseudo-terminal');

  const version = (await api('GET', '/api/manager/version')).body;
  assert.strictEqual(version.restart.managedBy, 'terminal');
  assert.strictEqual(version.restart.canRestart, false);
  assert.strictEqual(version.restart.manualRestart, true);
  const restart = await api('POST', '/api/restart-manager');
  assert.strictEqual(restart.status, 409);
  assert.match(restart.body.error, /started from a terminal/);
  assert.strictEqual(child.exitCode, null, 'still running in its terminal');
});

test('no node_modules before the update: a failed install leaves none behind; backups never collide', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const modules = path.join(r.checkout, 'node_modules');
  const install = async () => { fs.mkdirSync(path.join(modules, 'half-installed'), { recursive: true }); throw new Error('npm ci failed'); };
  r.publish('package-lock.json', '{"lockfileVersion":3,"v":2}\n', 'deps v2');
  await assert.rejects(createUpdater({ cwd: r.checkout, installDeps: install, smokeTest: async () => {} }).apply(), /was undone: npm ci failed/);
  assert.ok(!fs.existsSync(modules), 'no partial node_modules');

  // Two quick successful updates: the first's backup is renamed away at once,
  // so the second's move-aside can't run into a delete still in progress.
  fs.mkdirSync(path.join(modules, 'v1'), { recursive: true });
  const ok = createUpdater({ cwd: r.checkout, installDeps: async () => { fs.mkdirSync(path.join(modules, 'new'), { recursive: true }); }, smokeTest: async () => {} });
  await ok.apply();
  assert.ok(!fs.existsSync(path.join(r.checkout, 'node_modules.before-update')), 'the backup name is free straight away');
  r.publish('package-lock.json', '{"lockfileVersion":3,"v":3}\n', 'deps v3');
  await ok.apply();
  for (let i = 0; i < 40 && fs.readdirSync(r.checkout).some(f => f.startsWith('node_modules.before-update')); i++) await new Promise(res => setTimeout(res, 50));
  assert.deepStrictEqual(fs.readdirSync(r.checkout).filter(f => f.startsWith('node_modules.')), [], 'all backups cleaned up');
});

test('switching to a branch the remote does not have says so (not "couldn\'t reach")', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const { updater } = updaterFor(r.checkout);
  const st = await updater.status({ fetch: true, branch: 'no-such-branch' });
  assert.strictEqual(st.canUpdate, false);
  assert.strictEqual(st.reason, 'The git remote has no branch "no-such-branch".');
});

test('a backup left half-deleted by an earlier restart is cleaned up by the next update', async (t) => {
  const r = makeRepos();
  t.after(r.cleanup);
  const stale = path.join(r.checkout, 'node_modules.before-update.old-1-1700000000000');
  fs.mkdirSync(path.join(stale, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(r.checkout, 'node_modules'), { recursive: true });
  r.publish('package-lock.json', '{"lockfileVersion":3,"v":9}\n', 'deps');
  await createUpdater({ cwd: r.checkout, installDeps: async () => {}, smokeTest: async () => {} }).apply();
  assert.ok(!fs.existsSync(stale));
});
