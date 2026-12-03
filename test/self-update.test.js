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

test('rollback reinstalls the old packages when the new ones were installed', async (t) => {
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
  assert.strictEqual(installs, 2, 'new packages, then the old ones again');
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
