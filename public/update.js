// ---------------------------------------------------------------------------
// Update Manager: see what version is running, check for a newer one, and
// update + restart from the browser (server side: self-update.js).
//
// Relies on globals from app.js: api, showToast.
// ---------------------------------------------------------------------------
const updateModal = document.getElementById('updateModal');
const RESTART_WAIT_MS = 120 * 1000;

let lastVersion = null;
let updateBusy = false;

function shortDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

// The ⬆ badge (and a dot on "⋯ More" on phones) when an update is waiting.
async function refreshUpdateBadge() {
  try {
    const res = await api('/api/manager/version');
    if (!res.ok) return;
    setUpdateBadge(await res.json());
  } catch (_) { /* signed out or offline: no badge */ }
}

function setUpdateBadge(st) {
  // Only updates that can actually be applied (not blocked by local edits etc.).
  const count = st && st.canUpdate && st.behind > 0 && !st.switching ? st.behind : 0;
  const badge = document.getElementById('updateBadge');
  badge.textContent = count ? String(count) : '';
  badge.classList.toggle('hidden', !count);
  document.getElementById('btnMoreActions').classList.toggle('has-update', Boolean(count));
}

function setUpdateState(text, kind) {
  const el = document.getElementById('updateState');
  el.textContent = text;
  el.className = `update-state ${kind || ''}`;
}

function renderUpdate(st) {
  lastVersion = st;
  setUpdateBadge(st);
  const current = document.getElementById('updateCurrent');
  const note = document.getElementById('updateNote');
  const commits = document.getElementById('updateCommits');
  const apply = document.getElementById('btnApplyUpdate');
  const switchBox = document.getElementById('updateSwitch');

  current.textContent = st.current
    ? `Running ${st.current.shortCommit}${st.branch ? ` on ${st.branch}` : ''} (${shortDate(st.current.date)}): ${st.current.subject}`
    : '';

  commits.textContent = '';
  const list = st.newCommits || [];
  commits.classList.toggle('hidden', !list.length);
  for (const c of list) {
    const li = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = c.shortCommit;
    li.append(code, ' ', c.subject);
    commits.appendChild(li);
  }

  if (st.updateInProgress) setUpdateState('An update is already running (started from another tab or device). The manager restarts by itself when it finishes.', 'pending');
  else if (st.fetchError) setUpdateState(st.fetchError, 'warn');
  else if (st.restartNeeded && !st.canUpdate) {
    setUpdateState(`Updated to ${st.current.shortCommit}, but the manager is still running ${st.runningCommit}: restart it to run the new version.`, 'warn');
  } else if (st.canUpdate) setUpdateState(`${st.behind} update${st.behind === 1 ? '' : 's'} available:`, 'available');
  else if (st.reason === 'Already up to date.') setUpdateState('✓ Up to date', 'ok');
  else setUpdateState(st.reason || '', 'warn');

  const notes = [];
  if (st.restart && st.restart.warning && st.canUpdate !== false) notes.push(st.restart.warning);
  if (st.lockfileOnly) notes.push('package-lock.json was only reformatted by npm; it will be restored.');
  note.textContent = notes.join(' ');
  note.classList.toggle('hidden', !notes.length);

  // A branch other than main is one you were testing: offer the way back.
  const offTrack = st.isGit && st.branch && st.defaultBranch && st.branch !== st.defaultBranch;
  switchBox.classList.toggle('hidden', !offTrack);
  if (offTrack) {
    document.getElementById('updateSwitchText').textContent =
      `You're on the test branch "${st.branch}". Switch to ${st.defaultBranch} for regular updates once it's merged.`;
  }

  apply.disabled = updateBusy || st.updateInProgress || !st.canUpdate;
  document.getElementById('btnSwitchMain').disabled = updateBusy || Boolean(st.updateInProgress);
}

async function loadUpdateStatus({ check = false, branch = null } = {}) {
  const params = new URLSearchParams();
  if (check) params.set('check', '1');
  if (branch) params.set('branch', branch);
  const res = await api(`/api/manager/version${params.toString() ? `?${params}` : ''}`);
  const st = await res.json();
  if (!res.ok) throw new Error(st.error || `HTTP ${res.status}`);
  return st;
}

async function checkForUpdates() {
  const btn = document.getElementById('btnCheckUpdates');
  btn.disabled = true;
  setUpdateState('Checking for updates…', 'pending');
  try {
    renderUpdate(await loadUpdateStatus({ check: true }));
  } catch (err) {
    if (err.message !== 'Unauthorized') setUpdateState(`Couldn't check: ${err.message}`, 'warn');
  } finally {
    btn.disabled = false;
  }
}

function openUpdateModal() {
  updateModal.classList.remove('hidden');
  if (lastVersion) renderUpdate(lastVersion);
  checkForUpdates();
}

function closeUpdateModal() {
  if (updateBusy) return; // keep the progress visible until it's done
  updateModal.classList.add('hidden');
}

