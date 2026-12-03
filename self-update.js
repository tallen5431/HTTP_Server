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

function run(cmd, args, { cwd, timeout = 60000, env } = {}) {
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
        const e = new Error(err.killed ? `${cmd} ${args[0]} timed out` : detail || err.message);
        e.code = err.code;
        return reject(e);
      }
      // Trim only the end: `git status --porcelain` lines start with a space.
      resolve(String(stdout).replace(/\s+$/, ''));
    });
  });
}

// npm next to the running node first: under systemd PATH may not include it.
function npmCommand() {
  const local = path.join(path.dirname(process.execPath), 'npm');
  return fs.existsSync(local) ? local : 'npm';
}

function createUpdater({
  cwd,
  git = (args, opts) => run('git', args, { cwd, ...opts }),
  // --omit=dev: the browser library the tests use has no business on a server.
  installDeps = () => run(npmCommand(), ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd, timeout: 10 * 60 * 1000 }),
  // Loads server.js without starting it (it only listens when run directly).
  smokeTest = () => run(process.execPath, ['-e', "require('./server.js')"], { cwd, timeout: 30000 }),
  log = () => {}
} = {}) {
  const tryGit = (args, opts) => git(args, opts).catch(() => null);

  async function localChanges() {
    const out = await git(['status', '--porcelain', '--untracked-files=no']);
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
  async function status({ fetch = false, branch: wantBranch = null } = {}) {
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
        await git(['fetch', '--quiet', 'origin', target], { timeout: 60000 });
        info.checkedAt = new Date().toISOString();
      } catch (err) {
        info.fetchError = `Couldn't reach the git remote: ${err.message}`;
      }
    }
    const upstream = `origin/${target}`;
    info.target = target;
    info.remote = await commitInfo(upstream);
    if (!info.remote) {
      return { ...info, canUpdate: false, reason: info.fetchError || `There's no ${upstream} to update from (try Check now).` };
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
  async function apply({ branch: wantBranch = null } = {}) {
    const st = await status({ fetch: true, branch: wantBranch });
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
      else await git(['checkout', '--quiet', '-b', st.target, '--track', upstream]);
    }
    log(`[update] Fast-forwarding to ${upstream}`);
    try {
      await git(['merge', '--ff-only', '--quiet', upstream]);
    } catch (err) {
      // e.g. a local main with commits of its own: put the old branch back.
      if (st.switching) await tryGit(['checkout', '--quiet', fromBranch]);
      throw new Error(`Couldn't move to ${upstream}: ${err.message}`);
    }
    const to = (await commitInfo('HEAD')).commit;

    const changed = (await git(['diff', '--name-only', from, to])).split('\n');
    const depsChanged = changed.includes('package.json') || changed.includes(LOCKFILE);

    const rollback = async (why) => {
      log(`[update] ${why}; going back to ${from.slice(0, 7)}`);
      if (st.switching) await git(['checkout', '--quiet', fromBranch]);
      else await git(['reset', '--hard', '--quiet', from]); // clean tree checked above
      if (depsChanged) await installDeps().catch(() => {});
    };

    try {
      if (depsChanged) {
        log('[update] Packages changed; running npm ci');
        await installDeps();
      }
      await smokeTest();
    } catch (err) {
      await rollback(`The new version failed to ${depsChanged ? 'install or ' : ''}load (${err.message})`);
      throw new Error(`Update failed and was undone: ${err.message}`);
    }
    log(`[update] Updated ${from.slice(0, 7)} -> ${to.slice(0, 7)}`);
    return { from, to, branch: st.target, depsInstalled: depsChanged };
  }

  return { status, apply };
}

module.exports = { createUpdater, run };
