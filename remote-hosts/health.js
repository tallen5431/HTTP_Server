'use strict';

// Device health: disk, memory, temperature, uptime, load, pending updates and
// "reboot needed", for this machine and other devices on the tailnet.
//
// One fixed, read-only script (HEALTH_SCRIPT) runs on the device: locally for
// this machine, over ssh for the others. It's fed to `sh -s` on stdin, so it
// doesn't depend on the login shell (fish, zsh...) and nothing from the
// browser is ever part of it. ssh runs non-interactively (BatchMode): it never
// waits on a password and never accepts an unknown host key by itself, so a
// device that needs either reports why instead of hanging.

const { spawn } = require('child_process');

const HEALTH_TIMEOUT_MS = 20 * 1000;
const CACHE_MS = 2 * 60 * 1000;
const MAX_CONCURRENT = 4;

// key=value lines. Each probe is optional: missing tools just mean a missing key.
const HEALTH_SCRIPT = [
  'LC_ALL=C; export LC_ALL',
  'echo "hostname=$(hostname 2>/dev/null)"',
  'if [ -r /etc/os-release ]; then . /etc/os-release; echo "os=$PRETTY_NAME"; fi',
  '[ -r /proc/uptime ] && echo "uptime=$(cut -d" " -f1 /proc/uptime)"',
  '[ -r /proc/loadavg ] && echo "load=$(cut -d" " -f1 /proc/loadavg)"',
  'echo "cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"',
  "[ -r /proc/meminfo ] && awk '/^MemTotal:/{print \"memtotal=\"$2} /^MemAvailable:/{print \"memavail=\"$2}' /proc/meminfo",
  // Real filesystems only; plain `df /` where -x isn't supported (busybox).
  // The variant is chosen up front: GNU df exits 1 when one mount can't be
  // read but still lists the rest, so `a || b` would list '/' twice. The
  // probes exclude a made-up type, so a tmpfs root still passes them.
  // Mount points can contain spaces (even several in a row): with GNU df the
  // mount is the last column, taken as the rest of the line after the three
  // number columns; otherwise everything from field 6 on. `/` is always
  // listed as well (a tmpfs or overlay root would be filtered out); the
  // parser drops the duplicate. Header lines are skipped by their non-numeric
  // size column.
  'X="-x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs"',
  'if df -k --output=target -x zzfake / >/dev/null 2>&1; then',
  "  { df -k --output=size,avail,pcent,target $X; df -k --output=size,avail,pcent,target /; } 2>/dev/null | " +
    "awk '$1 ~ /^[0-9]+$/ {m=$0; sub(/^ *[^ ]+ +[^ ]+ +[^ ]+ /, \"\", m); sub(/^ +/, \"\", m); print \"disk=\"m\"|\"$1\"|\"$2\"|\"$3}'",
  'else',
  '  if df -P -k -x zzfake / >/dev/null 2>&1; then DF="df -P -k $X"; else DF="df -P -k /"; fi',
  "  { $DF; df -P -k /; } 2>/dev/null | awk '$2 ~ /^[0-9]+$/ {m=$6; for (i=7; i<=NF; i++) m=m\" \"$i; print \"disk=\"m\"|\"$2\"|\"$4\"|\"$5}'",
  'fi',
  // Read-only mounts are often full by design (images, bind mounts): never alert on them.
  "[ -r /proc/mounts ] && awk '$4 ~ /(^|,)ro(,|$)/ {print \"ro=\"$2}' /proc/mounts",
  't=0; for z in /sys/class/thermal/thermal_zone*/temp; do [ -r "$z" ] || continue; v=$(cat "$z" 2>/dev/null); ' +
    '[ "$v" -gt "$t" ] 2>/dev/null && t=$v; done; [ "$t" -gt 0 ] && echo "temp=$t"',
  'if [ -f /var/run/reboot-required ]; then echo "reboot=1"; else echo "reboot=0"; fi',
  // Ubuntu's apt-check gives "total;security" quickly; elsewhere count apt's list.
  'if [ -x /usr/lib/update-notifier/apt-check ]; then echo "updates=$(/usr/lib/update-notifier/apt-check 2>&1 | tail -n 1)"; ' +
    'elif command -v apt >/dev/null 2>&1; then echo "updates=$(apt list --upgradable 2>/dev/null | grep -c upgradable);"; fi',
  'exit 0'
].join('\n') + '\n';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Parse the script's output. Pure, so it's unit-tested on captured output.
function parseHealth(text) {
  const h = { disks: [] };
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    switch (key) {
      case 'hostname': h.hostname = value || null; break;
      case 'os': h.os = value || null; break;
      case 'uptime': h.uptimeSec = num(value) === null ? null : Math.round(num(value)); break;
      case 'load': h.load1 = num(value); break;
      case 'cpus': h.cpus = num(value); break;
      case 'memtotal': h.memTotalKb = num(value); break;
      case 'memavail': h.memAvailKb = num(value); break;
      case 'disk': {
        // The mount comes first and may contain '|'; the numbers are the last three.
        const parts = value.split('|');
        const [size, avail, pct] = parts.slice(-3);
        const mount = parts.slice(0, -3).join('|');
        const usePct = num(String(pct).replace('%', ''));
        if (mount && usePct !== null && !h.disks.some(d => d.mount === mount)) {
          h.disks.push({ mount, sizeKb: num(size), availKb: num(avail), usePct });
        }
        break;
      }
      // /proc/mounts escapes spaces etc. as octal (\040); df prints them plainly.
      case 'ro': (h.readOnly = h.readOnly || []).push(value.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))); break;
      case 'temp': h.tempC = num(value) === null ? null : Math.round(num(value) / 100) / 10; break;
      case 'reboot': h.rebootRequired = value === '1'; break;
      case 'updates': {
        const m = value.match(/^(\d+);(\d*)$/);
        if (m) h.updates = { total: Number(m[1]), security: m[2] === '' ? null : Number(m[2]) };
        break;
      }
      default: break;
    }
  }
  if (h.memTotalKb && h.memAvailKb !== undefined && h.memAvailKb !== null) {
    h.memUsedPct = Math.round((1 - h.memAvailKb / h.memTotalKb) * 100);
  }
  const ro = new Set(h.readOnly || []);
  delete h.readOnly;
  for (const d of h.disks) d.readOnly = ro.has(d.mount);
  // Busiest writable filesystem first: that's the one that fills up.
  h.disks.sort((a, b) => (a.readOnly - b.readOnly) || (b.usePct - a.usePct));
  return h;
}

