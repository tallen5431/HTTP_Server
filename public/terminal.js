// ---------------------------------------------------------------------------
// Devices (tailnet discovery) and the browser SSH terminal.
//
// Relies on globals from app.js: api, apiToken, base64url, showToast.
// xterm.js is served by the manager under /vendor and loaded on first use, so
// the dashboard doesn't pay for it until a terminal is opened.
// ---------------------------------------------------------------------------
const devicesModal = document.getElementById('devicesModal');
const terminalModal = document.getElementById('terminalModal');

const MAX_RECENT = 5;
const FONT_MIN = 9;
const FONT_MAX = 24;
const KEY_REPEAT_DELAY_MS = 400;
const KEY_REPEAT_INTERVAL_MS = 70;
const isTouchDevice = window.matchMedia('(pointer: coarse)').matches;

let terminalEnabled = false;
let currentDevices = [];
let quickCommandsByDevice = {}; // deviceId -> [{ id, label, command }], stored on the manager
// The open terminal: { term, fit, socket, target, exited, ... }. `target` is
// what to (re)connect to: { device, user, persist, command }, where `command`
// is a saved quick command ({ id, label }) to run instead of a shell.
let terminalState = null;
let xtermLoading = null;

// Sticky modifiers from the extra-keys bar: tap Ctrl, then a letter.
const modifiers = { ctrl: false, alt: false };

function loadXterm() {
  if (window.Terminal && window.FitAddon) return Promise.resolve();
  if (xtermLoading) return xtermLoading;
  const addScript = (src) => new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = resolve;
    el.onerror = () => reject(new Error(`Could not load ${src}. Run npm install on the manager.`));
    document.head.appendChild(el);
  });
  // Wait for the stylesheet too: sizing the terminal before it applies gives
  // the wrong column count, and text runs off the right edge.
  const addCss = (href) => new Promise((resolve) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = href;
    css.onload = resolve;
    css.onerror = resolve; // unstyled still works; don't block the terminal on it
    document.head.appendChild(css);
  });
  xtermLoading = Promise.all([addCss('/vendor/xterm.css'), addScript('/vendor/xterm.js')])
    .then(() => addScript('/vendor/addon-fit.js'))
    .catch((err) => { xtermLoading = null; throw err; });
  return xtermLoading;
}

// ---------------------------------------------------------------------------
// Per-browser preferences. Storage can be unavailable (private mode), in which
// case nothing is remembered and everything still works.
// ---------------------------------------------------------------------------
function readPref(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (_) { return fallback; }
}

function writePref(key, value) {
  try {
    if (value === null || value === undefined || value === '') localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) { /* storage unavailable */ }
}

// Login name and keep-session per device live on the manager, so every
// browser and the background health checks share them. Earlier versions kept
// them in this browser; loadDevices() moves those up once (migrateLocalLogins).
let deviceSettingsById = {};
const pendingSettingSaves = new Map(); // deviceId -> timer

function savedSshUser(deviceId) {
  return (deviceSettingsById[deviceId] || {}).user || '';
}

function savedPersist(deviceId) {
  return (deviceSettingsById[deviceId] || {}).persist === true;
}

// One time per browser: hand the manager any login names (and "keep session"
// choices) saved here by the old version, then forget them, so a name cleared
// elsewhere can't come back. A device whose hand-over fails (offline manager,
// say) keeps its local copy and is tried again next time.
let migratingLogins = false;
// Resolves to true when a row now shows something other than it was drawn with.
async function migrateLocalLogins(devices) {
  if (migratingLogins || readPref('deviceSettingsMigrated', false)) return false;
  migratingLogins = true;
  let allDone = true;
  let rowsChanged = false;
  const localKeys = (id) => [`sshUser:${id}`, `sshPersist:${id}`];
  try {
    // Every row shows its old value straight away (the rows are drawn right
    // after this call); the hand-overs then go one at a time.
    const work = devices.map((device) => {
      let user = '';
      try { user = localStorage.getItem(`sshUser:${device.id}`) || ''; } catch (_) { /* unavailable */ }
      const persist = readPref(`sshPersist:${device.id}`, false) === true;
      if (!(user || persist) || deviceSettingsById[device.id]) return { device, shown: null };
      const shown = { user, persist };
      deviceSettingsById[device.id] = shown;
      return { device, shown };
    });
    for (const { device, shown } of work) {
      // Edited in the meantime: that save covers it.
      if (shown && deviceSettingsById[device.id] === shown) {
        let ok = await sendDeviceSettings(device.id, shown.user, shown.persist, { quiet: true, onlyIf: shown });
        if (ok === 'rejected' && shown.user && deviceSettingsById[device.id] === shown) {
          // Old versions accepted any name; the manager refuses this one.
          // Keep the "keep session" choice without it, and say so.
          const without = { user: '', persist: shown.persist };
          deviceSettingsById[device.id] = without;
          rowsChanged = true;
          ok = shown.persist ? await sendDeviceSettings(device.id, '', true, { quiet: true, onlyIf: without }) : true;
          if (ok === true) {
            showToast(`Dropped the saved login "${shown.user}" for ${device.name || device.id}: not a valid SSH user name`, 'error', 7000);
          } else if (deviceSettingsById[device.id] === without) {
            delete deviceSettingsById[device.id];
          }
        }
        if (ok !== true) {
          // Undo only what we showed: not a value typed in the meantime.
          if (deviceSettingsById[device.id] === shown) { delete deviceSettingsById[device.id]; rowsChanged = true; }
          // Offline and the like: try again next time. A name the manager
          // refuses (old versions accepted anything) never will be: drop it.
          if (ok !== 'rejected') { allDone = false; continue; }
        }
      }
      try { localKeys(device.id).forEach(k => localStorage.removeItem(k)); } catch (_) { /* unavailable */ }
    }
    if (allDone) {
      // Leftovers for devices that aren't listed any more.
      try {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('sshUser:') || key.startsWith('sshPersist:')) localStorage.removeItem(key);
        }
      } catch (_) { /* unavailable */ }
      writePref('deviceSettingsMigrated', true);
    }
  } finally {
    migratingLogins = false;
  }
  return rowsChanged;
}

