// ---------------------------------------------------------------------------
// Settings: notifications (with a test), backup / restore, and About.
// Server side: settings.js and the /api/settings + /api/backup routes.
//
// Relies on globals from app.js: api, showToast, fetchPrograms; and
// formatDuration from terminal.js.
// ---------------------------------------------------------------------------
const settingsModal = document.getElementById('settingsModal');
let settingsData = null;
// Secret fields left blank keep their saved value; "Remove" clears one.
const clearSecret = { ntfyToken: false, discordWebhook: false };

function ntfyParts(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts.length && /^https?:$/.test(u.protocol) ? { host: u.host, topic: parts[parts.length - 1] } : null;
  } catch (_) { return null; }
}

function updateSubscribeLink() {
  const link = document.getElementById('ntfySubscribe');
  const input = document.getElementById('ntfyUrl');
  // An empty field means "the env file's topic" only when there is one; the
  // placeholder example is never a real topic.
  const fromEnv = settingsData && settingsData.notifications.sources.ntfyUrl === 'env';
  const url = input.value.trim() || (fromEnv ? settingsData.notifications.ntfyUrl : '');
  const parts = url ? ntfyParts(url) : null;
  link.classList.toggle('hidden', !parts);
  if (parts) link.href = `ntfy://${parts.host}/${parts.topic}`;
}

function renderSecretField(key, hint, source) {
  const input = document.getElementById(key);
  const remove = document.getElementById(`${key}Remove`);
  input.value = '';
  clearSecret[key] = false;
  input.placeholder = hint
    ? `Set (${hint})${source === 'env' ? ', from the env file' : ''}. Leave blank to keep.`
    : (key === 'ntfyToken' ? 'Not set' : 'https://discord.com/api/webhooks/...');
  remove.classList.toggle('hidden', !(hint && source === 'settings'));
}

function renderSettings(data) {
  settingsData = data;
  const n = data.notifications;
  document.getElementById('notifyStatus').textContent = n.channels.length
    ? `Sending to ${n.channels.map(c => (c === 'ntfy' ? 'ntfy' : 'Discord')).join(' and ')}.`
    : 'Off: nothing is set up yet.';

  const url = document.getElementById('ntfyUrl');
  // A topic from the env file shows as a hint; typing here overrides it.
  url.value = n.sources.ntfyUrl === 'settings' ? n.ntfyUrl : '';
  url.placeholder = n.sources.ntfyUrl === 'env' ? n.ntfyUrl : 'https://ntfy.sh/your-long-random-topic';
  document.getElementById('ntfyHelp').textContent = n.sources.ntfyUrl === 'env'
    ? 'Set in the env file (shown faded). Type a URL here to override it.'
    : 'Install the ntfy app and subscribe to this topic. Anyone who knows the name can read it, so keep it long and random.';
  renderSecretField('ntfyToken', n.ntfyTokenHint, n.sources.ntfyToken);
  renderSecretField('discordWebhook', n.discordWebhookHint, n.sources.discordWebhook);
  updateSubscribeLink();

  const a = data.about;
  const about = document.getElementById('settingsAbout');
  about.textContent = '';
  const row = (term, value) => {
    if (!value) return;
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = value;
    about.append(dt, dd);
  };
  row('Version', a.version ? `${a.version.shortCommit}${a.branch ? ` on ${a.branch}` : ''}: ${a.version.subject}` : 'Not a git checkout');
  row('Host', a.hostname);
  row('Running for', formatDuration(a.uptimeSec));
  row('Node.js', a.node);
  row('SSH terminal', a.terminalEnabled ? 'On' : 'Off (needs an access token)');
  if (a.restart) {
    row('Restarts by', a.restart.managedBy === 'systemd'
      ? `systemd${a.restart.unit ? ` (${a.restart.unit}, Restart=${a.restart.restartPolicy || '?'})` : ''}`
      : 'itself (not a systemd service)');
    if (a.restart.warning) row('Note', a.restart.warning);
  }
}

async function loadSettingsPage() {
  try {
    const res = await api('/api/settings');
    renderSettings(await res.json());
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`Couldn't load settings: ${err.message}`, 'error');
  }
}

function openSettingsModal() {
  document.getElementById('notifyResults').classList.add('hidden');
  settingsModal.classList.remove('hidden');
  loadSettingsPage();
}

function closeSettingsModal() {
  settingsModal.classList.add('hidden');
}