// What ssh's failure means for the person looking at the Devices list.
function explainSshFailure(stderr, timedOut) {
  const s = String(stderr || '');
  if (timedOut) {
    return /tailscale|login\.tailscale\.com/i.test(s)
      ? 'Tailscale SSH is asking you to re-authenticate. Open a terminal to it once.'
      : 'Timed out.';
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(s)) {
    return "Its SSH host key isn't trusted yet (or changed). Connect once from the terminal to check and accept it.";
  }
  if (/Permission denied|Authentication failed|not permit/i.test(s)) {
    return 'SSH login refused. Health checks need a key or Tailscale SSH (passwords can\'t be typed here), and the right login name.';
  }
  if (/Could not resolve|No route to host|Connection refused|Connection timed out|Network is unreachable/i.test(s)) {
    return 'Not reachable over SSH.';
  }
  const last = s.trim().split('\n').pop();
  return last ? `SSH failed: ${last.slice(0, 160)}` : 'SSH failed.';
}

function healthSshArgs(device, user) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-T'];
  if (user) args.push('-l', user);
  args.push('--', device.address, 'sh', '-s');
  return args;
}

// Runs the script and always settles within HEALTH_TIMEOUT_MS. The child gets
// its own process group so a hung `df` (dead NFS mount) dies with it, and the
// timeout resolves directly: waiting for 'close' could wait forever if a
// grandchild kept the pipes open.
function runScript(cmd, args, { timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    const killAll = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (__) { /* gone */ } }
    };
    const timer = setTimeout(() => {
      killAll();
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 256 * 1024) killAll(); });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 64 * 1024) stderr = stderr.slice(-8192); });
    child.on('error', (err) => finish({ code: -1, stdout, stderr: err.message, timedOut: false }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut: false }));
    child.stdin.on('error', () => {});
    child.stdin.end(HEALTH_SCRIPT);
  });
}