// `onlyIf`: apply the manager's answer only if the row still shows that
// value (nothing was typed while the save was on its way).
async function sendDeviceSettings(deviceId, user, persist, { quiet = false, onlyIf = null } = {}) {
  try {
    const res = await api(`/api/remote-hosts/${encodeURIComponent(deviceId)}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user, persist })
    });
    const body = await res.json();
    if (!res.ok) {
      const e = new Error(body.error || `HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    if (!onlyIf || deviceSettingsById[deviceId] === onlyIf) {
      deviceSettingsById[deviceId] = { user: body.settings.user || '', persist: body.settings.persist === true };
    }
    return true;
  } catch (err) {
    if (!quiet && err.message !== 'Unauthorized') showToast(`Couldn't save settings: ${err.message}`, 'error');
    // 'rejected': the manager refused the value itself (not a passing failure).
    return err.status === 400 ? 'rejected' : false;
  }
}

// Saves to the manager after a short pause in typing (or at once with `now`,
// e.g. when connecting); the row shows the new value meanwhile.
function saveDeviceSettings(deviceId, user, persist, { now = false, onSaved } = {}) {
  deviceSettingsById[deviceId] = { user, persist };
  clearTimeout(pendingSettingSaves.get(deviceId));
  const send = () => {
    pendingSettingSaves.delete(deviceId);
    sendDeviceSettings(deviceId, user, persist).then(ok => { if (ok === true && onSaved) onSaved(); });
  };
  if (now) send();
  else pendingSettingSaves.set(deviceId, setTimeout(send, 700));
}
const defaultFontSize = () => (window.innerWidth < 640 ? 12 : 14);
const savedFontSize = (deviceId) => readPref(`termFont:${deviceId}`, defaultFontSize());

function recentTerminals() {
  const list = readPref('recentTerminals', []);
  return Array.isArray(list) ? list.filter(r => r && typeof r.id === 'string') : [];
}

function rememberRecent(device, user, persist, command) {
  const entry = {
    id: device.id, name: device.name, user: user || '', persist: Boolean(persist),
    commandId: command ? command.id : null
  };
  const rest = recentTerminals().filter(r =>
    !(r.id === entry.id && r.user === entry.user && (r.commandId || null) === entry.commandId));
  writePref('recentTerminals', [entry, ...rest].slice(0, MAX_RECENT));
}

function formatLastSeen(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 60) return `seen ${Math.max(mins, 1)}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `seen ${hours}h ago`;
  return `seen ${Math.round(hours / 24)}d ago`;
}

// ---------------------------------------------------------------------------
// Devices modal
// ---------------------------------------------------------------------------
function openDevicesModal() {
  devicesModal.classList.remove('hidden');
  loadDevices(false);
}

function closeDevicesModal() {
  devicesModal.classList.add('hidden');
}

async function loadDevices(fresh) {
  const list = document.getElementById('devicesList');
  const notice = document.getElementById('devicesNotice');
  list.textContent = '';
  const loading = document.createElement('div');
  loading.className = 'devices-empty';
  loading.textContent = 'Loading devices…';
  list.appendChild(loading);

  let data;
  try {
    const [hostsRes, commandsRes] = await Promise.all([
      api(`/api/remote-hosts${fresh ? '?refresh=1' : ''}`),
      api('/api/quick-commands')
    ]);
    data = await hostsRes.json();
    quickCommandsByDevice = commandsRes.ok ? await commandsRes.json() : {};
    deviceSettingsById = Object.fromEntries(Object.entries(data.settings || {})
      .map(([id, v]) => [id, { user: v.user || '', persist: v.persist === true }]));
  } catch (err) {
    loading.textContent = `Could not load devices: ${err.message}`;
    return;
  }

  terminalEnabled = Boolean(data.terminal && data.terminal.enabled);
  currentDevices = Array.isArray(data.devices) ? data.devices : [];
  const notices = [];
  if (!terminalEnabled && data.terminal && data.terminal.reason) notices.push(data.terminal.reason);
  if (data.error) notices.push(data.error);
  notice.textContent = notices.join(' ');
  notice.classList.toggle('hidden', notices.length === 0);

  renderRecent();

  list.textContent = '';
  if (currentDevices.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'devices-empty';
    empty.textContent = data.error ? 'No devices to show.' : 'No devices found on this tailnet.';
    list.appendChild(empty);
    return;
  }
  const drawn = currentDevices;
  migrateLocalLogins(drawn).then((changed) => {
    // Redraw (once) if a migrated value had to change and the list is unchanged.
    if (!changed || currentDevices !== drawn) return;
    list.textContent = '';
    drawn.forEach(device => list.appendChild(renderDeviceRow(device, { freshHealth: false })));
  });
  currentDevices.forEach(device => list.appendChild(renderDeviceRow(device, { freshHealth: fresh })));
}

// ---------------------------------------------------------------------------
// Device health line (server side: remote-hosts/health.js)
// ---------------------------------------------------------------------------
function formatKb(kb) {
  if (!Number.isFinite(kb)) return '?';
  const gb = kb / (1024 * 1024);
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`;
}

function formatDuration(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d) return `${d}d ${h}h`;
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

// '' / 'warn' / 'bad' by thresholds.
const level = (value, warnAt, badAt) => (value >= badAt ? 'bad' : value >= warnAt ? 'warn' : '');

function renderHealth(el, result) {
  el.textContent = '';
  el.className = 'device-health';
  if (!result || !result.ok) {
    el.classList.add('device-health-error');
    el.textContent = (result && result.error) || 'Health unavailable.';
    return;
  }
  const h = result.health;
  const chip = (text, kind = '', title = '') => {
    const c = document.createElement('span');
    c.className = `health-chip ${kind}`;
    c.textContent = text;
    if (title) c.title = title;
    el.appendChild(c);
  };
  const writable = (h.disks || []).filter(d => !d.readOnly);
  if (writable.length) {
    const d = writable[0]; // fullest
    chip(`Disk ${d.usePct}%`, level(d.usePct, 80, 90),
      writable.map(x => `${x.mount}: ${x.usePct}% used, ${formatKb(x.availKb)} free`).join('\n'));
  }
  if (h.memUsedPct !== undefined) chip(`Mem ${h.memUsedPct}%`, level(h.memUsedPct, 85, 95), `${formatKb(h.memAvailKb)} available of ${formatKb(h.memTotalKb)}`);
  if (h.tempC !== undefined && h.tempC !== null) chip(`${Math.round(h.tempC)}°C`, level(h.tempC, 70, 80));
  if (h.load1 !== undefined && h.load1 !== null && h.cpus) chip(`Load ${h.load1}`, level(h.load1 / h.cpus, 0.9, 1.5), `${h.cpus} CPU cores`);
  if (h.uptimeSec !== undefined && h.uptimeSec !== null) chip(`Up ${formatDuration(h.uptimeSec)}`);
  if (h.rebootRequired) chip('Reboot needed', 'warn', 'Installed updates need a restart');
  if (h.updates && h.updates.total) {
    const sec = h.updates.security;
    chip(`${h.updates.total} update${h.updates.total === 1 ? '' : 's'}${sec ? ` (${sec} security)` : ''}`, sec ? 'bad' : '');
  }
  if (!el.childNodes.length) el.textContent = 'No health details reported.';
}