// After the manager exits, wait until the new version answers, then reload so
// the page itself is the new version too.
async function waitForNewVersion(commit) {
  const deadline = Date.now() + RESTART_WAIT_MS;
  await new Promise(r => setTimeout(r, 3000));
  while (Date.now() < deadline) {
    try {
      const res = await fetch('/api/manager/version', { headers: authHeaders() });
      if (res.ok) {
        const st = await res.json();
        if (st.current && st.current.commit === commit) {
          setUpdateState('✓ Updated. Reloading…', 'ok');
          setTimeout(() => window.location.reload(), 800);
          return;
        }
      }
    } catch (_) { /* still restarting */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  updateBusy = false;
  document.getElementById('btnCheckUpdates').disabled = false;
  document.getElementById('btnSwitchMain').disabled = false;
  setUpdateState("The manager hasn't come back yet. Give it a minute, then reload the page. " +
    'If it stays down, check `systemctl status http-server-manager` on the server.', 'warn');
}

// Returns false when the person cancelled the confirmation.
async function runUpdate(branch = null) {
  if (updateBusy) return true;
  const what = branch ? `switch the manager to ${branch}` : 'update the manager';
  const manual = lastVersion && lastVersion.restart && lastVersion.restart.manualRestart;
  if (!confirm(`${what[0].toUpperCase()}${what.slice(1)}${manual ? '' : ' and restart it'}?\n\n` + (manual
      ? "It was started from a terminal, so you'll restart it there afterwards to run the new version."
      : 'Running programs are stopped for the restart; ones with Autostart on start again by themselves.'))) return false;
  updateBusy = true;
  document.getElementById('btnApplyUpdate').disabled = true;
  document.getElementById('btnCheckUpdates').disabled = true;
  document.getElementById('btnSwitchMain').disabled = true;
  setUpdateState('Updating… (installing packages, if needed, can take a minute)', 'pending');
  let serverAnswered = false; // a reply from the manager itself, not a dropped connection or a proxy page
  try {
    const res = await api('/api/manager/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(branch ? { branch } : {})
    });
    const result = await res.json();
    serverAnswered = true;
    if (!res.ok || !result.success) throw new Error(result.error || `HTTP ${res.status}`);
    if (result.manualRestart) {
      updateBusy = false;
      document.getElementById('btnCheckUpdates').disabled = false;
      document.getElementById('btnSwitchMain').disabled = false;
      setUpdateState(`Updated to ${result.to.slice(0, 7)}. Restart the manager in its terminal (Ctrl+C, then ./start-manager.sh) to run it.`, 'ok');
      return true;
    }
    setUpdateState(`Updated to ${result.to.slice(0, 7)}${result.depsInstalled ? ' (packages reinstalled)' : ''}. Restarting…`, 'pending');
    await waitForNewVersion(result.to);
  } catch (err) {
    updateBusy = false;
    document.getElementById('btnCheckUpdates').disabled = false;
    document.getElementById('btnSwitchMain').disabled = false;
    if (err.message === 'Unauthorized') return;
    if (err.message === 'Rate limited') {
      // Refused before it ran (api() already said so): nothing happened.
      setUpdateState('Too many attempts; wait a minute and try again.', 'warn');
      if (lastVersion) document.getElementById('btnApplyUpdate').disabled = !lastVersion.canUpdate;
      return true;
    }
    setUpdateState(err.message, 'warn');
    // Only say "unchanged" when the server says so: an update that couldn't be
    // fully undone needs attention.
    let toast;
    if (/didn't fully work/.test(err.message)) toast = 'Update failed and could not be fully undone: see the Update dialog';
    else if (!serverAnswered) toast = "Couldn't tell whether the update went through. Wait a minute, then reopen this dialog to check.";
    else if (/undone/.test(err.message)) toast = 'Update failed and was undone; the manager is as it was';
    else toast = 'Update not applied';
    showToast(toast, 'error', 8000);
    if (lastVersion) document.getElementById('btnApplyUpdate').disabled = !lastVersion.canUpdate;
  }
  return true;
}

async function switchToMain() {
  if (updateBusy) return;
  const branch = (lastVersion && lastVersion.defaultBranch) || 'main';
  setUpdateState(`Checking ${branch}…`, 'pending');
  try {
    const st = await loadUpdateStatus({ check: true, branch });
    if (!st.canUpdate) {
      setUpdateState(st.reason || `Can't switch to ${branch} right now.`, 'warn');
      return;
    }
    // Cancelled: put the dialog back the way it was.
    if (!(await runUpdate(branch)) && lastVersion) renderUpdate(lastVersion);
  } catch (err) {
    if (err.message !== 'Unauthorized') setUpdateState(err.message, 'warn');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btnUpdateManager').addEventListener('click', openUpdateModal);
  document.getElementById('updateModalClose').addEventListener('click', closeUpdateModal);
  document.getElementById('btnCheckUpdates').addEventListener('click', checkForUpdates);
  document.getElementById('btnApplyUpdate').addEventListener('click', () => runUpdate());
  document.getElementById('btnSwitchMain').addEventListener('click', switchToMain);
  updateModal.addEventListener('click', (e) => { if (e.target === updateModal) closeUpdateModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !updateModal.classList.contains('hidden')) closeUpdateModal();
  });
});
