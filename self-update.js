'use strict';

// Update the manager from its own git checkout, from the web UI.
//
// Only ever a fast-forward of the branch you're on (or a switch to main),
// never a merge, rebase or reset over your own changes:
//   - local edits to tracked files block the update, with one exception: a
//     package-lock.json that npm merely reformatted is restored, since that's
//     what kept blocking `git pull` by hand;
//   - local commits the remote doesn't have block it too.
// Packages are reinstalled (npm ci) only when package.json or the lockfile
// changed. The new code is then loaded once in a separate node process; if
// that fails the checkout (and packages) go back to the old commit, so a bad
// update can't leave the manager unable to start.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const LOCKFILE = 'package-lock.json';

function run(cmd, args, { cwd, timeout = 60000, env, label } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      cwd,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      // Never stop to ask for a username/password: fail instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }
    }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message).trim().split('\n').slice(-3).join(' ');
        const e = new Error(err.killed ? `${label || `${cmd} ${args[0]}`} timed out` : detail || err.message);
        e.code = err.code;
        return reject(e);
      }
      // Trim only the end: `git status --porcelain` lines start with a space.
      resolve(String(stdout).replace(/\s+$/, ''));
    });
  });
}

// npm next to the running node first: under systemd PATH may not include it.
// npm that belongs to the running node, run *by* that node: the `npm` script
// starts with `#!/usr/bin/env node`, which fails under systemd when node isn't
// on the default PATH (nvm, /opt/node...). Falls back to `npm` with this node's
// directory first on PATH.
function npmInvocation(args) {
  const nodeDir = path.dirname(process.execPath);
  const env = { PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ''}` };
  const cli = [
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ].find(f => fs.existsSync(f));
  return cli
    ? { cmd: process.execPath, args: [cli, ...args], env }
    : { cmd: 'npm', args, env };
}

function runNpm(args, { cwd, timeout }) {
  const { cmd, args: fullArgs, env } = npmInvocation(args);
  return run(cmd, fullArgs, { cwd, timeout, env, label: `npm ${args[0]}` });
}

// node_modules is moved aside before reinstalling, so a failed update can put
// the old one back as it was (no second install that could fail too).
const MODULES = 'node_modules';
const MODULES_BACKUP = 'node_modules.before-update';

function moveAsideModules(cwd) {
  const dir = path.join(cwd, MODULES);
  const backup = path.join(cwd, MODULES_BACKUP);
  fs.rmSync(backup, { recursive: true, force: true }); // left over from an interrupted update
  // Backups whose background delete was cut short by the restart (slow SD
  // cards): this process's own may still be being deleted, so not those.
  for (const name of fs.readdirSync(cwd)) {
    if (name.startsWith(`${MODULES_BACKUP}.old-`) && !name.startsWith(`${MODULES_BACKUP}.old-${process.pid}-`)) {
      fs.rmSync(path.join(cwd, name), { recursive: true, force: true });
    }
  }
  if (!fs.existsSync(dir)) return false;
  fs.renameSync(dir, backup);
  return true;
}

// `hadModules` false: there was no node_modules before, so a half-finished
// install is removed rather than left behind.
function restoreModules(cwd, hadModules = true) {
  fs.rmSync(path.join(cwd, MODULES), { recursive: true, force: true });
  if (hadModules) fs.renameSync(path.join(cwd, MODULES_BACKUP), path.join(cwd, MODULES));
}

function discardModulesBackup(cwd) {
  // Renamed out of the way at once, then deleted in the background (thousands
  // of files shouldn't hold up the restart): a later update's move-aside can
  // never collide with a delete still in progress.
  const backup = path.join(cwd, MODULES_BACKUP);
  const doomed = `${backup}.old-${process.pid}-${Date.now()}`;
  try { fs.renameSync(backup, doomed); } catch (_) { return; }
  fs.promises.rm(doomed, { recursive: true, force: true }).catch(() => {});
}

function createUpdater({
  cwd,
  git = (args, opts) => run('git', args, { cwd, ...opts }),
  // --omit=dev: the browser library the tests use has no business on a server.
  installDeps = () => runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd, timeout: 10 * 60 * 1000 }),
  // Loads server.js without starting it (it only listens when run directly).
  smokeTest = () => run(process.execPath, ['-e', "require('./server.js')"], { cwd, timeout: 30000 }),
  log = () => {}
} = {}) {
  const tryGit = (args, opts) => git(args, opts).catch(() => null);

  // One git operation sequence at a time: a status check from another request
  // must never run during an update (git's index.lock would make the update's
  // merge or rollback fail).
  let queue = Promise.resolve();
  const exclusive = (fn) => {
    const result = queue.then(fn, fn);
    queue = result.catch(() => {});
    return result;
  };

  async function localChanges() {
    // --no-optional-locks: a read-only look shouldn't take the index lock.
    const out = await git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']);
    return out ? out.split('\n').map(l => l.slice(3).trim()).filter(Boolean) : [];
  }

  async function commitInfo(ref) {
    const out = await tryGit(['log', '-1', '--format=%H%x09%h%x09%cI%x09%s', ref]);
    if (!out) return null;
    const [commit, shortCommit, date, subject] = out.split('\t');
    return { commit, shortCommit, date, subject };
  }

  // What's running, what's available, and whether an update can go ahead.
  // `fetch` contacts the remote (slow, needs the network); otherwise this
  // reports from what the last fetch saw.
  function status(opts) { return exclusive(() => statusUnlocked(opts)); }
  function apply(opts) { return exclusive(() => applyUnlocked(opts)); }

  async function statusUnlocked({ fetch = false, branch: wantBranch = null } = {}) {
    if (!(await tryGit(['rev-parse', '--is-inside-work-tree']))) {
      return { isGit: false, canUpdate: false, reason: "This copy isn't a git checkout (downloaded as a ZIP?), so it can't update itself." };
    }
    const branch = await tryGit(['symbolic-ref', '--short', '-q', 'HEAD']);
    const head = await commitInfo('HEAD');
    const info = { isGit: true, branch, current: head, checkedAt: null, fetchError: null };
    if (!branch) {
      return { ...info, canUpdate: false, reason: 'The checkout is on a detached commit, not a branch.' };
    }

    const target = wantBranch || branch;
    if (fetch) {
      try {
        // An explicit refspec, so origin/<target> is updated even in a
        // single-branch or shallow clone that wouldn't track it otherwise.
        await git(['fetch', '--quiet', 'origin', `+refs/heads/${target}:refs/remotes/origin/${target}`], { timeout: 60000 });
        info.checkedAt = new Date().toISOString();
      } catch (err) {
        info.fetchError = /couldn't find remote ref/i.test(err.message)
          ? `The git remote has no branch "${target}".`
          : `Couldn't reach the git remote: ${err.message}`;
      }
    }
    const upstream = `origin/${target}`;
    info.target = target;
    info.remote = await commitInfo(upstream);
    if (!info.remote) {
      return {
        ...info, canUpdate: false,
        reason: info.fetchError || (fetch ? `The git remote has no branch "${target}".` : `There's no ${upstream} to update from yet; tap Check now.`)
      };
    }

    const counts = await git(['rev-list', '--left-right', '--count', `HEAD...${upstream}`]);
    const [ahead, behind] = counts.split(/\s+/).map(Number);
    info.ahead = ahead;
    info.behind = behind;
    const log = behind
      ? await git(['log', '--format=%h%x09%s', '-n', '15', `HEAD..${upstream}`])
      : '';
    info.newCommits = log ? log.split('\n').map(l => { const [c, ...s] = l.split('\t'); return { shortCommit: c, subject: s.join('\t') }; }) : [];

    const changes = await localChanges();
    info.localChanges = changes;
    info.lockfileOnly = changes.length === 1 && changes[0] === LOCKFILE;
    const switching = target !== branch;

    let reason = null;
    if (changes.length && !info.lockfileOnly) {
      reason = `Files in the checkout were edited by hand (${changes.join(', ')}). Commit or undo those first.`;
    } else if (ahead && !switching) {
      reason = `This checkout has ${ahead} commit(s) that ${upstream} doesn't, so it can't simply move forward.`;
    } else if (!behind && !switching) {
      reason = 'Already up to date.';
    }
    return { ...info, switching, canUpdate: !reason, reason };
  }

  // Fast-forward to the remote (optionally switching branch), reinstall
  // packages if they changed, check the new code loads; roll back otherwise.
  async function applyUnlocked({ branch: wantBranch = null } = {}) {
    const st = await statusUnlocked({ fetch: true, branch: wantBranch });
    if (!st.canUpdate) throw new Error(st.reason);
    const from = st.current.commit;
    const fromBranch = st.branch;
    const upstream = `origin/${st.target}`;

    if (st.lockfileOnly) {
      log(`[update] Restoring ${LOCKFILE} (only reformatted by npm)`);
      await git(['checkout', '--', LOCKFILE]);
    }
    if (st.switching) {
      log(`[update] Switching from ${fromBranch} to ${st.target}`);
      const hasLocal = await tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${st.target}`]);
      if (hasLocal) await git(['checkout', '--quiet', st.target]);
      else {
        // Not `--track`: in a single-branch clone git doesn't count
        // origin/<target> as a tracking branch and refuses. Record the
        // upstream directly so a plain `git pull` works afterwards too.
        await git(['checkout', '--quiet', '-b', st.target, upstream]);
        await git(['config', `branch.${st.target}.remote`, 'origin']);
        await git(['config', `branch.${st.target}.merge`, `refs/heads/${st.target}`]);
      }
    }
    log(`[update] Fast-forwarding to ${upstream}`);
    try {
      await git(['merge', '--ff-only', '--quiet', upstream]);
    } catch (err) {
      // e.g. a local main with commits of its own: put the old branch back.
      if (st.switching && (await tryGit(['checkout', '--quiet', fromBranch])) === null) {
        throw new Error(`Couldn't move to ${upstream} (${err.message}), and undoing it didn't fully work: ` +
          `the checkout is still on ${st.target}; run "git checkout ${fromBranch}" in ${cwd}.`);
      }
      throw new Error(`Couldn't move to ${upstream}: ${err.message}`);
    }
    const to = (await commitInfo('HEAD')).commit;

    const changed = (await git(['diff', '--name-only', from, to])).split('\n');
    const depsChanged = changed.includes('package.json') || changed.includes(LOCKFILE);

    let modulesMoved = false;
    let installStarted = false;
    const rollback = async (why) => {
      log(`[update] ${why}; going back to ${from.slice(0, 7)}`);
      const problems = [];
      try {
        if (st.switching) await git(['checkout', '--quiet', '--force', fromBranch]);
        else await git(['reset', '--hard', '--quiet', from]); // clean tree checked above
      } catch (err) {
        problems.push(`putting the code back failed (${err.message}); run "git reset --hard ${from.slice(0, 7)}" in ${cwd}`);
      }
      if (installStarted) {
        try { restoreModules(cwd, modulesMoved); } catch (err) {
          problems.push(`putting the packages back failed (${err.message}); run "npm ci --omit=dev" in ${cwd}`);
        }
      }
      return problems;
    };

    try {
      if (depsChanged) {
        log('[update] Packages changed; running npm ci');
        modulesMoved = moveAsideModules(cwd);
        installStarted = true;
        await installDeps();
      }
      await smokeTest();
    } catch (err) {
      const problems = await rollback(`The new version failed to ${depsChanged ? 'install or ' : ''}load (${err.message})`);
      if (problems.length) {
        // Say so plainly: the checkout may not start as it is.
        throw new Error(`Update failed (${err.message}), and undoing it didn't fully work: ${problems.join('; ')}. ` +
          'Fix that before restarting the manager.');
      }
      throw new Error(`Update failed and was undone: ${err.message}`);
    }
    if (modulesMoved) discardModulesBackup(cwd);
    log(`[update] Updated ${from.slice(0, 7)} -> ${to.slice(0, 7)}`);
    return { from, to, branch: st.target, depsInstalled: depsChanged };
  }

  return { status, apply };
}

module.exports = { createUpdater, run };