async function loadDeviceHealth(device, el, { fresh = false } = {}) {
  el.className = 'device-health device-health-pending';
  el.textContent = 'Checking health…';
  try {
    const res = await api(`/api/remote-hosts/${encodeURIComponent(device.id)}/health${fresh ? '?fresh=1' : ''}`);
    renderHealth(el, await res.json());
  } catch (err) {
    if (err.message !== 'Unauthorized') renderHealth(el, { ok: false, error: `Health unavailable: ${err.message}` });
  }
}

// One-tap reconnects to the devices used most recently on this browser.
function renderRecent() {
  const section = document.getElementById('devicesRecent');
  const list = document.getElementById('devicesRecentList');
  list.textContent = '';
  const recent = recentTerminals()
    .map(r => ({
      ...r,
      device: currentDevices.find(d => d.id === r.id),
      command: r.commandId ? findQuickCommand(r.id, r.commandId) : null
    }))
    // Drop entries whose device left the tailnet or whose command was deleted.
    .filter(r => r.device && (!r.commandId || r.command));
  section.classList.toggle('hidden', !terminalEnabled || recent.length === 0);

  for (const r of recent) {
    const chip = document.createElement('button');
    chip.className = 'recent-chip';
    chip.disabled = !r.device.online;
    chip.title = r.device.online ? `Connect to ${r.device.name}` : `${r.device.name} is offline`;
    const dot = document.createElement('span');
    dot.className = `device-dot ${r.device.online ? 'online' : 'offline'}`;
    const label = document.createElement('span');
    label.textContent = r.command
      ? `▶ ${r.command.label} · ${r.device.name}`
      : `${r.user ? `${r.user}@` : ''}${r.device.name}`;
    chip.append(dot, label);
    if (r.persist && !r.command) {
      const tag = document.createElement('span');
      tag.className = 'recent-chip-tag';
      tag.textContent = 'tmux';
      chip.appendChild(tag);
    }
    chip.addEventListener('click', () => {
      closeDevicesModal();
      openTerminal({ device: r.device, user: r.user, persist: r.persist, command: r.command });
    });
    list.appendChild(chip);
  }
}

function findQuickCommand(deviceId, commandId) {
  return (quickCommandsByDevice[deviceId] || []).find(c => c.id === commandId) || null;
}