// A tiny queue so opening the Devices list doesn't start a dozen ssh at once.
let running = 0;
const waiting = [];
async function withSlot(fn) {
  if (running >= MAX_CONCURRENT) await new Promise(r => waiting.push(r));
  running++;
  try { return await fn(); } finally {
    running--;
    const next = waiting.shift();
    if (next) next();
  }
}

const cache = new Map(); // `${id}|${user}` -> { at, result }

// { ok: true, health, checkedAt } or { ok: false, error, checkedAt }. This
// machine runs the script directly (no ssh needed); others over ssh.
async function checkDeviceHealth(device, { user = '', fresh = false, run = runScript } = {}) {
  const key = `${device.id}|${device.self ? '' : user}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.result;

  const result = await withSlot(async () => {
    const { code, stdout, stderr, timedOut } = device.self
      ? await run('sh', ['-s'])
      : await run('ssh', healthSshArgs(device, user));
    const checkedAt = new Date().toISOString();
    if (code === 0 && !timedOut) return { ok: true, health: parseHealth(stdout), checkedAt };
    if (device.self) {
      const why = timedOut ? 'timed out' : (String(stderr).trim().split('\n').pop() || `exit ${code}`);
      return { ok: false, error: `Health check failed: ${why}`, checkedAt };
    }
    return { ok: false, error: explainSshFailure(stderr, timedOut), checkedAt };
  });
  cache.set(key, { at: Date.now(), result });
  return result;
}

// ---------------------------------------------------------------------------
// Alerts from a health result
// ---------------------------------------------------------------------------
const DISK_ALERT_PCT = 90;
const DISK_CLEAR_PCT = 85;

function formatKb(kb) {
  if (!Number.isFinite(kb)) return '?';
  const gb = kb / (1024 * 1024);
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`;
}

// Notifications to send for one device's latest health. `state` (a Map kept
// by the caller) remembers which alerts are raised, so each fires once: a disk
// alert when a writable filesystem reaches DISK_ALERT_PCT, cleared (with an
// all-clear) once it's back under DISK_CLEAR_PCT; a reboot alert when a reboot
// becomes needed, cleared after the reboot.
function healthAlerts(state, device, health) {
  const name = device.name || 'this machine';
  const out = [];
  for (const disk of health.disks || []) {
    if (disk.readOnly) continue;
    const key = `${device.id}|disk|${disk.mount}`;
    if (disk.usePct >= DISK_ALERT_PCT && !state.get(key)) {
      state.set(key, true);
      out.push({
        title: `Disk almost full on ${name}`,
        message: `${disk.mount} is ${disk.usePct}% full (${formatKb(disk.availKb)} free).`,
        priority: 'high',
        tags: ['floppy_disk']
      });
    } else if (disk.usePct <= DISK_CLEAR_PCT && state.get(key)) {
      state.delete(key);
      out.push({ title: `Disk space OK again on ${name}`, message: `${disk.mount} is ${disk.usePct}% full.`, priority: 'low', tags: ['white_check_mark'] });
    }
  }
  const rebootKey = `${device.id}|reboot`;
  if (health.rebootRequired && !state.get(rebootKey)) {
    state.set(rebootKey, true);
    out.push({ title: `${name} needs a reboot`, message: 'Installed updates need a restart to take effect.', priority: 'low', tags: ['arrows_counterclockwise'] });
  } else if (health.rebootRequired === false) {
    state.delete(rebootKey);
  }
  return out;
}

function __clearHealthCacheForTests() { cache.clear(); }

module.exports = {
  HEALTH_SCRIPT,
  parseHealth,
  explainSshFailure,
  healthSshArgs,
  checkDeviceHealth,
  runScript,
  healthAlerts,
  DISK_ALERT_PCT,
  DISK_CLEAR_PCT,
  __clearHealthCacheForTests
};