async function saveNotifications({ quiet = false } = {}) {
  const body = { ntfyUrl: document.getElementById('ntfyUrl').value.trim() };
  for (const key of ['ntfyToken', 'discordWebhook']) {
    const v = document.getElementById(key).value.trim();
    if (v) body[key] = v;
    else if (clearSecret[key]) body[key] = '';
  }
  try {
    const res = await api('/api/settings/notifications', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
    renderSettings(data);
    if (!quiet) showToast('Notification settings saved', 'success', 2500);
    return true;
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(err.message, 'error', 6000);
    return false;
  }
}

async function sendTestNotification() {
  const list = document.getElementById('notifyResults');
  // Unsaved changes would test the old settings: save first.
  if (!(await saveNotifications({ quiet: true }))) return;
  list.textContent = '';
  list.classList.remove('hidden');
  const pending = document.createElement('li');
  pending.textContent = 'Sending…';
  list.appendChild(pending);
  try {
    const res = await api('/api/settings/notifications/test', { method: 'POST' });
    const data = await res.json();
    list.textContent = '';
    if (!data.results) throw new Error(data.error || `HTTP ${res.status}`);
    for (const r of data.results) {
      const li = document.createElement('li');
      li.className = r.ok ? 'ok' : 'bad';
      li.textContent = r.ok ? `✓ ${r.channel}: sent. Check your phone.` : `✕ ${r.channel}: ${r.error}`;
      list.appendChild(li);
    }
  } catch (err) {
    list.textContent = '';
    if (err.message === 'Unauthorized') return;
    const li = document.createElement('li');
    li.className = 'bad';
    li.textContent = err.message;
    list.appendChild(li);
  }
}

function generateTopic() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const topic = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  document.getElementById('ntfyUrl').value = `https://ntfy.sh/${topic}`;
  updateSubscribeLink();
  showToast('New topic: subscribe to it in the ntfy app, then Save', 'info', 5000);
}

async function downloadBackup() {
  try {
    const res = await api('/api/backup');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'server-manager-backup.json';
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`Backup failed: ${err.message}`, 'error');
  }
}

async function restoreBackup(file) {
  let bundle;
  try {
    bundle = JSON.parse(await file.text());
  } catch (_) {
    showToast("That file isn't valid JSON.", 'error');
    return;
  }
  const programs = bundle && bundle.config && Array.isArray(bundle.config.programs) ? bundle.config.programs.length : '?';
  if (!confirm(`Restore this backup (${programs} programs${bundle.createdAt ? `, from ${new Date(bundle.createdAt).toLocaleString()}` : ''})?\n\n` +
      'It replaces the program list, quick commands, device login names and notification settings. ' +
      'The current ones are saved on the server first.')) return;
  try {
    const res = await api('/api/backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle)
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
    showToast(`Restored ${data.programs} programs. The previous setup was saved as ${data.savedPrevious}.`, 'success', 7000);
    loadSettingsPage();
    fetchPrograms();
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(err.message, 'error', 9000);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btnSettings').addEventListener('click', openSettingsModal);
  document.getElementById('settingsModalClose').addEventListener('click', closeSettingsModal);
  settingsModal.addEventListener('click', (e) => { if (e.target === settingsModal) closeSettingsModal(); });
  document.getElementById('btnSaveNotify').addEventListener('click', () => saveNotifications());
  document.getElementById('btnTestNotify').addEventListener('click', sendTestNotification);
  document.getElementById('btnGenTopic').addEventListener('click', generateTopic);
  document.getElementById('ntfyUrl').addEventListener('input', updateSubscribeLink);
  for (const key of ['ntfyToken', 'discordWebhook']) {
    document.getElementById(`${key}Remove`).addEventListener('click', () => {
      clearSecret[key] = true;
      document.getElementById(key).value = '';
      document.getElementById(key).placeholder = 'Will be removed when you Save';
      document.getElementById(`${key}Remove`).classList.add('hidden');
    });
  }
  const themeSelect = document.getElementById('themeSelect');
  themeSelect.value = window.getTheme ? window.getTheme() : 'auto';
  themeSelect.addEventListener('change', () => window.setTheme && window.setTheme(themeSelect.value));
  document.getElementById('btnDownloadBackup').addEventListener('click', downloadBackup);
  const fileInput = document.getElementById('restoreFile');
  document.getElementById('btnRestoreBackup').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) restoreBackup(fileInput.files[0]);
    fileInput.value = '';
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !settingsModal.classList.contains('hidden')) closeSettingsModal();
  });
});