// Save a device's whole list; the manager assigns IDs to new entries.
async function saveQuickCommands(deviceId, commands) {
  const res = await api(`/api/quick-commands/${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commands })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) throw new Error(body.error || `Save failed (${res.status})`);
  quickCommandsByDevice[deviceId] = body.commands;
  return body.commands;
}

// Phones and tablets show up on the tailnet but don't run an SSH server.
const NO_SSH_OS = new Set(['android', 'ios', 'ipados']);

function connectionSummary(user, persist) {
  return [user ? `as ${user}` : '', persist ? 'keep session' : ''].filter(Boolean).join(' · ');
}

// A compact row: name, address and a Connect button. The login name and "Keep
// session" sit behind the ⚙ button, since they're set once per device and then
// remembered (shown as a summary line under the address).
function renderDeviceRow(device, { freshHealth = false } = {}) {
  const row = document.createElement('div');
  row.className = 'device-row';
  const sshCapable = !NO_SSH_OS.has(String(device.os).toLowerCase());

  const main = document.createElement('div');
  main.className = 'device-main';

  const info = document.createElement('div');
  info.className = 'device-info';

  const title = document.createElement('div');
  title.className = 'device-title';
  const dot = document.createElement('span');
  dot.className = `device-dot ${device.online ? 'online' : 'offline'}`;
  dot.title = device.online ? 'Online' : 'Offline';
  const name = document.createElement('span');
  name.className = 'device-name';
  name.textContent = device.name;
  title.append(dot, name);
  if (device.self) {
    const tag = document.createElement('span');
    tag.className = 'device-tag';
    tag.textContent = 'this machine';
    title.appendChild(tag);
  }
  if (device.tailscaleSsh) {
    const tag = document.createElement('span');
    tag.className = 'device-tag device-tag-ssh';
    tag.textContent = 'Tailscale SSH';
    tag.title = 'Signs in with your tailnet identity; no SSH key needed';
    title.appendChild(tag);
  }

  const meta = document.createElement('div');
  meta.className = 'device-meta';
  meta.textContent = [device.address, device.os, device.online ? '' : formatLastSeen(device.lastSeen)]
    .filter(Boolean).join(' · ');
  if (device.dnsName) meta.title = device.dnsName;

  const summary = document.createElement('div');
  summary.className = 'device-summary';
  const health = document.createElement('div');
  health.className = 'device-health hidden';
  info.append(title, meta, summary, health);
  main.appendChild(info);
  row.appendChild(main);

  if (!sshCapable) {
    const note = document.createElement('span');
    note.className = 'device-no-ssh';
    note.textContent = 'no SSH';
    note.title = 'Phones and tablets don\'t run an SSH server';
    main.appendChild(note);
    return row;
  }

  const user = document.createElement('input');
  user.type = 'text';
  user.className = 'form-input device-user';
  user.placeholder = 'login name';
  user.autocapitalize = 'off';
  user.setAttribute('autocorrect', 'off');
  user.autocomplete = 'off';
  user.spellcheck = false;
  user.value = savedSshUser(device.id);
  user.title = 'SSH login name. Blank uses ~/.ssh/config or the manager\'s own user.';

  const keep = document.createElement('label');
  keep.className = 'device-keep';
  keep.title = 'Run the shell in tmux on the device, so it keeps running if you disconnect ' +
    '(phone locked, app switched) and you pick up where you left off';
  const keepBox = document.createElement('input');
  keepBox.type = 'checkbox';
  keepBox.checked = savedPersist(device.id);
  keep.append(keepBox, document.createTextNode(' Keep session (tmux)'));

  const updateSummary = () => {
    summary.textContent = connectionSummary(user.value.trim(), keepBox.checked);
  };
  updateSummary();
  const canCheckHealth = terminalEnabled && device.online;
  if (canCheckHealth) loadDeviceHealth(device, health, { fresh: freshHealth });
  const save = ({ now = false } = {}) => {
    const login = user.value.trim();
    // A changed login name changes what the health check can reach.
    const loginChanged = login !== savedSshUser(device.id);
    saveDeviceSettings(device.id, login, keepBox.checked, {
      now,
      onSaved: loginChanged && canCheckHealth && !device.self ? () => loadDeviceHealth(device, health, { fresh: true }) : null
    });
    updateSummary();
  };
  user.addEventListener('input', () => save());
  keepBox.addEventListener('change', () => save());

  const options = document.createElement('div');
  options.className = 'device-options hidden';
  options.append(user, keep);

  const settings = document.createElement('button');
  settings.className = 'btn btn-secondary btn-sm device-settings';
  settings.textContent = '⚙';
  settings.title = 'Login name and session options';
  settings.setAttribute('aria-label', 'Connection options');
  settings.addEventListener('click', () => {
    const show = options.classList.contains('hidden');
    options.classList.toggle('hidden', !show);
    settings.classList.toggle('active', show);
    if (show) user.focus();
  });

  const connect = document.createElement('button');
  connect.className = 'btn btn-primary btn-sm device-connect';
  connect.textContent = 'Connect';
  connect.disabled = !terminalEnabled || !device.online;
  if (!device.online) connect.title = 'Device is offline';
  const go = () => {
    if (connect.disabled) return;
    save({ now: true });
    closeDevicesModal();
    openTerminal({ device, user: user.value.trim(), persist: keepBox.checked });
  };
  connect.addEventListener('click', go);
  user.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });

  const actions = document.createElement('div');
  actions.className = 'device-actions';
  actions.append(settings, connect);
  main.appendChild(actions);

  // One-tap buttons for this device's saved commands.
  const quick = document.createElement('div');
  quick.className = 'device-quick';
  const editor = document.createElement('div');
  editor.className = 'quick-editor';

  const renderQuick = () => {
    const commands = quickCommandsByDevice[device.id] || [];
    quick.textContent = '';
    quick.classList.toggle('hidden', commands.length === 0);
    for (const cmd of commands) {
      const btn = document.createElement('button');
      btn.className = 'quick-chip';
      btn.textContent = `▶ ${cmd.label}`;
      btn.title = cmd.command;
      btn.disabled = connect.disabled;
      btn.addEventListener('click', () => {
        save({ now: true });
        closeDevicesModal();
        openTerminal({ device, user: user.value.trim(), persist: false, command: cmd });
      });
      quick.appendChild(btn);
    }
    renderQuickEditor(device, editor, renderQuick);
  };
  renderQuick();

  row.appendChild(quick);
  options.appendChild(editor);
  row.appendChild(options);
  return row;
}

// Add / remove quick commands for a device, inside its ⚙ panel.
function renderQuickEditor(device, editor, onChange) {
  const commands = quickCommandsByDevice[device.id] || [];
  editor.textContent = '';

  const heading = document.createElement('div');
  heading.className = 'devices-section-label';
  heading.textContent = 'Quick commands';
  editor.appendChild(heading);

  const persist = async (next, okMessage) => {
    try {
      await saveQuickCommands(device.id, next);
      onChange();
      if (okMessage) showToast(okMessage, 'success', 2000);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  for (const cmd of commands) {
    const item = document.createElement('div');
    item.className = 'quick-item';
    const text = document.createElement('div');
    text.className = 'quick-item-text';
    const label = document.createElement('div');
    label.className = 'quick-item-label';
    label.textContent = cmd.label;
    const code = document.createElement('code');
    code.textContent = cmd.command;
    text.append(label, code);
    const remove = document.createElement('button');
    remove.className = 'btn btn-secondary btn-sm quick-remove';
    remove.textContent = '✕';
    remove.title = `Remove "${cmd.label}"`;
    remove.addEventListener('click', () => {
      if (!confirm(`Remove the quick command "${cmd.label}"?`)) return;
      persist(commands.filter(c => c.id !== cmd.id), 'Quick command removed');
    });
    item.append(text, remove);
    editor.appendChild(item);
  }

  const form = document.createElement('form');
  form.className = 'quick-add';
  const labelInput = document.createElement('input');
  labelInput.className = 'form-input';
  labelInput.placeholder = 'Name, e.g. RCON console';
  labelInput.maxLength = 40;
  const commandInput = document.createElement('input');
  commandInput.className = 'form-input quick-add-command';
  commandInput.placeholder = 'Command, e.g. mcrcon -H 127.0.0.1 -P 25575 -p …';
  commandInput.autocapitalize = 'off';
  commandInput.setAttribute('autocorrect', 'off');
  commandInput.spellcheck = false;
  commandInput.maxLength = 1000;
  const add = document.createElement('button');
  add.type = 'submit';
  add.className = 'btn btn-success btn-sm';
  add.textContent = 'Add';
  form.append(labelInput, commandInput, add);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const label = labelInput.value.trim();
    const command = commandInput.value.trim();
    if (!label || !command) {
      showToast('Give the command a name and the command to run.', 'error');
      return;
    }
    persist([...commands, { label, command }], `Added "${label}"`);
  });
  editor.appendChild(form);

  const hint = document.createElement('small');
  hint.className = 'quick-hint';
  hint.textContent = 'Runs on the device in place of a shell; the session ends when the command exits. ' +
    'Saved on the manager (owner-only file), so it shows up on all your devices.';
  editor.appendChild(hint);
}

// ---------------------------------------------------------------------------
// Extra keys: what a phone keyboard lacks. Arrows follow the terminal's cursor
// mode (vim and less switch it), and Ctrl/Alt latch until the next typed key.
// ---------------------------------------------------------------------------
const EXTRA_KEYS = [
  { label: '🔑', action: () => openPasswordEntry(), className: 'terminal-key-action', title: 'Type a password privately' },
  { label: 'Select', action: () => openSelectMode(), className: 'terminal-key-action' },
  { label: 'Paste', action: () => pasteIntoTerminal(), className: 'terminal-key-action' },
  { label: 'Esc', send: '\x1b' },
  { label: 'Tab', send: '\t' },
  { label: 'Ctrl', modifier: 'ctrl' },
  { label: 'Alt', modifier: 'alt' },
  { label: '←', cursor: 'D', repeat: true },
  { label: '↑', cursor: 'A', repeat: true },
  { label: '↓', cursor: 'B', repeat: true },
  { label: '→', cursor: 'C', repeat: true },
  { label: 'Home', cursor: 'H' },
  { label: 'End', cursor: 'F' },
  { label: 'PgUp', send: '\x1b[5~', repeat: true },
  { label: 'PgDn', send: '\x1b[6~', repeat: true },
  { label: '|', send: '|' },
  { label: '~', send: '~' },
  { label: '/', send: '/' },
  { label: '-', send: '-' },
  { label: '_', send: '_' },
  { label: ':', send: ':' }
];

function keySequence(key) {
  if (key.cursor) {
    const app = terminalState && terminalState.term.modes &&
      terminalState.term.modes.applicationCursorKeysMode;
    return (app ? '\x1bO' : '\x1b[') + key.cursor;
  }
  return key.send;
}

// Ctrl+<key> as the byte a real keyboard would send: Ctrl+C is 0x03, etc.
function applyModifiers(data) {
  if (!modifiers.ctrl && !modifiers.alt) return data;
  let first = data[0];
  const rest = data.slice(1);
  if (modifiers.ctrl) {
    const code = first.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) first = String.fromCharCode(code - 64); // @ A-Z [ \ ] ^ _
    else if (first === ' ') first = '\x00';
    else if (first === '?') first = '\x7f';
  }
  if (modifiers.alt) first = '\x1b' + first;
  setModifier('ctrl', false);
  setModifier('alt', false);
  return first + rest;
}

function setModifier(name, on) {
  modifiers[name] = on;
  const btn = document.querySelector(`.terminal-key[data-modifier="${name}"]`);
  if (btn) btn.classList.toggle('active', on);
}

function renderExtraKeys() {
  const bar = document.getElementById('terminalKeys');
  bar.textContent = '';
  for (const key of EXTRA_KEYS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'terminal-key';
    btn.textContent = key.label;
    btn.tabIndex = -1;
    if (key.modifier) btn.dataset.modifier = key.modifier;
    if (key.className) btn.classList.add(key.className);
    if (key.title) btn.title = key.title;

    // Clipboard access needs a "user activation", which a touch pointerdown
    // isn't (the tap only counts once the finger lifts), so these use click.
    if (key.action) {
      btn.addEventListener('pointerdown', (e) => e.preventDefault());
      btn.addEventListener('click', key.action);
      bar.appendChild(btn);
      continue;
    }

    let repeatTimer = null;
    const stopRepeat = () => {
      clearTimeout(repeatTimer);
      clearInterval(repeatTimer);
      repeatTimer = null;
    };
    // pointerdown + preventDefault: act immediately and keep focus in the
    // terminal, so the phone keyboard doesn't close on every tap.
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (key.modifier) {
        setModifier(key.modifier, !modifiers[key.modifier]);
        return;
      }
      sendInput(keySequence(key));
      if (key.repeat) {
        repeatTimer = setTimeout(() => {
          repeatTimer = setInterval(() => sendInput(keySequence(key)), KEY_REPEAT_INTERVAL_MS);
        }, KEY_REPEAT_DELAY_MS);
      }
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => btn.addEventListener(ev, stopRepeat));
    bar.appendChild(btn);
  }
}

// ---------------------------------------------------------------------------
// Copy & paste. xterm.js draws text that a phone's long-press selection can't
// reach, and on plain http the browser won't let a page read the clipboard, so:
// Select shows the terminal's text as ordinary selectable text, and Paste falls
// back to a box you paste into with the phone's own menu.
// ---------------------------------------------------------------------------
function terminalText() {
  const s = terminalState;
  if (!s) return '';
  const buffer = s.term.buffer.active;
  const lines = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    // Trim trailing blanks only at the end of a logical line: when the next row
    // continues this one, a space in the last column is part of the text
    // ("echo hello " + "world" must not become "echo helloworld").
    const next = buffer.getLine(i + 1);
    const continues = Boolean(next && next.isWrapped);
    let text = line.translateToString(!continues);
    // xterm only trims cells that were never written; drop written trailing
    // spaces too, as desktop terminals do when copying.
    if (!continues) text = text.replace(/[ \t]+$/, '');
    // A wrapped line continues the previous one rather than starting a new one.
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

async function copyText(text) {
  if (!text) {
    showToast('Nothing to copy', 'info', 2000);
    return false;
  }
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied', 'success', 1500);
      return true;
    } catch (_) { /* fall through to the legacy path */ }
  }
  // Plain http: the async clipboard API is unavailable, but copying a selected
  // textarea still works inside a tap.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
  ta.remove();
  showToast(ok ? 'Copied' : 'Copy was blocked; long-press the text and copy instead.',
    ok ? 'success' : 'error', ok ? 1500 : 4000);
  return ok;
}

function openSelectMode() {
  const s = terminalState;
  if (!s) return;
  // On a desktop, text already selected with the mouse is copied straight away.
  if (s.term.hasSelection()) {
    copyText(s.term.getSelection());
    s.term.clearSelection();
    return;
  }
  const pre = document.getElementById('terminalSelectText');
  pre.textContent = terminalText();
  pre.style.fontSize = `${s.term.options.fontSize}px`;
  document.getElementById('terminalSelect').classList.remove('hidden');
  if (document.activeElement) document.activeElement.blur(); // put the keyboard away
  pre.scrollTop = pre.scrollHeight; // newest output, like the terminal
}

function closeOverlays() {
  document.getElementById('terminalSelect').classList.add('hidden');
  document.getElementById('terminalPaste').classList.add('hidden');
  closePasswordEntry();
  window.getSelection().removeAllRanges();
  if (terminalState) terminalState.term.focus();
}

function sendPaste(text) {
  if (!terminalState || !text) return;
  // term.paste() applies bracketed-paste mode when the program asked for it, so
  // a pasted block isn't run line by line in shells and editors that support it.
  terminalState.term.paste(text);
}

async function pasteIntoTerminal() {
  if (!terminalState) return;
  if (navigator.clipboard && navigator.clipboard.readText && window.isSecureContext) {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        sendPaste(text);
        terminalState.term.focus();
        return;
      }
    } catch (_) { /* permission denied: use the paste box */ }
  }
  const input = document.getElementById('terminalPasteInput');
  input.value = '';
  document.getElementById('terminalPaste').classList.remove('hidden');
  input.focus();
}

// ---------------------------------------------------------------------------
// Passwords. Typing into the terminal goes through the phone keyboard's
// prediction, which can change or add characters and draws what you type at
// the cursor (even where sudo hides it). A password field gets no prediction,
// suggestions or learning, so passwords go through one instead.
// ---------------------------------------------------------------------------

// The cursor line looks like a password prompt: "[sudo] password for tj: ",
// "tj@host's password: ", "Enter passphrase for key '...': ", "Password: ".
const PASSWORD_PROMPT = /(password|passphrase|passcode|\bpin\b)[^\n]{0,60}:\s*$/i;

function cursorLineText(term) {
  const buffer = term.buffer.active;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  return line ? line.translateToString(true) : '';
}

function updatePasswordHint() {
  const s = terminalState;
  const hint = document.getElementById('terminalPasswordHint');
  const entryOpen = !document.getElementById('terminalPassword').classList.contains('hidden');
  const prompting = Boolean(s) && PASSWORD_PROMPT.test(cursorLineText(s.term));
  hint.classList.toggle('hidden', !prompting || entryOpen);
}

function openPasswordEntry() {
  if (!terminalState) return;
  const input = document.getElementById('terminalPasswordInput');
  input.value = '';
  input.type = 'password';
  document.getElementById('terminalPasswordHint').classList.add('hidden');
  document.getElementById('terminalPassword').classList.remove('hidden');
  input.focus();
}

function closePasswordEntry() {
  const input = document.getElementById('terminalPasswordInput');
  input.value = '';
  input.type = 'password';
  document.getElementById('terminalPassword').classList.add('hidden');
}

function sendPassword() {
  const input = document.getElementById('terminalPasswordInput');
  const value = input.value;
  closePasswordEntry();
  // Raw keystrokes, not term.paste(): a bracketed paste would leave the
  // password sitting at a shell prompt instead of answering sudo.
  sendInput(value + '\r');
  if (terminalState) terminalState.term.focus();
  updatePasswordHint();
}

function setExtraKeysVisible(visible) {
  document.getElementById('terminalKeys').classList.toggle('hidden', !visible);
  document.getElementById('terminalKeysToggle').classList.toggle('active', visible);
  writePref('termKeysVisible', visible);
  refitTerminal();
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------
function setTerminalStatus(text, kind) {
  const el = document.getElementById('terminalStatus');
  el.textContent = text;
  el.className = `terminal-status ${kind || ''}`;
}

function sendInput(data) {
  const s = terminalState;
  if (s && s.socket && s.socket.readyState === WebSocket.OPEN) {
    s.socket.send(JSON.stringify({ type: 'input', data }));
  }
}

function refitTerminal() {
  if (!terminalState) return;
  try { terminalState.fit.fit(); } catch (_) { /* not laid out yet */ }
}

// Keep the terminal inside the part of the screen the on-screen keyboard leaves
// visible. iOS (and Android without interactive-widget support) shrink only the
// visual viewport, so the bottom of a full-height terminal ends up behind the
// keyboard; size the overlay to the visual viewport instead.
function fitToVisualViewport() {
  const vv = window.visualViewport;
  if (!vv || terminalModal.classList.contains('hidden')) return;
  terminalModal.style.top = `${vv.offsetTop}px`;
  terminalModal.style.height = `${vv.height}px`;
  terminalModal.style.bottom = 'auto';
  refitTerminal();
}

function resetViewportFit() {
  terminalModal.style.top = '';
  terminalModal.style.height = '';
  terminalModal.style.bottom = '';
}

function setFontSize(size) {
  const s = terminalState;
  if (!s) return;
  const next = Math.max(FONT_MIN, Math.min(FONT_MAX, size));
  s.term.options.fontSize = next;
  writePref(`termFont:${s.target.device.id}`, next === defaultFontSize() ? null : next);
  refitTerminal();
}

// ---------------------------------------------------------------------------
// Touch: swipe to scroll, flick for momentum, pinch to zoom.
//
// xterm.js only scrolls its own scrollback on touch, from a listener that can't
// always stop the browser, so swipes also scrolled the page behind it, and did
// nothing at all in full-screen programs (tmux, less, vim) or ones using the
// mouse. Its wheel handling covers every case (scrollback, mouse reports,
// arrow keys for full-screen programs), so swipes are turned into wheel events.
// ---------------------------------------------------------------------------
const FLICK_MIN_SPEED = 0.25;   // px per ms; slower releases just stop
const FLICK_FRICTION = 0.95;    // per animation frame
const PINCH_STEP = 1.15;        // finger-distance ratio per font-size step

const gesture = { lastY: 0, lastX: 0, samples: [], dragging: false, pinch: null, flick: null };

function wheelTerminal(deltaY, x, y) {
  const s = terminalState;
  if (!s || !s.term.element || !deltaY) return;
  s.term.element.dispatchEvent(new WheelEvent('wheel', {
    deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL, clientX: x, clientY: y,
    bubbles: true, cancelable: true
  }));
}

function stopFlick() {
  if (gesture.flick) cancelAnimationFrame(gesture.flick.frame);
  gesture.flick = null;
}

function touchDistance(t) {
  return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
}

function onTerminalTouchStart(e) {
  if (!terminalState) return;
  stopFlick();
  // Ours alone: xterm's own touch handlers would scroll a second time.
  e.stopPropagation();
  seedGesture(e);
}

// (Re)start from the fingers now down: two pinch, one drags, more do
// nothing. Also when a finger lifts and others stay, so a drag never
// continues from a lifted finger's old position.
function seedGesture(e) {
  gesture.pinch = null;
  if (e.touches.length === 2) {
    gesture.pinch = { start: touchDistance(e.touches), size: terminalState.term.options.fontSize };
    gesture.dragging = false;
    gesture.samples = [];
  } else if (e.touches.length === 1) {
    seedDrag(e.touches[0], e.timeStamp);
  } else {
    gesture.dragging = false;
    gesture.samples = [];
  }
}

// Start a one-finger drag from this touch (also after a pinch's second
// finger lifts, so the drag doesn't use the other finger's old position).
function seedDrag(t, time) {
  gesture.lastY = t.clientY;
  gesture.lastX = t.clientX;
  gesture.samples = [{ y: t.clientY, time }];
  gesture.dragging = false;
}

function onTerminalTouchMove(e) {
  if (!terminalState) return;
  e.stopPropagation();
  // Never let the page or the browser's zoom take the gesture.
  e.preventDefault();
  if (gesture.pinch && e.touches.length === 2) {
    const steps = Math.round(Math.log(touchDistance(e.touches) / gesture.pinch.start) / Math.log(PINCH_STEP));
    const size = gesture.pinch.size + steps;
    if (size !== terminalState.term.options.fontSize) setFontSize(size);
    return;
  }
  if (e.touches.length !== 1 || !gesture.samples.length) return;
  const t = e.touches[0];
  const dy = gesture.lastY - t.clientY; // finger up = content moves up = later lines
  if (!gesture.dragging && Math.abs(t.clientY - gesture.samples[0].y) < 6) return; // still a tap
  gesture.dragging = true;
  gesture.lastY = t.clientY;
  gesture.lastX = t.clientX;
  gesture.samples.push({ y: t.clientY, time: e.timeStamp });
  if (gesture.samples.length > 6) gesture.samples.shift();
  wheelTerminal(dy, t.clientX, t.clientY);
}

function onTerminalTouchEnd(e) {
  if (!terminalState) return;
  e.stopPropagation();
  if (e.touches.length) {
    seedGesture(e);
    return;
  }
  gesture.pinch = null;
  if (!gesture.dragging) return;
  gesture.dragging = false;
  // A flick keeps scrolling and slows down, like any other list on the phone.
  const first = gesture.samples[0];
  const last = gesture.samples[gesture.samples.length - 1];
  const elapsed = last.time - first.time;
  if (elapsed <= 0 || e.timeStamp - last.time > 80) return; // finger rested before lifting
  let velocity = (first.y - last.y) / elapsed;
  if (Math.abs(velocity) < FLICK_MIN_SPEED) return;
  const x = gesture.lastX;
  const y = gesture.lastY;
  let previous = performance.now();
  const step = (now) => {
    const dt = now - previous;
    previous = now;
    wheelTerminal(velocity * dt, x, y);
    velocity *= Math.pow(FLICK_FRICTION, dt / 16);
    if (Math.abs(velocity) < 0.02 || !terminalState) { gesture.flick = null; return; }
    gesture.flick.frame = requestAnimationFrame(step);
  };
  gesture.flick = { frame: requestAnimationFrame(step) };
}

// "↓" appears while you're scrolled up into the history.
function updateScrollBottomButton() {
  const s = terminalState;
  const btn = document.getElementById('terminalScrollBottom');
  if (!s) { btn.classList.add('hidden'); return; }
  const buffer = s.term.buffer.active;
  btn.classList.toggle('hidden', buffer.viewportY >= buffer.baseY);
}

async function openTerminal(target) {
  closeTerminal();
  const { device, user, persist, command } = target;
  rememberRecent(device, user, persist, command);
  document.getElementById('terminalTitle').textContent = command
    ? `${command.label} · ${device.name}`
    : `${user ? `${user}@` : ''}${device.name}${persist ? ' (tmux)' : ''}`;
  setTerminalStatus('Connecting…', 'pending');
  terminalModal.classList.remove('hidden');
  // Lock the dashboard behind the terminal so nothing can scroll it.
  document.documentElement.classList.add('terminal-open');
  fitToVisualViewport();

  try {
    await loadXterm();
  } catch (err) {
    setTerminalStatus(err.message, 'error');
    return;
  }

  const container = document.getElementById('terminalContainer');
  container.textContent = '';
  const term = new window.Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: savedFontSize(device.id),
    scrollback: 5000,
    theme: { background: '#1e1e1e' }
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(container);

  // Phone keyboards otherwise capitalize the first letter and "correct" commands.
  if (term.textarea) {
    term.textarea.setAttribute('autocapitalize', 'off');
    term.textarea.setAttribute('autocorrect', 'off');
    term.textarea.setAttribute('autocomplete', 'off');
    term.textarea.setAttribute('spellcheck', 'false');
  }

  const state = { term, fit, target, socket: null, exited: false };
  terminalState = state;
  refitTerminal();
  // The monospace font may still be loading; measure again once it is.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(refitTerminal);
  term.focus();

  term.onData((data) => sendInput(applyModifiers(data)));
  term.onWriteParsed(updatePasswordHint);
  term.onCursorMove(updatePasswordHint);
  // xterm's onScroll only fires for new output, not when you scroll the view.
  term.onWriteParsed(updateScrollBottomButton);
  const viewport = term.element.querySelector('.xterm-viewport');
  if (viewport) viewport.addEventListener('scroll', updateScrollBottomButton, { passive: true });
  term.onResize(({ rows, cols }) => {
    if (state.socket && state.socket.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: 'resize', rows, cols }));
    }
  });
  connectTerminalSocket(state);
}

function connectTerminalSocket(state) {
  const { term, target } = state;
  state.exited = false;
  document.getElementById('terminalReconnect').classList.add('hidden');
  term.options.cursorBlink = true;

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ device: target.device.id, rows: term.rows, cols: term.cols });
  if (target.user) params.set('user', target.user);
  if (target.command) params.set('command', target.command.id);
  else if (target.persist) params.set('persist', '1');
  const protocols = ['terminal'];
  if (apiToken) protocols.push('bearer.' + base64url(apiToken));

  const socket = new WebSocket(`${protocol}//${window.location.host}/ws/terminal?${params}`, protocols);
  socket.binaryType = 'arraybuffer';
  state.socket = socket;

  socket.onopen = () => setTerminalStatus('Connected', 'ok');
  socket.onmessage = (event) => {
    if (typeof event.data !== 'string') {
      term.write(new Uint8Array(event.data));
      return;
    }
    let msg;
    try { msg = JSON.parse(event.data); } catch (_) { return; }
    if (msg.type === 'error') {
      term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
      setTerminalStatus(msg.message, 'error');
      state.refused = true;
    } else if (msg.type === 'exit') {
      state.exited = true;
      setTerminalStatus(msg.code === 0 ? 'Session ended' : `Session ended (exit ${msg.code})`,
        msg.code === 0 ? '' : 'error');
    }
  };
  socket.onclose = (event) => {
    if (terminalState !== state || state.socket !== socket) return;
    term.options.cursorBlink = false;
    const again = document.getElementById('terminalReconnect');
    again.textContent = target.command ? '↻ Run again' : '↻ Reconnect';
    again.classList.remove('hidden');
    if (!state.exited && !state.refused) {
      const reason = event.reason === 'Unauthorized' ? 'Not signed in (token rejected)' : 'Disconnected';
      setTerminalStatus(reason, 'error');
      if (event.reason !== 'Unauthorized') state.dropped = true;
    }
  };
}

function reconnectTerminal() {
  const state = terminalState;
  if (!state) return;
  state.dropped = false;
  state.refused = false;
  if (state.socket && state.socket.readyState === WebSocket.OPEN) return;
  // tmux redraws the whole screen on attach; a plain shell starts fresh, and a
  // quick command runs again.
  state.term.write(state.target.command
    ? '\r\n\x1b[90m--- running again ---\x1b[0m\r\n'
    : '\r\n\x1b[90m--- reconnecting ---\x1b[0m\r\n');
  setTerminalStatus('Connecting…', 'pending');
  connectTerminalSocket(state);
  state.term.focus();
}

// Phones drop the socket when the browser is backgrounded. With "Keep session"
// the shell is still running in tmux, so reattach as soon as the page is back.
function onVisibilityChange() {
  const s = terminalState;
  if (document.visibilityState !== 'visible' || !s) return;
  if (s.target.persist && !s.target.command && s.dropped) reconnectTerminal();
}

function closeTerminal() {
  const state = terminalState;
  terminalState = null;
  setModifier('ctrl', false);
  setModifier('alt', false);
  if (state) {
    if (state.socket) {
      try { state.socket.close(); } catch (_) { /* already closed */ }
    }
    state.term.dispose();
  }
  terminalModal.classList.add('hidden');
  document.documentElement.classList.remove('terminal-open');
  stopFlick();
  document.getElementById('terminalScrollBottom').classList.add('hidden');
  document.getElementById('terminalSelect').classList.add('hidden');
  document.getElementById('terminalPaste').classList.add('hidden');
  closePasswordEntry();
  document.getElementById('terminalPasswordHint').classList.add('hidden');
  resetViewportFit();
}

function terminalIsOpen() {
  return !terminalModal.classList.contains('hidden');
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btnDevices').addEventListener('click', openDevicesModal);
  document.getElementById('devicesModalClose').addEventListener('click', closeDevicesModal);
  document.getElementById('btnRefreshDevices').addEventListener('click', () => loadDevices(true));
  devicesModal.addEventListener('click', (e) => { if (e.target === devicesModal) closeDevicesModal(); });

  // No close-on-backdrop or Escape for the terminal: Escape belongs to vim/less,
  // and a stray tap shouldn't end an SSH session.
  document.getElementById('terminalClose').addEventListener('click', closeTerminal);
  document.getElementById('terminalReconnect').addEventListener('click', reconnectTerminal);
  document.getElementById('terminalFontDown').addEventListener('click', () => {
    if (terminalState) setFontSize(terminalState.term.options.fontSize - 1);
  });
  document.getElementById('terminalFontUp').addEventListener('click', () => {
    if (terminalState) setFontSize(terminalState.term.options.fontSize + 1);
  });
  document.getElementById('terminalKeysToggle').addEventListener('click', () => {
    setExtraKeysVisible(document.getElementById('terminalKeys').classList.contains('hidden'));
  });

  document.getElementById('terminalCopyAll').addEventListener('click', () => copyText(terminalText()));
  document.getElementById('terminalSelectDone').addEventListener('click', closeOverlays);
  document.getElementById('terminalPasswordHintOpen').addEventListener('click', openPasswordEntry);
  document.getElementById('terminalPasswordSend').addEventListener('click', sendPassword);
  document.getElementById('terminalPasswordCancel').addEventListener('click', () => {
    closePasswordEntry();
    if (terminalState) terminalState.term.focus();
    updatePasswordHint();
  });
  document.getElementById('terminalPasswordShow').addEventListener('click', () => {
    const input = document.getElementById('terminalPasswordInput');
    input.type = input.type === 'password' ? 'text' : 'password';
    input.focus();
  });
  document.getElementById('terminalPasswordInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendPassword(); }
    // Keep Escape etc. away from the dashboard's global shortcuts.
    e.stopPropagation();
  });
  document.getElementById('terminalPasteCancel').addEventListener('click', closeOverlays);
  document.getElementById('terminalPasteSend').addEventListener('click', () => {
    const text = document.getElementById('terminalPasteInput').value;
    closeOverlays();
    sendPaste(text);
  });

  const container = document.getElementById('terminalContainer');
  // Tapping the terminal is how you bring the phone keyboard back.
  container.addEventListener('click', () => { if (terminalState) terminalState.term.focus(); });
  // Capture phase, so these run before (and instead of) xterm's own handlers.
  container.addEventListener('touchstart', onTerminalTouchStart, { capture: true, passive: true });
  container.addEventListener('touchmove', onTerminalTouchMove, { capture: true, passive: false });
  container.addEventListener('touchend', onTerminalTouchEnd, { capture: true, passive: true });
  container.addEventListener('touchcancel', onTerminalTouchEnd, { capture: true, passive: true });
  document.getElementById('terminalScrollBottom').addEventListener('click', () => {
    if (!terminalState) return;
    stopFlick();
    // Move the scroll area itself too: a scroll event still queued from a
    // flick would otherwise put the view straight back where it was.
    const viewport = terminalState.term.element.querySelector('.xterm-viewport');
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
    terminalState.term.scrollToBottom();
    terminalState.term.focus();
  });

  renderExtraKeys();
  // Extra keys default to on for touch screens, off with a real keyboard.
  const keysVisible = readPref('termKeysVisible', isTouchDevice);
  document.getElementById('terminalKeys').classList.toggle('hidden', !keysVisible);
  document.getElementById('terminalKeysToggle').classList.toggle('active', keysVisible);

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitToVisualViewport);
    window.visualViewport.addEventListener('scroll', fitToVisualViewport);
  }
  window.addEventListener('resize', refitTerminal);
  document.addEventListener('visibilitychange', onVisibilityChange);
});
