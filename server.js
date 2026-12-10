#!/usr/bin/env node

const http = require('http');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { createAssetServer } = require('./static-assets');
const express = require('express');
const WebSocket = require('ws');
const remoteHosts = require('./remote-hosts');
const quickCommands = require('./remote-hosts/quick-commands');
const deviceSettings = require('./remote-hosts/device-settings');
const deviceHealth = require('./remote-hosts/health');
const { planRestart } = require('./restart-policy');
const { createNotifier } = require('./notify');
const settingsStore = require('./settings');
const { findPortListener, isPortListening } = require('./port-check');
const { createUpdater, run: runCommand } = require('./self-update');

// Configuration
const CONFIG_FILE = process.env.CONFIG_FILE || './config.json';
// Default the projects directory to a `projects/` folder next to this manager
// install, so Rediscover and Import always target a path that exists wherever the
// manager is checked out (override with the PROJECTS_DIR environment variable).
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.resolve(__dirname, 'projects');
const PORT = process.env.PORT || 3000;
const API_TOKEN = process.env.MANAGER_API_TOKEN || null;

// Because the manager can start programs and clone-and-run arbitrary git repos,
// reaching a write endpoint is effectively remote command execution. So we FAIL
// CLOSED: with no token configured, bind to loopback only (local access still
// works; nothing is reachable off-box). Setting a token — required before any
// remote/Tailscale exposure — enables binding on all interfaces. An explicit
// MANAGER_HOST always wins; MANAGER_ALLOW_NO_AUTH=1 opts back into the old
// bind-everywhere-without-a-token behavior for trusted private setups.
const ALLOW_NO_AUTH = /^(1|true|yes)$/i.test(String(process.env.MANAGER_ALLOW_NO_AUTH || ''));
// By default a program's path must live inside PROJECTS_DIR (defense in depth so
// a leaked token can't register /etc or /home as a "program" and run it). Set
// MANAGER_ALLOW_EXTERNAL_PATHS=1 to allow programs outside the projects folder.
const ALLOW_EXTERNAL_PATHS = /^(1|true|yes)$/i.test(String(process.env.MANAGER_ALLOW_EXTERNAL_PATHS || ''));
// Only trust X-Forwarded-For (for client-IP / rate-limit keying) when explicitly
// told we sit behind a proxy. Otherwise the header is attacker-controlled and
// would let the brute-force throttle be both evaded and abused for lockout.
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.MANAGER_TRUST_PROXY || ''));
const BIND_HOST = process.env.MANAGER_HOST ||
  ((API_TOKEN || ALLOW_NO_AUTH) ? '0.0.0.0' : '127.0.0.1');

// Extra Host header values to accept, comma-separated (e.g. a reverse-proxy
// domain like manager.example.com). Loopback, raw IP literals, and *.ts.net
// (Tailscale MagicDNS) are always allowed; see hostIsAllowed().
// The browser SSH terminal needs the access token; MANAGER_SSH_TERMINAL=0 turns
// it off entirely. See remote-hosts/index.js terminalPolicy().
const TERMINAL_POLICY = remoteHosts.terminalPolicy({
  apiToken: API_TOKEN,
  setting: process.env.MANAGER_SSH_TERMINAL
});

// Settings changed from the web UI (settings.json, owner-only). See settings.js.
const SETTINGS_FILE = process.env.MANAGER_SETTINGS_FILE || path.resolve(__dirname, 'settings.json');

// Optional phone notifications (ntfy and/or Discord). See notify.js. The
// Settings page overrides the MANAGER_NTFY_* / MANAGER_DISCORD_WEBHOOK
// environment variables; saving there rebuilds the notifier.
function buildNotifier() {
  const { config } = settingsStore.effectiveNotificationConfig(settingsStore.loadSettings(SETTINGS_FILE));
  return createNotifier(config);
}
let notifier = buildNotifier();

// Saved per-device terminal commands. Owner-only and git-ignored, since
// commands can include passwords. See remote-hosts/quick-commands.js.
const QUICK_COMMANDS_FILE = process.env.MANAGER_QUICK_COMMANDS_FILE ||
  path.resolve(__dirname, 'quick-commands.json');
// Per-device SSH login name / keep-session, shared by all your browsers and
// used by background health checks. See remote-hosts/device-settings.js.
const DEVICE_SETTINGS_FILE = process.env.MANAGER_DEVICE_SETTINGS_FILE ||
  path.resolve(__dirname, 'device-settings.json');

const ALLOWED_HOSTS = new Set(
  String(process.env.MANAGER_ALLOWED_HOSTS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
);

// Per-program output is mirrored to disk here so log history survives a manager
// restart (the in-memory ring buffer is just a fast cache). Override with
// MANAGER_LOG_DIR; defaults to a `logs/` folder next to this install.
const LOG_DIR = process.env.MANAGER_LOG_DIR || path.resolve(__dirname, 'logs');
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // rotate a program log once it passes 5 MB

// A rediscover/import regenerates config.json from scratch by parsing each
// Start.sh, so it only knows what discovery can infer. Carry over the settings a
// user set through the UI that discovery cannot know about. Without this, every
// import silently reset autostart to false and reverted custom names/URLs for
// EVERY program — not just the one being imported (real data loss on the user's
// core "keep pulling updates" workflow).
function mergeExistingProgramOverrides(newProgram, existingProgram) {
  if (!existingProgram) return;

  // Fields discovery never produces (URL display options) or that are pure user
  // choices (autostart): keep the existing value whenever discovery didn't set
  // one. autostart is the important one — discovery never emits it, so a missing
  // preserve here flipped every program back to autostart:false on each import.
  const preserveWhenUnset = [
    'url',
    'urlProtocol',
    'hostname',
    'host',
    'preferTailscale',
    'omitPortInUrl',
    'autostart',
    'restartOnCrash',
    'healthPath',
    'pinned',
    'note'
  ];

  for (const key of preserveWhenUnset) {
    if (existingProgram[key] !== undefined && newProgram[key] === undefined) {
      newProgram[key] = existingProgram[key];
    }
  }

  // name IS produced by discovery (from the folder), so the unset-rule above
  // never fires — but it is also user-editable (PUT /api/programs). Prefer the
  // user's value so a UI rename survives a rediscover. (Because programs are
  // matched by id, this only applies when the folder — hence id — is unchanged,
  // so a genuine folder rename still refreshes the name via the id mismatch.)
  if (existingProgram.name) newProgram.name = existingProgram.name;

  // env: keep the freshly-discovered values so an updated Start.sh's PORT/HOST
  // take effect, but preserve any extra vars the user added in the UI that the
  // script doesn't declare. Discovered keys win on conflict; user-only keys stay.
  if (existingProgram.env && typeof existingProgram.env === 'object') {
    newProgram.env = { ...existingProgram.env, ...(newProgram.env || {}) };
  }
}

function preserveExistingProgramOverrides(newConfig, existingConfig) {
  if (!existingConfig || !Array.isArray(existingConfig.programs)) {
    return newConfig;
  }

  for (const newProgram of newConfig.programs) {
    const existingProgram = existingConfig.programs.find(program =>
      program.id === newProgram.id
    );
    mergeExistingProgramOverrides(newProgram, existingProgram);
  }

  return newConfig;
}

// Process registry
const processes = new Map();
const processLogs = new Map();
// Why each program last stopped, so the UI can tell a clean stop from a crash.
const lastExit = new Map(); // programId -> { code, signal, time, clean }
// Restart on crash (see restart-policy.js): recent crash times, restarts waiting
// to fire, and programs the manager gave up on until someone starts them.
const crashHistory = new Map();    // programId -> [time, ...]
const pendingRestarts = new Map(); // programId -> { timer, at, attempt, maxAttempts }
const restartGaveUp = new Map();   // programId -> { crashes, time }
// Set while the manager itself is going down, so the children it stops on the
// way out aren't treated as crashes (and restarted, or reported).
let managerShuttingDown = false;
// At most one of update / restart / restore at a time. Claimed synchronously,
// before any await, so two requests can never both get past the check.
let maintenance = null; // null | 'update' | 'restart' | 'restore'
const MAINTENANCE_BUSY = {
  update: 'An update is running; the manager restarts by itself when it finishes.',
  restart: 'The manager is restarting.',
  restore: 'A backup is being restored; try again in a moment.'
};
function claimMaintenance(kind) {
  if (maintenance || managerShuttingDown) return false;
  maintenance = kind;
  return true;
}
function releaseMaintenance(kind) {
  if (maintenance === kind) maintenance = null;
}
function busyReason() {
  return MAINTENANCE_BUSY[maintenance] || (managerShuttingDown ? MAINTENANCE_BUSY.restart : 'The manager is busy.');
}
// Is anything left of a program's process group (the bash leader may be gone
// while an app it started without `exec` keeps running)?
// Zombies don't count: when the manager is a container's PID 1, orphans that
// exited are reparented to it and may never be reaped, yet kill(-pgid, 0)
// still finds them.
function processGroupAlive(pgid) {
  if (!pgid) return false;
  try { process.kill(-pgid, 0); } catch (err) { if (err.code !== 'EPERM') return false; }
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch (_) { return true; } // no /proc (macOS): trust kill()
  for (const d of entries) {
    if (!/^\d+$/.test(d)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); } catch (_) { continue; }
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // f[0] state, f[2] pgrp
    if (Number(f[2]) === pgid && f[0] !== 'Z' && f[0] !== 'X') return true;
  }
  return false;
}
// Destination paths with an import/update in flight, so two concurrent imports of
// the same folder can't race (one clone's failure-cleanup deleting the other's
// fresh checkout, or colliding on git's index.lock).
const importsInFlight = new Set();

// Load configuration (cached with mtime check)
let cachedConfig = null;
let cachedConfigMtimeMs = null;

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      // If we have a cached config, keep using it even if the file disappears.
      if (cachedConfig) {
        return cachedConfig;
      }

      // Auto-discover projects if PROJECTS_DIR is set
      if (PROJECTS_DIR && fs.existsSync(PROJECTS_DIR)) {
        console.log(`\n🔍 Config file not found. Auto-discovering projects from: ${PROJECTS_DIR}`);
        try {
          const { discoverProjects, generateConfig } = require('./discover-projects');
          const projects = discoverProjects(PROJECTS_DIR);
          const autoConfig = generateConfig(projects);

          // Save the auto-generated config
          writeConfigFile(autoConfig);
          console.log(`✅ Auto-generated config.json with ${projects.length} project(s)\n`);

          cachedConfig = autoConfig;
          cachedConfigMtimeMs = null;
          return autoConfig;
        } catch (err) {
          console.error('❌ Auto-discovery failed:', err.message);
          console.log('   Falling back to empty config. You can manually create config.json\n');
        }
      }

      // Fallback empty config so the UI can still start. Add programs by
      // dropping them into PROJECTS_DIR and hitting Rediscover, or Import from Git.
      const defaultConfig = {
        hostname: 'auto',
        programs: []
      };
      cachedConfig = defaultConfig;
      cachedConfigMtimeMs = null;
      return defaultConfig;
    }

    const stats = fs.statSync(CONFIG_FILE);
    if (!cachedConfig || stats.mtimeMs !== cachedConfigMtimeMs) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf8');
      const config = JSON.parse(data);
      validateConfig(config);
      cachedConfig = config;
      cachedConfigMtimeMs = stats.mtimeMs;
    }

    return cachedConfig;
  } catch (err) {
    console.error('Error loading config:', err.message);
    // Degrade gracefully: a hand-edit that produces invalid JSON or a duplicate
    // id should not take down the read/start/restart endpoints when we still hold
    // a valid last-known-good config (broadcastStatus/getConfigSafe already do
    // this). Only surface the error when there is nothing cached to fall back to.
    if (cachedConfig) {
      return cachedConfig;
    }
    // Nothing cached (the manager is just starting): rather than refuse to
    // start, run from the newest backup that's still good.
    const backup = loadNewestGoodBackup();
    if (backup) {
      console.error(`[manager] ⚠️  ${CONFIG_FILE} is unreadable; running from the backup ${backup.name}.`);
      console.error('[manager]    Fix or replace config.json; the next change saved from the UI overwrites it.');
      cachedConfig = backup.config;
      // Don't re-read (and re-report) the broken file until it changes.
      try { cachedConfigMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs; } catch (_) { cachedConfigMtimeMs = null; }
      return cachedConfig;
    }
    throw err;
  }
}

// Save config.json so a crash or power cut mid-write can never leave it
// half-written: write a temp file next to it, flush it to disk, then rename it
// over the old one (atomic on the same filesystem). Follows a symlinked config
// to its real file so the link itself is kept.
function writeConfigFile(config) {
  const exists = fs.existsSync(CONFIG_FILE);
  const target = exists ? fs.realpathSync(CONFIG_FILE) : path.resolve(CONFIG_FILE);
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  // Keep the file's permissions (someone may have made it owner-only: it holds
  // each program's env); a new file starts owner-only.
  let mode = 0o600;
  if (exists) { try { mode = fs.statSync(target).mode & 0o7777; } catch (_) { /* keep 0600 */ } }
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.fchmodSync(fd, mode); // openSync's mode is filtered by the umask
    fs.writeSync(fd, JSON.stringify(config, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch (_) { /* never created */ }
    throw err;
  }
}

// The newest config.json.backup.* that parses and validates, for starting up
// when config.json itself is unreadable. Never written back automatically:
// the broken file stays for the user to look at or replace.
function loadNewestGoodBackup() {
  const dir = path.dirname(path.resolve(CONFIG_FILE));
  const base = path.basename(CONFIG_FILE) + '.backup.';
  let names;
  try { names = fs.readdirSync(dir).filter(n => n.startsWith(base)).sort().reverse(); } catch (_) { return null; }
  for (const name of names) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      validateConfig(config);
      return { config, name };
    } catch (_) { /* try the next one */ }
  }
  return null;
}

// Keep at most this many config.json.backup.* files so they don't pile up.
const MAX_CONFIG_BACKUPS = 5;

// Back up the current config (if any) to config.json.backup.<timestamp>, then
// prune the oldest backups beyond MAX_CONFIG_BACKUPS. Returns the backup path,
// or null when there was nothing to back up.
function backupConfigFile() {
  if (!fs.existsSync(CONFIG_FILE)) {
    return null;
  }

  const backupFile = `${CONFIG_FILE}.backup.${Date.now()}`;
  fs.copyFileSync(CONFIG_FILE, backupFile);

  // Prune old backups, keeping the most recent MAX_CONFIG_BACKUPS.
  try {
    const dir = path.dirname(CONFIG_FILE);
    const base = path.basename(CONFIG_FILE) + '.backup.';
    const backups = fs.readdirSync(dir)
      .filter(name => name.startsWith(base))
      .sort(); // timestamp suffix sorts chronologically
    const excess = backups.length - MAX_CONFIG_BACKUPS;
    for (let i = 0; i < excess; i++) {
      fs.unlinkSync(path.join(dir, backups[i]));
    }
  } catch (err) {
    console.warn(`[manager] Could not prune old config backups: ${err.message}`);
  }

  return backupFile;
}


// A short free-text note per program, shown on its card.
const MAX_NOTE_LENGTH = 200;

// Validate configuration
function validateConfig(config) {
  if (!config.programs || !Array.isArray(config.programs)) {
    throw new Error('Config must have a "programs" array');
  }

  const seenIds = new Set();

  config.programs.forEach((program, index) => {
    // Check required fields
    if (!program.id) {
      throw new Error(`Program at index ${index} is missing required field: "id"`);
    }
    if (!program.name) {
      throw new Error(`Program "${program.id}" is missing required field: "name"`);
    }
    if (!program.path) {
      throw new Error(`Program "${program.id}" is missing required field: "path"`);
    }

    // Check for duplicate IDs
    if (seenIds.has(program.id)) {
      throw new Error(`Duplicate program ID found: "${program.id}"`);
    }
    seenIds.add(program.id);

    // Ensure env object exists
    if (!program.env || typeof program.env !== 'object') {
      program.env = {};
    }

    // If url is provided but not a string, warn
    if (program.url && typeof program.url !== 'string') {
      console.warn(`Program "${program.id}" has a non-string url; this will be ignored.`);
      delete program.url;
    }

    if (program.healthPath !== undefined && !isValidHealthPath(program.healthPath)) {
      console.warn(`Program "${program.id}" has an invalid healthPath (must start with "/"); this will be ignored.`);
      delete program.healthPath;
    }

    if (program.note !== undefined && (typeof program.note !== 'string' || program.note.length > MAX_NOTE_LENGTH)) {
      console.warn(`Program "${program.id}" has an invalid note (text up to ${MAX_NOTE_LENGTH} characters); this will be ignored.`);
      delete program.note;
    }

    // Validate autostart / restartOnCrash / pinned if present (should be boolean)
    for (const key of ['autostart', 'restartOnCrash', 'pinned']) {
      if (program[key] !== undefined && typeof program[key] !== 'boolean') {
        console.warn(`Program "${program.id}" has a non-boolean ${key}; this will be ignored.`);
        delete program[key];
      }
    }
  });

  return true;
}

// The machine's MagicDNS name (`tailscale status --json`) and the ports
// `tailscale serve` proxies (`tailscale serve status --json`) go into every
// program's URLs. Both lookups run the tailscale CLI, which can take seconds
// when tailscaled is busy (e.g. a peer just woke up), so they never run while
// a request waits: callers get the last known answer at once, and a stale one
// is refreshed in the background (asynchronously, bounded by a timeout); a
// change re-broadcasts the status so open pages pick it up.
const TS_LOOKUP_TTL_MS = 60 * 1000;
const TS_LOOKUP_TIMEOUT_MS = 5000;

function createBackgroundLookup(run, parse, initial) {
  const state = { value: initial, at: 0, inFlight: false, generation: 0 };
  function refresh() {
    if (state.inFlight) return;
    state.inFlight = true;
    const generation = state.generation;
    run((err, stdout) => {
      state.inFlight = false;
      if (generation !== state.generation) return; // replaced meanwhile (tests)
      let value = initial;
      if (!err) { try { value = parse(stdout); } catch (_) { value = initial; } }
      const changed = JSON.stringify(serializeLookup(value)) !== JSON.stringify(serializeLookup(state.value));
      state.value = value;
      state.at = Date.now();
      if (changed && state.at) setImmediate(() => { try { broadcastStatus(); } catch (_) { /* not ready yet */ } });
    });
  }
  return {
    get() {
      if (!state.at || Date.now() - state.at >= TS_LOOKUP_TTL_MS) refresh();
      return state.value;
    },
    refresh,
    set(value) { state.generation++; state.inFlight = false; state.value = value; state.at = value === null ? 0 : Date.now(); }
  };
}
function serializeLookup(v) { return v instanceof Map ? [...v.entries()] : v; }

function runTailscaleJson(args) {
  return (done) => {
    execFile('tailscale', args, { timeout: TS_LOOKUP_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => done(err, stdout));
  };
}

const tsDnsName = createBackgroundLookup(runTailscaleJson(['status', '--json']), (stdout) => {
  const status = JSON.parse(stdout);
  const dnsName = status && status.Self && status.Self.DNSName;
  return dnsName ? dnsName.replace(/\.$/, '') : null;
}, null);

function resolveTailscaleDnsName() {
  return tsDnsName.get();
}

// Which local ports `tailscale serve` is proxying, and at what public URL.
//
// Without this a served program advertises http://<magic-dns>:<port>, which is
// the raw origin rather than the proxy: it works, but it is plain HTTP, so the
// browser withholds every secure-context API (microphone, camera, clipboard,
// screen capture) and the card sends people somewhere subtly worse than the URL
// they set up. The existing urlProtocol/omitPortInUrl options cannot express
// this, because they apply to the LAN row too — forcing that to
// https://192.168.x.x, which nothing is listening on.
//
// Shaped and bounded exactly like resolveTailscaleDnsName above: same TTL, same
// hard timeout, misses cached, so a missing or wedged CLI costs nothing.
function parseServeMap(stdout) {
  const conf = JSON.parse(stdout);
  const map = new Map();   // local port (string) -> { host, port, path }
  // ServeConfig.Web is keyed "host:port"; each entry's Handlers is keyed by
  // path, and a proxy handler carries the local origin it forwards to.
  for (const [hostPort, entry] of Object.entries((conf && conf.Web) || {})) {
    const lastColon = String(hostPort).lastIndexOf(':');
    if (lastColon < 0) continue;
    const host = hostPort.slice(0, lastColon);
    const publicPort = hostPort.slice(lastColon + 1);

    for (const [handlerPath, handler] of Object.entries((entry && entry.Handlers) || {})) {
      const proxy = handler && handler.Proxy;
      if (!proxy) continue;
      // "http://127.0.0.1:8070" — take the port only for a loopback target,
      // since that is what "serve this local program" looks like.
      const m = String(proxy).match(/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?/i);
      if (!m) continue;
      const localPort = m[1] || '80';
      // Prefer the root handler when one host serves several paths.
      if (!map.has(localPort) || handlerPath === '/') {
        map.set(localPort, { host, port: publicPort, path: handlerPath || '/' });
      }
    }
  }
  return map;
}

// Tailscale absent, serve unconfigured, or the CLI timed out: an empty map.
const tsServe = createBackgroundLookup(runTailscaleJson(['serve', 'status', '--json']), parseServeMap, new Map());

function getTailscaleServeMap() {
  return tsServe.get() || new Map();
}

// Test seam: prime the map without shelling out to the CLI (null: forget it).
function __setTailscaleServeCacheForTests(map) {
  tsServe.set(map);
}

// Public https URL for a locally-served port, or null when it isn't served.
function tailscaleServeUrl(port) {
  const served = getTailscaleServeMap().get(String(port));
  if (!served) return null;
  const portSegment = served.port === '443' ? '' : `:${served.port}`;
  const pathSegment = served.path && served.path !== '/' ? served.path : '';
  return `https://${served.host}${portSegment}${pathSegment}`;
}

// Get the current machine's Tailscale HTTPS hostname when available.
function getTailscaleHostname(config) {
  const configuredHostname = config && (config.tailscaleHostname || config.tailscaleHost);
  if (configuredHostname && configuredHostname !== 'auto') {
    return String(configuredHostname).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  const envHostname = process.env.TAILSCALE_HOSTNAME || process.env.TS_CERT_DOMAIN;
  if (envHostname) {
    return envHostname.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }

  return resolveTailscaleDnsName();
}


function stripPortFromHost(host) {
  return String(host || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/:\d+$/, '');
}

function getRequestUrlContext(req) {
  if (!req || !req.headers) return null;

  const forwardedHost = req.headers['x-forwarded-host'];
  const hostHeader = Array.isArray(forwardedHost) ? forwardedHost[0] : (forwardedHost || req.headers.host || '');
  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocolHeader = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const protocol = (protocolHeader || (req.socket && req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const hostname = stripPortFromHost(String(hostHeader).split(',')[0].trim());

  if (!hostname) return null;

  return { hostname, protocol };
}

// Get primary network IP address
function getPrimaryIpAddress() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();

  // Tailscale first (its address is reachable from anywhere the tailnet spans).
  if (nets['tailscale0']) {
    for (const net of nets['tailscale0']) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }

  // Otherwise the best LAN address — wired preferred over Wi-Fi (see
  // getLanIpAddress) — falling back to localhost if nothing qualifies.
  return getLanIpAddress() || 'localhost';
}

// Tailscale hands out addresses in the 100.64.0.0/10 CGNAT range (second octet
// 64–127). Used to tell a Tailscale address apart from a normal LAN address.
function isTailscaleIpv4(address) {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(address || ''));
}

// The machine's Tailscale IPv4 (e.g. 100.92.90.118), or null if Tailscale is
// not up. Reads the tailscale0 interface first, then falls back to scanning for
// any CGNAT-range address.
function getTailscaleIpAddress() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();

  if (nets['tailscale0']) {
    for (const net of nets['tailscale0']) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }

  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal && isTailscaleIpv4(net.address)) {
        return net.address;
      }
    }
  }

  return null;
}

// Classify an interface name so we can prefer the address other LAN devices can
// actually reach us on. Wired Ethernet (en*/eth*) beats Wi-Fi (wl*), and both
// beat virtual bridges (docker/veth/virbr/tun…). This matters when a machine is
// on Wi-Fi AND Ethernet at once: some routers isolate Wi-Fi clients from each
// other, so the wired address is the reachable one and must win.
function isVirtualInterface(name) {
  return /^(docker|br-|veth|virbr|vmnet|vboxnet|zt|utun|llw|awdl|tun|tap)/i.test(name);
}

function rankLanInterface(name) {
  if (/^(en|eth)/i.test(name)) return 3;   // wired ethernet (eth0, en0, enp3s0, eno1…)
  if (/^wl/i.test(name)) return 2;          // wireless (wlan0, wlp1s0…)
  if (isVirtualInterface(name)) return 0;   // docker/vm/tunnel bridges — last resort
  return 1;                                 // anything else
}

// The machine's primary LAN IPv4 (e.g. 192.168.1.199), excluding Tailscale.
// This is the address other devices on the same home/office network use. When
// several interfaces qualify (e.g. Wi-Fi + Ethernet), the highest-ranked one
// wins so we advertise the wired, reachable address rather than the first found.
function getLanIpAddress() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();

  let best = null;
  let bestRank = -1;
  for (const name of Object.keys(nets)) {
    if (name === 'tailscale0') continue;
    for (const net of nets[name] || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (isTailscaleIpv4(net.address)) continue;
      const r = rankLanInterface(name);
      if (r > bestRank) {
        bestRank = r;
        best = net.address;
      }
    }
  }

  return best;
}

// Program management
function getProgramConfig(programId, config) {
  const program = config.programs.find(p => p.id === programId);
  if (!program) {
    throw new Error(`Program not found: ${programId}`);
  }
  return program;
}


function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '0.0.0.0' || host === '::1' || host.startsWith('127.');
}

function isTailscaleDnsHostname(hostname) {
  return /\.ts\.net$/i.test(String(hostname || ''));
}

function getProgramStatus(programId, config, urlContext = null) {
  const program = config.programs.find(p => p.id === programId);
  if (!program) {
    return {
      id: programId,
      name: programId,
      status: 'missing',
      url: null,
      pid: null
    };
  }

  const proc = processes.get(programId);
  const isRunning = proc && proc.isRunning;
  const exit = lastExit.get(programId) || null;

  // Richer health state than plain running/stopped:
  //   listening -> process alive AND its port accepts connections
  //   starting  -> process alive but port not yet reachable
  //   running   -> process alive, port unknown (no PORT / not detected)
  //   crashed   -> exited non-zero and not via a user-initiated stop
  //   stopped   -> cleanly stopped or never started
  let health;
  if (isRunning) {
    health = proc.reachable === true ? 'listening'
      : proc.reachable === false ? 'starting'
      : 'running';
  } else if (exit && !exit.clean) {
    health = 'crashed';
  } else {
    health = 'stopped';
  }

  // The optional web health check (program.healthPath) overrides "listening".
  const httpHealth = isRunning && program.healthPath ? (proc.httpHealth || { healthy: null }) : null;
  if (httpHealth && httpHealth.healthy === false) health = 'unhealthy';

  return {
    id: program.id,
    name: program.name,
    status: isRunning ? 'running' : 'stopped',
    health,
    reachable: isRunning ? (proc.reachable === undefined ? null : proc.reachable) : null,
    exitCode: !isRunning && exit ? (exit.signal ? `signal ${exit.signal}` : exit.code) : null,
    autostart: Boolean(program.autostart),
    restartOnCrash: Boolean(program.restartOnCrash),
    healthPath: program.healthPath || null,
    httpHealth,
    pinned: Boolean(program.pinned),
    note: program.note || '',
    restart: restartStatus(programId),
    url: generateProgramUrl(program, config, proc && proc.actualPort, urlContext),
    urls: generateProgramUrls(program, config, proc && proc.actualPort),
    pid: isRunning ? proc.pid : null,
    uptime: isRunning && proc.spawnDate ? Date.now() - proc.spawnDate : 0
  };
}

function generateProgramUrl(program, config, runtimePort = null, urlContext = null) {
  // If a URL is explicitly provided, use it
  if (program.url) {
    return program.url;
  }

  // Otherwise, attempt to generate from PORT
  const port = runtimePort || (program.env && (program.env.PORT || program.env.port));
  if (port) {
    // A `tailscale serve` proxy for this port is the operator's own explicit
    // setup and outranks the generated guess — it is also the only variant that
    // is a secure context, which the Open button should prefer.
    const servedUrl = tailscaleServeUrl(port);
    if (servedUrl) return servedUrl;

    const preferTailscale = program.preferTailscale || (config && config.preferTailscale);
    const requestHostname = urlContext && urlContext.hostname;
    const requestProtocol = urlContext && urlContext.protocol;
    const protocol = program.urlProtocol || (preferTailscale && requestProtocol === 'https' ? 'https' : null) || (config && config.urlProtocol) || 'http';
    const programHostname = program.hostname || program.host;
    const configuredHostname = programHostname || (config && config.hostname);
    const tailscaleHostname = preferTailscale ? getTailscaleHostname(config) : null;

    // If a browser reached the manager through a public HTTPS/Tailscale host,
    // use that same host for Tailscale-preferred program cards. This covers
    // systems where the tailscale CLI/env hostname is unavailable to Node and
    // prevents WebSocket status refreshes from reverting cards to local IPs.
    const requestIsPublicHttps = requestHostname &&
      !isLoopbackHostname(requestHostname) &&
      (requestProtocol === 'https' || isTailscaleDnsHostname(requestHostname));
    const requestPublicHostname = preferTailscale && requestIsPublicHttps
      ? requestHostname
      : null;

    // Use program/config hostname when provided, otherwise prefer the request's
    // public host, then Tailscale MagicDNS, then the primary local/LAN address.
    const hostname = (configuredHostname && configuredHostname !== 'auto')
      ? configuredHostname
      : (requestPublicHostname || tailscaleHostname || getPrimaryIpAddress());

    const cleanHostname = String(hostname).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const shouldOmitPort = Boolean(program.omitPortInUrl || (config && config.omitPortInUrl));
    const portSegment = shouldOmitPort ? '' : `:${port}`;

    return `${protocol}://${cleanHostname}${portSegment}`;
  }

  return null;
}

// Build the full set of addresses a program can be reached at — typically a
// Local (LAN) URL and a Tailscale URL — so the UI can show both instead of
// guessing one. Returns an array of { label, url, kind }. An explicit
// program.url override collapses this to a single entry.
function generateProgramUrls(program, config, runtimePort = null) {
  if (program.url) {
    return [{ label: 'URL', url: program.url, kind: 'custom' }];
  }

  const port = runtimePort || (program.env && (program.env.PORT || program.env.port));
  if (!port) return [];

  const protocol = program.urlProtocol || (config && config.urlProtocol) || 'http';
  const shouldOmitPort = Boolean(program.omitPortInUrl || (config && config.omitPortInUrl));
  const portSegment = shouldOmitPort ? '' : `:${port}`;

  const urls = [];
  const seen = new Set();
  const add = (label, kind, host) => {
    const clean = String(host || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!clean || isLoopbackHostname(clean)) return;
    const url = `${protocol}://${clean}${portSegment}`;
    if (seen.has(url)) return;
    seen.add(url);
    urls.push({ label, url, kind });
  };

  // A configured, non-"auto" hostname (per-program or global) is the operator's
  // explicit choice — list it first.
  const configuredHostname = program.hostname || program.host || (config && config.hostname);
  if (configuredHostname && configuredHostname !== 'auto') {
    add('Custom', 'configured', configuredHostname);
  }

  // Local LAN address — what other devices on the same Wi-Fi/Ethernet use.
  add('Local', 'local', getLanIpAddress());

  // Remote access over Tailscale. When `tailscale serve` is proxying this port,
  // that HTTPS URL is the one to hand out — it is a secure context, so the mic
  // and clipboard work there and not on the raw http://host:port origin. Only
  // this row changes; Local stays plain http on its own port.
  const servedUrl = tailscaleServeUrl(port);
  if (servedUrl && !seen.has(servedUrl)) {
    seen.add(servedUrl);
    urls.push({ label: 'Tailscale', url: servedUrl, kind: 'tailscale' });
  } else {
    // Not served — fall back to the MagicDNS name, else the 100.x IP.
    add('Tailscale', 'tailscale', getTailscaleHostname(config) || getTailscaleIpAddress());
  }

  return urls;
}

function getAllProgramsStatus(config, urlContext = null) {
  return config.programs.map(p => getProgramStatus(p.id, config, urlContext));
}

function getProgramLogs(programId, lines = 100) {
  const logs = processLogs.get(programId) || [];
  return logs.slice(-lines);
}

// ---------------------------------------------------------------------------
// Log persistence — mirror program output to disk so history survives a manager
// restart. All disk I/O here is best-effort and fully guarded: logging must
// never be able to crash the manager.
// ---------------------------------------------------------------------------
function sanitizeLogName(programId) {
  return String(programId).replace(/[^a-zA-Z0-9._-]/g, '_') || 'program';
}

function rotateLogIfNeeded(file) {
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_LOG_FILE_BYTES) {
      fs.renameSync(file, file + '.1'); // keep one previous generation
    }
  } catch (_) {
    // File may not exist yet — nothing to rotate.
  }
}

function appendLogToFile(programId, lines) {
  if (!lines || !lines.length) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${sanitizeLogName(programId)}.log`);
    rotateLogIfNeeded(file);
    const now = new Date().toISOString();
    const payload = lines.map(l => `${now} ${l}`).join('\n') + '\n';
    fs.appendFile(file, payload, () => {});
  } catch (_) {
    // Never let logging crash the manager.
  }
}

// On startup, seed the in-memory ring buffer from the tail of each program's log
// file so recent history is visible even after the manager was restarted.
function preloadProgramLogs(config) {
  if (!config || !Array.isArray(config.programs)) return;
  for (const program of config.programs) {
    try {
      const file = path.join(LOG_DIR, `${sanitizeLogName(program.id)}.log`);
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-500);
      const logs = lines.map(line => {
        const sp = line.indexOf(' ');
        return sp > 0 ? { time: line.slice(0, sp), text: line.slice(sp + 1) } : { time: '', text: line };
      });
      if (logs.length) processLogs.set(program.id, logs);
    } catch (_) {
      // Ignore unreadable/oversized files.
    }
  }
}

function appendProgramLog(programId, text) {
  const logs = processLogs.get(programId) || [];
  logs.push({ time: new Date().toISOString(), text });
  while (logs.length > 1000) {
    logs.shift();
  }
  processLogs.set(programId, logs);
  appendLogToFile(programId, [text]);
}

// ---------------------------------------------------------------------------
// Health probing — a program can be "running" (process alive) yet not actually
// serving (crashed after fork, wrong port, still starting up). A TCP connect to
// its port tells us whether it is really listening.
// ---------------------------------------------------------------------------
function getConfigSafe() {
  try {
    return loadConfig();
  } catch (_) {
    return cachedConfig;
  }
}

function probePort(port, host = '127.0.0.1', timeout = 1500) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (_) { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(Number(port), host);
    } catch (_) {
      finish(false);
    }
  });
}

async function probeAndUpdate(programId) {
  const proc = processes.get(programId);
  if (!proc || !proc.isRunning) return;
  const config = getConfigSafe();
  const program = config && config.programs.find(p => p.id === programId);
  const port = proc.actualPort || (program && program.env && (program.env.PORT || program.env.port));
  if (!port) {
    proc.reachable = null;
    return;
  }
  // Any address counts: a program bound only to its Tailscale or LAN IP is
  // listening too, though a connect to 127.0.0.1 would say it isn't.
  const listening = isPortListening(port);
  const ok = listening === undefined ? await probePort(port) : listening;
  const changed = proc.reachable !== ok;
  proc.reachable = ok;
  if (changed) scheduleBroadcast();
  trackNotAnswering(programId, proc, program, port, ok);
}

// A running program that hasn't accepted connections on its port for
// NOT_ANSWERING_ALERT_MS (it never started listening, or it stopped while the
// process stayed up) gets one notification per episode, and an all-clear when
// it answers again.
const NOT_ANSWERING_ALERT_MS = 5 * 60 * 1000;

function trackNotAnswering(programId, proc, program, port, ok) {
  const name = (program && program.name) || programId;
  if (ok) {
    proc.everReachable = true;
    proc.unreachableSince = null;
    if (proc.notAnsweringAlerted) {
      proc.notAnsweringAlerted = false;
      notifier.notify({ title: `${name} is answering again`, message: `Port ${port} is accepting connections.`, priority: 'low', tags: ['white_check_mark'] });
    }
    return;
  }
  if (!proc.unreachableSince) proc.unreachableSince = proc.everReachable ? Date.now() : (proc.spawnDate || Date.now());
  if (proc.notAnsweringAlerted || Date.now() - proc.unreachableSince < NOT_ANSWERING_ALERT_MS) return;
  proc.notAnsweringAlerted = true;
  const minutes = Math.round((Date.now() - proc.unreachableSince) / 60000);
  appendProgramLog(programId, `[system] Not answering on port ${port} for ${minutes} min`);
  notifier.notify({
    title: `${name} isn't answering`,
    message: proc.everReachable
      ? `It stopped accepting connections on port ${port} ${minutes} min ago, but the process is still running. Check its logs.`
      : `It's been running ${minutes} min, but nothing is listening on port ${port}. Check its logs.`,
    priority: 'high',
    tags: ['warning']
  });
}

// ---------------------------------------------------------------------------
// Optional web health check (program.healthPath, e.g. "/health")
// ---------------------------------------------------------------------------
// A port can accept connections while the app behind it is broken. With a
// health path set, every HTTP_CHECK_INTERVAL_MS (once the port is listening)
// the manager GETs it; a 2xx/3xx within the timeout is healthy. After
// HTTP_FAILS_UNHEALTHY failures in a row the card shows "unhealthy" and one
// notification goes out, with an all-clear when it passes again.
const HTTP_CHECK_INTERVAL_MS = 30 * 1000;
const HTTP_CHECK_TIMEOUT_MS = 5000;
const HTTP_FAILS_UNHEALTHY = 3;

// A path on the program itself, never a URL to somewhere else.
function isValidHealthPath(p) {
  return typeof p === 'string' && p.length <= 200 && /^\/[^\s]*$/.test(p) && !p.startsWith('//');
}

function httpGetStatus(host, port, pathName) {
  return new Promise((resolve) => {
    const req = http.get({ host, port: Number(port), path: pathName, timeout: HTTP_CHECK_TIMEOUT_MS }, (res) => {
      res.resume(); // the body doesn't matter
      resolve({ status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: `no answer within ${HTTP_CHECK_TIMEOUT_MS / 1000}s` }); });
    req.on('error', (err) => resolve({ error: err.code === 'ECONNREFUSED' ? 'connection refused' : err.message, code: err.code }));
  });
}

async function checkHealthPath(port, pathName) {
  let result = await httpGetStatus('127.0.0.1', port, pathName);
  // A program bound only to its LAN/Tailscale address refuses on 127.0.0.1.
  if (result.code === 'ECONNREFUSED') {
    const lan = getLanIpAddress();
    if (lan) result = await httpGetStatus(lan, port, pathName);
  }
  return result;
}

// One check's result folded into the running state. Pure, for the tests:
// healthy stays as it was (null at first) until HTTP_FAILS_UNHEALTHY failures in
// a row; `event` says when to notify.
function nextHttpHealth(prev, result, now = new Date()) {
  const ok = result.status >= 200 && result.status < 400;
  const detail = result.status ? `HTTP ${result.status}` : result.error;
  const failures = ok ? 0 : (prev.failures || 0) + 1;
  const healthy = ok ? true : failures >= HTTP_FAILS_UNHEALTHY ? false : prev.healthy;
  const event = healthy === false && prev.healthy !== false ? 'failing'
    : healthy === true && prev.healthy === false ? 'recovered' : null;
  return { next: { healthy, failures, detail, checkedAt: now.toISOString() }, event };
}

async function httpHealthCheck(programId, proc) {
  const config = getConfigSafe();
  const program = config && config.programs.find(p => p.id === programId);
  if (!program || !program.healthPath) { proc.httpHealth = null; return; }
  const port = proc.actualPort || (program.env && (program.env.PORT || program.env.port));
  if (!port || proc.reachable !== true) return; // not listening yet: "not answering" covers that
  if (proc.httpCheckInFlight || Date.now() - (proc.lastHttpCheckAt || 0) < HTTP_CHECK_INTERVAL_MS) return;
  proc.httpCheckInFlight = true;
  proc.lastHttpCheckAt = Date.now();
  let result;
  try {
    result = await checkHealthPath(port, program.healthPath);
  } finally {
    proc.httpCheckInFlight = false;
  }
  if (!proc.isRunning) return;

  const prev = proc.httpHealth || { healthy: null, failures: 0 };
  const { next, event } = nextHttpHealth(prev, result);
  proc.httpHealth = next;
  if (next.healthy !== prev.healthy) scheduleBroadcast();
  const { detail, failures } = next;

  const name = program.name || programId;
  if (event === 'failing') {
    appendProgramLog(programId, `[system] Health check ${program.healthPath} failing (${detail})`);
    notifier.notify({
      title: `${name} health check failing`,
      message: `GET ${program.healthPath} on port ${port}: ${detail} (${failures} checks in a row).`,
      priority: 'high',
      tags: ['warning']
    });
  } else if (event === 'recovered') {
    appendProgramLog(programId, `[system] Health check ${program.healthPath} OK again`);
    notifier.notify({ title: `${name} health check OK again`, message: `GET ${program.healthPath}: ${detail}.`, priority: 'low', tags: ['white_check_mark'] });
  }
}

let healthProbeTimer = null;
function startHealthProbes() {
  if (healthProbeTimer) return;
  healthProbeTimer = setInterval(() => {
    for (const [id, proc] of processes.entries()) {
      if (proc.isRunning) {
        probeAndUpdate(id);
        httpHealthCheck(id, proc);
      }
    }
  }, 5000);
  if (healthProbeTimer.unref) healthProbeTimer.unref();
}

// WebSocket broadcast
const wsClients = new Set();

function broadcastStatus() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // A hand-edited, currently-invalid config must never crash the log pipeline
    // or a timer callback — fall back to the last known-good config.
    console.error(`[manager] broadcastStatus: config load failed (${err.message}); using last known good.`);
    config = cachedConfig;
    if (!config) return;
  }

  wsClients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      try {
        const status = getAllProgramsStatus(config, client.urlContext || null);
        client.send(JSON.stringify({ type: 'status', data: status }));
      } catch (err) {
        console.error(`[manager] broadcastStatus: send failed: ${err.message}`);
      }
    }
  });
}

// Coalesce bursts of status broadcasts into at most one per interval. Status
// rarely changes and never carries log lines, so broadcasting on every child
// output chunk was pure noise (and re-stat'd config each time).
let broadcastTimer = null;
function scheduleBroadcast(delay = 300) {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastStatus();
  }, delay);
  if (broadcastTimer.unref) broadcastTimer.unref();
}

// Is the request's Host header one we're willing to serve? This is the primary
// defense against DNS-rebinding: an attacker page at evil.example whose domain
// has been rebound to our IP still sends `Host: evil.example`, which is rejected
// here — so it can never become same-origin with the manager and drive the
// (possibly unauthenticated) control plane. Raw IP literals are allowed because
// rebinding fundamentally needs a *domain name*; loopback and *.ts.net (Tailscale
// MagicDNS) are always fine; anything else must be listed in MANAGER_ALLOWED_HOSTS.
function hostIsAllowed(req) {
  const raw = (req.headers && req.headers.host) || '';
  if (!raw) return false;
  // Strip the port. IPv6 literals arrive bracketed: "[::1]:3000".
  let host = String(raw).trim().toLowerCase();
  if (host.startsWith('[')) {
    host = host.slice(1, host.indexOf(']') === -1 ? host.length : host.indexOf(']'));
  } else {
    host = host.replace(/:\d+$/, '');
  }
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIP(host)) return true;              // raw IPv4/IPv6 — not a rebinding vector
  if (host.endsWith('.ts.net')) return true;    // Tailscale MagicDNS
  return ALLOWED_HOSTS.has(host);
}

// Express app
const app = express();

// Reject requests whose Host header we don't recognize (DNS-rebinding defense).
app.use((req, res, next) => {
  if (!hostIsAllowed(req)) {
    return res.status(403).type('text/plain')
      .send('Forbidden: unrecognized Host header. Set MANAGER_ALLOWED_HOSTS if this host is legitimate.');
  }
  next();
});

// CSRF defense for state-changing requests. A cross-origin browser form/fetch
// carries an Origin (or Referer) whose host won't match ours, so reject it — this
// closes the CSRF hole even when auth is disabled (a malicious page you browse to
// can otherwise POST start/stop/delete to the manager on your LAN). Non-browser
// clients (curl, scripts) send no Origin/Referer and are unaffected.
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
app.use((req, res, next) => {
  if (!UNSAFE_METHODS.has(req.method)) return next();
  const source = req.headers.origin || req.headers.referer;
  if (!source) return next(); // non-browser client — not a CSRF vector
  let sourceHost;
  try { sourceHost = new URL(source).host.toLowerCase(); } catch (_) { sourceHost = null; }
  const ownHost = String(req.headers.host || '').toLowerCase();
  if (!sourceHost || sourceHost !== ownHost) {
    return res.status(403).type('text/plain').send('Forbidden: cross-origin request rejected.');
  }
  next();
});

// Baseline security headers (defense in depth; cheap and dependency-free).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'self'; form-action 'self'; object-src 'none'");
  next();
});

// Room for a restored backup (config + quick commands + settings).
app.use(express.json({ limit: '2mb' }));
// The page's own files, compressed and cache-friendly (see static-assets.js).
const assets = createAssetServer({ root: path.join(__dirname, 'public') });
app.use(assets.middleware);
app.use(express.static(path.join(__dirname, 'public')));

// xterm.js for the SSH terminal, served from node_modules because the CSP only
// allows same-origin scripts. Only these three files are exposed.
const VENDOR_FILES = {
  'xterm.js': '@xterm/xterm/lib/xterm.js',
  'xterm.css': '@xterm/xterm/css/xterm.css',
  'addon-fit.js': '@xterm/addon-fit/lib/addon-fit.js'
};
app.get('/vendor/:file', (req, res, next) => {
  const mod = Object.prototype.hasOwnProperty.call(VENDOR_FILES, req.params.file)
    ? VENDOR_FILES[req.params.file] : null;
  if (!mod) return next();
  let file;
  try { file = require.resolve(mod); } catch (_) { return res.status(404).end(); }
  assets.sendFile(req, res, file);
});

// Gate the whole API behind the token — reads included. /api/config and the log
// endpoints leak filesystem paths, env-var secrets, and program output, so
// "reads are harmless" does not hold here. /api/health stays open so an external
// uptime monitor can poll liveness without a credential.
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  return requireApiToken(req, res, next);
});

// While a backup is being restored (a few seconds), nothing else may change the
// program list or settings: a write landing in the middle would be overwritten
// by the restore, or overwrite it. Reading and stopping are fine.
const ALLOWED_DURING_RESTORE = [/^\/programs\/[^/]+\/stop$/, /^\/settings\/notifications\/test$/];
app.use('/api', (req, res, next) => {
  if (maintenance !== 'restore' || req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.path === '/backup/restore' || ALLOWED_DURING_RESTORE.some(re => re.test(req.path))) return next();
  return res.status(409).json({ success: false, error: MAINTENANCE_BUSY.restore });
});

// ---------------------------------------------------------------------------
// Authentication & rate limiting
// ---------------------------------------------------------------------------
// The manager can start programs and clone-and-run arbitrary repos, so the token
// effectively guards remote command execution. We compare it in constant time,
// never accept it in the query string (query-string secrets leak into access
// logs, proxy logs, and browser history), and throttle failed attempts.

// Constant-time comparison that also hides length differences by comparing
// fixed-size SHA-256 digests of both sides.
function tokenMatches(candidate) {
  if (!API_TOKEN) return true; // auth disabled (loopback-only unless opted out)
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(API_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function getRequestToken(req) {
  const header = req.headers['authorization'] || '';
  if (header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  // Deliberately NOT read from req.query — query-string secrets leak into logs.
  if (req.body && typeof req.body.token === 'string') {
    return req.body.token;
  }
  return null;
}

// Minimal in-memory brute-force throttle keyed by client IP. No dependency,
// which is proportionate for a personal tool reached over a private network:
// after AUTH_MAX_FAILURES failures within AUTH_WINDOW_MS an IP is blocked for
// AUTH_BLOCK_MS.
const AUTH_MAX_FAILURES = 8;
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_BLOCK_MS = 5 * 60 * 1000;
const authFailures = new Map(); // ip -> { count, first, blockedUntil }

function clientIp(req) {
  // X-Forwarded-For is honored only when MANAGER_TRUST_PROXY is set. When trusted,
  // take the rightmost entry — the one appended by the closest (trusted) proxy —
  // rather than the leftmost, which the client can spoof.
  if (TRUST_PROXY) {
    const fwd = req.headers && req.headers['x-forwarded-for'];
    if (fwd) {
      const parts = String(Array.isArray(fwd) ? fwd[0] : fwd)
        .split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function authIsBlocked(ip) {
  const rec = authFailures.get(ip);
  return Boolean(rec && rec.blockedUntil && rec.blockedUntil > Date.now());
}

function recordAuthFailure(ip) {
  const now = Date.now();
  let rec = authFailures.get(ip);
  if (!rec || now - rec.first > AUTH_WINDOW_MS) {
    rec = { count: 0, first: now, blockedUntil: 0 };
  }
  rec.count += 1;
  if (rec.count >= AUTH_MAX_FAILURES) {
    rec.blockedUntil = now + AUTH_BLOCK_MS;
  }
  authFailures.set(ip, rec);
}

// Browsers cannot set an Authorization header on a WebSocket, so the client
// passes the token as a subprotocol named `bearer.<base64url(token)>` (the same
// approach the Kubernetes API server uses). Returns the decoded token or null.
function decodeBearerSubprotocol(headerValue) {
  const parts = String(headerValue || '').split(',').map(s => s.trim());
  for (const p of parts) {
    if (p.startsWith('bearer.')) {
      const b64 = p.slice('bearer.'.length).replace(/-/g, '+').replace(/_/g, '/');
      try {
        return Buffer.from(b64, 'base64').toString('utf8');
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

function requireApiToken(req, res, next) {
  if (!API_TOKEN) {
    return next();
  }
  const ip = clientIp(req);
  if (authIsBlocked(ip)) {
    return res.status(429).json({ success: false, error: 'Too many attempts. Try again later.' });
  }
  const token = getRequestToken(req);
  if (tokenMatches(token)) {
    authFailures.delete(ip);
    return next();
  }
  recordAuthFailure(ip);
  console.warn(`[manager] Auth failure from ${ip} on ${req.method} ${req.path}`);
  res.status(401).json({ success: false, error: 'Unauthorized' });
}

// API Routes
app.get('/api/programs', (req, res) => {
  const config = loadConfig();
  const status = getAllProgramsStatus(config, getRequestUrlContext(req));
  res.json(status);
});

app.post('/api/programs/:id/start', requireApiToken, async (req, res) => {
  try {
    const config = loadConfig();
    const result = await startProgramChecked(req.params.id, config);
    res.json({ success: true, data: result });
  } catch (err) {
    appendProgramLog(req.params.id, `[system] Start failed: ${err.message}`);
    broadcastStatus();
    res.status(err.code === 'EPORTINUSE' ? 409 : 400).json({ success: false, error: err.message });
  }
});

app.post('/api/programs/:id/stop', requireApiToken, (req, res) => {
  try {
    const result = stopProgram(req.params.id);
    res.json({ success: true, data: result });
  } catch (err) {
    appendProgramLog(req.params.id, `[system] Stop failed: ${err.message}`);
    broadcastStatus();
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/programs/:id/restart', requireApiToken, async (req, res) => {
  const programId = req.params.id;
  try {
    const config = loadConfig();

    // Restart should end with the program RUNNING whether it was up, stopped, or
    // crashed. Wait for the real exit (not a fixed delay) so a slow graceful
    // shutdown can't make us throw "already running" and leave it down.
    await stopProgramAndWait(programId);

    // Relaunch once the port is actually free (see startProgramWhenPortFree).
    const result = await startProgramWhenPortFree(programId, config);
    res.json({ success: true, data: result });
  } catch (err) {
    appendProgramLog(programId, `[system] Restart failed: ${err.message}`);
    broadcastStatus();
    res.status(500).json({ success: false, error: `Restart failed: ${err.message}` });
  }
});

app.get('/api/programs/:id/logs', (req, res) => {
  const lines = parseInt(req.query.lines) || 100;
  const logs = getProgramLogs(req.params.id, lines);
  res.json(logs);
});

// The program's whole log file (previous rotation first, then the current
// file), as a download. The name is sanitized the same way the files are
// written, so the path can't leave LOG_DIR.
app.get('/api/programs/:id/logs/download', (req, res) => {
  const base = path.join(LOG_DIR, `${sanitizeLogName(req.params.id)}.log`);
  const parts = [base + '.1', base].filter(f => fs.existsSync(f));
  if (!parts.length) return res.status(404).json({ success: false, error: 'No log file yet' });
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${sanitizeLogName(req.params.id)}.log"`);
  try {
    res.send(Buffer.concat(parts.map(f => fs.readFileSync(f))));
  } catch (err) {
    res.status(500).json({ success: false, error: `Could not read the log: ${err.message}` });
  }
});

app.get('/api/config', (req, res) => {
  const config = loadConfig();
  res.json({ ...config, projectsDir: PROJECTS_DIR });
});

// Stats endpoint
app.get('/api/stats', (req, res) => {
  const config = loadConfig();
  const programs = getAllProgramsStatus(config);

  const stats = {
    total: programs.length,
    running: programs.filter(p => p.status === 'running').length,
    stopped: programs.filter(p => p.status === 'stopped').length,
    uptime: programs
      .filter(p => p.status === 'running')
      .reduce((sum, p) => sum + (p.uptime || 0), 0)
  };

  res.json(stats);
});

// Devices on this machine's tailnet, and whether the SSH terminal is available.
// A Tailscale failure is reported in the body (not as an HTTP error) so the UI
// can explain it in place.
app.get('/api/remote-hosts', async (req, res) => {
  const terminal = { enabled: TERMINAL_POLICY.enabled, reason: TERMINAL_POLICY.reason };
  try {
    const devices = await remoteHosts.listTailscaleDevices({ fresh: req.query.refresh === '1' });
    res.json({ terminal, devices, settings: deviceSettings.loadDeviceSettings(DEVICE_SETTINGS_FILE), error: null });
  } catch (err) {
    res.json({ terminal, devices: [], settings: {}, error: err.message });
  }
});

// Save a device's login name / keep-session. Body: { user?, persist? }.
app.put('/api/remote-hosts/:id/settings', (req, res) => {
  try {
    const saved = deviceSettings.setDeviceSettings(DEVICE_SETTINGS_FILE, req.params.id, req.body || {});
    res.json({ success: true, settings: saved });
  } catch (err) {
    // 400 only for a refused value; a failed write (disk full, permissions)
    // is the manager's problem, and the page keeps its copy to try again.
    res.status(err.code ? 500 : 400).json({ success: false, error: err.message });
  }
});

// Phones and tablets are on the tailnet but don't run an SSH server.
const NO_SSH_OS = new Set(['android', 'ios', 'ipados']);

// Disk, memory, temperature, updates, reboot-needed for one device (see
// remote-hosts/health.js). Needs the terminal to be enabled (the access
// token), since it runs ssh as the manager's user. `?fresh=1` skips the
// 2-minute cache.
app.get('/api/remote-hosts/:id/health', async (req, res) => {
  if (!TERMINAL_POLICY.enabled) return res.status(403).json({ ok: false, error: TERMINAL_POLICY.reason });
  let device;
  try {
    device = (await remoteHosts.listTailscaleDevices()).find(d => d.id === req.params.id);
  } catch (err) {
    return res.status(503).json({ ok: false, error: err.message });
  }
  if (!device) return res.status(404).json({ ok: false, error: 'That device is not on this tailnet.' });
  if (NO_SSH_OS.has(String(device.os).toLowerCase())) return res.json({ ok: false, error: 'No SSH on phones and tablets.' });
  if (!device.online) return res.json({ ok: false, error: 'Offline.' });
  const user = (deviceSettings.loadDeviceSettings(DEVICE_SETTINGS_FILE)[device.id] || {}).user || '';
  res.json(await deviceHealth.checkDeviceHealth(device, { user, fresh: req.query.fresh === '1' }));
});

// Quick commands: { deviceId: [{ id, label, command }] }. Only served when the
// terminal is enabled; they're useless without it, and can contain secrets.
app.get('/api/quick-commands', (req, res) => {
  if (!TERMINAL_POLICY.enabled) return res.json({});
  res.json(quickCommands.loadQuickCommands(QUICK_COMMANDS_FILE));
});

// Replace one device's list. Body: { commands: [{ id?, label, command }] }.
app.put('/api/quick-commands/:deviceId', (req, res) => {
  if (!TERMINAL_POLICY.enabled) {
    return res.status(403).json({ success: false, error: TERMINAL_POLICY.reason });
  }
  try {
    const commands = quickCommands.setDeviceCommands(
      QUICK_COMMANDS_FILE, req.params.deviceId, req.body && req.body.commands);
    res.json({ success: true, commands });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------
async function settingsPayload() {
  const settings = settingsStore.loadSettings(SETTINGS_FILE);
  const { config, sources } = settingsStore.effectiveNotificationConfig(settings);
  const [version, restart] = await Promise.all([
    // Not while an update holds the git lock (minutes): the last known version.
    maintenance === 'update' ? Promise.resolve(lastVersionInfo || {}) : updater.status().catch(() => ({})),
    managerRestartInfo().catch(() => null)
  ]);
  return {
    notifications: {
      channels: notifier.channels,
      ntfyUrl: config.ntfyUrl || '',
      ntfyTokenHint: settingsStore.hint(config.ntfyToken),
      discordWebhookHint: settingsStore.hint(config.discordWebhook, 6),
      sources
    },
    about: {
      version: version.current || null,
      branch: version.branch || null,
      node: process.version,
      hostname: require('os').hostname(),
      uptimeSec: Math.round(process.uptime()),
      terminalEnabled: TERMINAL_POLICY.enabled,
      restart
    }
  };
}

app.get('/api/settings', async (req, res) => {
  res.json(await settingsPayload());
});

// Body: { ntfyUrl?, ntfyToken?, discordWebhook? }; a missing field stays as
// it is, an empty one goes back to the environment's value.
app.put('/api/settings/notifications', requireApiToken, async (req, res) => {
  try {
    // Only the fields a person edits: which server a token belongs to is
    // worked out here, never taken from the request.
    const { ntfyUrl, ntfyToken, discordWebhook } = req.body || {};
    settingsStore.updateNotificationSettings(SETTINGS_FILE, { ntfyUrl, ntfyToken, discordWebhook });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
  notifier = buildNotifier();
  res.json({ success: true, ...(await settingsPayload()) });
});

app.post('/api/settings/notifications/test', requireApiToken, async (req, res) => {
  if (!notifier.channels.length) {
    return res.status(400).json({ success: false, error: 'No notification channel is set up yet.' });
  }
  const results = await notifier.notify({
    title: 'Test from Server Manager',
    message: `If you can read this, notifications from ${require('os').hostname()} work.`,
    priority: 'default',
    tags: ['bell']
  });
  res.json({ success: results.every(r => r.ok), results });
});

// ---------------------------------------------------------------------------
// Backup and restore
// ---------------------------------------------------------------------------
// One JSON file with everything set up through the UI: the program list
// (config.json), quick commands, per-device settings and Settings-page values.
// Secrets inside (RCON passwords, webhook URLs) mean it should be kept private.
const BACKUP_KIND = 'http-server-manager-backup';
const BACKUP_DIR = process.env.MANAGER_BACKUP_DIR || path.resolve(__dirname, 'backups');

function buildBackup() {
  const { readJsonFile } = require('./remote-hosts/json-file');
  return {
    kind: BACKUP_KIND,
    version: 1,
    createdAt: new Date().toISOString(),
    hostname: require('os').hostname(),
    config: loadConfig(),
    quickCommands: quickCommands.loadQuickCommands(QUICK_COMMANDS_FILE),
    deviceSettings: deviceSettings.loadDeviceSettings(DEVICE_SETTINGS_FILE),
    settings: readJsonFile(SETTINGS_FILE, {})
  };
}

app.get('/api/backup', (req, res) => {
  const day = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Disposition', `attachment; filename="server-manager-backup-${day}.json"`);
  res.type('application/json').send(JSON.stringify(buildBackup(), null, 2));
});

// Checks the whole bundle before touching anything; returns cleaned sections.
function validateBackup(bundle) {
  if (!bundle || typeof bundle !== 'object' || bundle.kind !== BACKUP_KIND) {
    throw new Error("That file isn't a Server Manager backup.");
  }
  if (bundle.version !== 1) throw new Error(`This backup is version ${bundle.version}; this manager reads version 1.`);
  const config = JSON.parse(JSON.stringify(bundle.config || {}));
  validateConfig(config);
  if (!ALLOW_EXTERNAL_PATHS) {
    const outside = config.programs.filter(p => !isInsideProjectsDir(p.path)).map(p => `${p.id} (${p.path})`);
    if (outside.length) {
      throw new Error(`These programs' folders aren't inside the projects folder (${PROJECTS_DIR}): ${outside.join(', ')}. ` +
        'Move them there or set MANAGER_ALLOW_EXTERNAL_PATHS=1.');
    }
  }
  const quick = {};
  for (const [id, list] of Object.entries(bundle.quickCommands || {})) {
    if (!quickCommands.isValidDeviceId(id)) throw new Error(`Invalid device id in quick commands: ${id}`);
    const clean = quickCommands.normalizeCommandList(list);
    if (clean.length) quick[id] = clean;
  }
  const devices = {};
  for (const [id, entry] of Object.entries(bundle.deviceSettings || {})) {
    if (!quickCommands.isValidDeviceId(id)) throw new Error(`Invalid device id in device settings: ${id}`);
    if (entry && entry.user && !remoteHosts.isValidSshUser(entry.user)) throw new Error(`Invalid login name for ${id}.`);
    devices[id] = entry;
  }
  const notifications = (bundle.settings && bundle.settings.notifications) || {};
  for (const key of Object.keys(settingsStore.NOTIFICATION_ENV)) {
    if (notifications[key] !== undefined) settingsStore.checkNotificationValue(key, String(notifications[key] || '').trim());
  }
  return { config, quick, devices, notifications };
}

// Body: a backup file's JSON. Saves the current state to backups/ first.
app.post('/api/backup/restore', requireApiToken, async (req, res) => {
  let clean;
  try {
    clean = validateBackup(req.body);
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
  // No update, restart, other restore, or program starts meanwhile.
  if (!claimMaintenance('restore')) return res.status(409).json({ success: false, error: busyReason() });
  try {
    // Programs the restored list doesn't have would keep running out of
    // sight (and keep their ports): stop them first, and forget their
    // crash state (also for ones that aren't running, e.g. crashed).
    const keep = new Set(clean.config.programs.map(p => p.id));
    let currentIds = [];
    try { currentIds = loadConfig().programs.map(p => p.id); } catch (_) { /* unreadable: still clean up what we know */ }
    const dropped = new Set([...currentIds, ...processes.keys(), ...pendingRestarts.keys(), ...restartGaveUp.keys(), ...lastExit.keys()]
      .filter(id => !keep.has(id)));
    // Crash state first, for all of them at once: a restart timer firing while
    // an earlier one is being stopped must find itself cancelled.
    for (const id of dropped) {
      resetCrashTracking(id);
      lastExit.delete(id);
    }
    for (const id of dropped) {
      const proc = processes.get(id);
      if (proc && proc.isRunning) {
        appendProgramLog(id, '[system] Stopped: not in the restored backup');
        await stopProgramAndWait(id);
      }
    }

    const { writeJsonFile } = require('./remote-hosts/json-file');
    const safety = path.join(BACKUP_DIR, `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeJsonFile(safety, buildBackup());

    backupConfigFile();
    writeConfigFile(clean.config);
    cachedConfig = null;
    writeJsonFile(QUICK_COMMANDS_FILE, clean.quick);
    writeJsonFile(DEVICE_SETTINGS_FILE, {});
    for (const [id, entry] of Object.entries(clean.devices)) deviceSettings.setDeviceSettings(DEVICE_SETTINGS_FILE, id, entry);
    // Settings: exactly what the backup had (missing fields go back to the env).
    settingsStore.updateNotificationSettings(SETTINGS_FILE, {
      ntfyUrl: clean.notifications.ntfyUrl || '',
      ntfyToken: clean.notifications.ntfyToken || '',
      discordWebhook: clean.notifications.discordWebhook || '',
      // The server the token was saved for travels with it (none in older
      // backups: then it's only used with a Settings-page URL, as before).
      ntfyTokenHost: typeof clean.notifications.ntfyTokenHost === 'string' ? clean.notifications.ntfyTokenHost : ''
    });
    notifier = buildNotifier();
    console.log(`[manager] Restored a backup (${clean.config.programs.length} programs); previous state saved to ${safety}`);
    broadcastStatus();
    res.json({ success: true, programs: clean.config.programs.length, savedPrevious: path.basename(safety) });
  } catch (err) {
    res.status(500).json({ success: false, error: `Restore failed part-way: ${err.message}. The previous state is in ${BACKUP_DIR}.` });
  } finally {
    releaseMaintenance('restore');
  }
});

// Health check endpoint. Reflects real readiness: returns 503 when the config
// can't be loaded so an uptime monitor actually alerts. `authEnabled` lets the
// web UI know whether it needs to prompt for a token.
app.get('/api/health', (req, res) => {
  let configOk = true;
  try {
    loadConfig();
  } catch (_) {
    configOk = false;
  }
  res.status(configOk ? 200 : 503).json({
    status: configOk ? 'ok' : 'degraded',
    configOk,
    authEnabled: Boolean(API_TOKEN),
    timestamp: new Date().toISOString()
  });
});

// werkzeug/Flask, uvicorn, Dash and many frameworks colorize their startup
// output and announce the address they bound to. Strip ANSI codes first.
const ANSI_PATTERN = /\x1B\[[0-9;]*m/g;

// Extract the listening port from a single log line, or null if none is found.
// Conservative on purpose: a line only counts as an address announcement when
// it references a local bind address or looks like a "server is up" message,
// so unrelated URLs printed in the logs don't get mistaken for the bind port.
function parseListeningPortFromLog(line) {
  const clean = String(line).replace(ANSI_PATTERN, '').trim();

  const looksLikeStartup = /\b(run(?:ning|s)?|listen(?:ing)?|serv(?:e|ing|er)|start(?:ed|ing)?|bound|binding|available)\b/i.test(clean);

  const isLocalBind = (host) => {
    const h = host.toLowerCase();
    return h === '0.0.0.0' || h === '127.0.0.1' || h === 'localhost' ||
      h === '[::]' || h === '[::1]' || /^(?:10|127|192|172)\./.test(h);
  };

  // 1. A full URL is the most reliable signal: http(s)://host:PORT
  const urlMatch = clean.match(/https?:\/\/([^\s/]+?):(\d{2,5})\b/i);
  if (urlMatch && (looksLikeStartup || isLocalBind(urlMatch[1]))) {
    return urlMatch[2];
  }

  // 2. A bare bind-all address (0.0.0.0 / [::]) is almost always the server's own
  //    listen address, so accept it on any line.
  const bindAllMatch = clean.match(/\b(?:0\.0\.0\.0|\[::\]):(\d{2,5})\b/);
  if (bindAllMatch) {
    return bindAllMatch[1];
  }

  // 3. A loopback bind address (127.0.0.1 / localhost / [::1]) is ambiguous — it
  //    also shows up in "Connected to <dependency> at 127.0.0.1:6379" lines — so
  //    only trust it on a line that looks like a startup/serving announcement.
  const loopbackMatch = clean.match(/\b(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})\b/i);
  if (loopbackMatch && looksLikeStartup) {
    return loopbackMatch[1];
  }

  // 4. An explicit "port 8059" / "port: 8059", only on a startup-looking line.
  if (looksLikeStartup) {
    const portMatch = clean.match(/\bport[:=\s]+(\d{2,5})\b/i);
    if (portMatch) {
      return portMatch[1];
    }
  }

  return null;
}

// Start programs and manage processes
// `auto` is set only by the restart-on-crash timer. Any other start (a person,
// autostart, an import) is a fresh beginning: forget earlier crashes and any
// "gave up", and drop a restart that was still waiting.
function startProgram(programId, config, { auto = false } = {}) {
  const program = getProgramConfig(programId, config);
  if (managerShuttingDown) {
    const err = new Error('The manager is shutting down');
    err.code = 'ESHUTDOWN';
    throw err;
  }
  if (maintenance === 'restore') {
    // The program list is being replaced: a program started now could end
    // up running but no longer listed.
    const err = new Error(MAINTENANCE_BUSY.restore);
    err.code = 'ERESTORING';
    throw err;
  }
  const existingProcess = processes.get(programId);

  // Clean up exited processes before starting
  if (existingProcess && !existingProcess.isRunning) {
    processes.delete(programId);
  } else if (existingProcess && existingProcess.isRunning) {
    const err = new Error('Program is already running');
    err.code = 'EALREADY';
    throw err;
  }
  // A fresh start (not the restart timer): forget earlier crashes.
  if (!auto) resetCrashTracking(programId);

  const startScript = path.join(program.path, 'Start.sh');

  if (!fs.existsSync(startScript)) {
    throw new Error(`Start.sh not found at ${startScript}`);
  }

  const env = {
    ...process.env,
    ...program.env
  };

  // detached:true makes the child its own process-group leader so we can later
  // signal the WHOLE group (see signalProcessTree). Many Start.sh scripts don't
  // exec their app — "npm start" forks node, a bare "python app.py" forks python —
  // so killing only bash would orphan the real process and leave its port bound.
  const proc = spawn('bash', [startScript], {
    cwd: program.path,
    env,
    detached: true
  });

  const logs = [];
  processLogs.set(programId, logs);
  // Fresh run — clear any prior exit record and reset reachability/bookkeeping.
  lastExit.delete(programId);
  proc.reachable = undefined;
  proc.killTimer = null;
  proc.stoppedByUser = false;

  const startMarker = `[system] --- started ${new Date().toISOString()} (PID ${proc.pid}) ---`;
  logs.push({ time: new Date().toISOString(), text: startMarker });
  appendLogToFile(programId, [startMarker]);

  // Shared handler for stdout/stderr: buffer lines in memory (capped), mirror
  // them to disk, and detect the bind port. Status is broadcast ONLY when the
  // detected port changes — status carries no log lines, so a per-chunk broadcast
  // was wasted work and could flood clients under a chatty program. (The log
  // panel polls its own endpoint.)
  const handleOutput = (data, isErr) => {
    const lines = data.toString().split('\n').filter(Boolean);
    if (!lines.length) return;
    let portJustDetected = false;
    const rendered = [];
    for (const line of lines) {
      const text = isErr ? `[ERR] ${line}` : line;
      rendered.push(text);
      logs.push({ time: new Date().toISOString(), text });
      // First detected port wins so noisier later lines can't clobber the
      // address the server actually bound to at startup.
      if (!proc.actualPort) {
        const actualPort = parseListeningPortFromLog(line);
        if (actualPort) {
          proc.actualPort = actualPort;
          portJustDetected = true;
        }
      }
      if (logs.length > 1000) logs.shift();
    }
    appendLogToFile(programId, rendered);
    if (portJustDetected) {
      probeAndUpdate(programId); // confirm it is actually listening
      scheduleBroadcast();
    }
  };

  proc.stdout.on('data', (data) => handleOutput(data, false));
  proc.stderr.on('data', (data) => handleOutput(data, true));

  proc.on('error', (err) => {
    appendProgramLog(programId, `[system] Process failed to start: ${err.message}`);
    proc.isRunning = false;
    // After a Stop, keep the force-kill timer while anything of the group is
    // left (an app Start.sh ran without `exec` can outlive bash).
    if (proc.killTimer && !(proc.stoppedByUser && processGroupAlive(proc.pid))) { clearTimeout(proc.killTimer); proc.killTimer = null; }
    // Only mutate shared state if this proc is still the registered one (see the
    // exit handler below for the delete/re-add race this guards against).
    if (processes.get(programId) !== proc) return;
    lastExit.set(programId, { code: null, signal: null, time: Date.now(), clean: false });
    processes.delete(programId);
    broadcastStatus();
  });

  proc.on('exit', (code, signal) => {
    const desc = signal ? `signal ${signal}` : `code ${code}`;
    appendProgramLog(programId, `[system] Process exited with ${desc}`);

    // proc-local bookkeeping is always safe.
    proc.isRunning = false;
    // After a Stop, keep the force-kill timer while anything of the group is
    // left (an app Start.sh ran without `exec` can outlive bash).
    if (proc.killTimer && !(proc.stoppedByUser && processGroupAlive(proc.pid))) { clearTimeout(proc.killTimer); proc.killTimer = null; }

    // But only touch the shared registry/lastExit if THIS proc is still the one
    // registered for the id. After a delete-then-re-add (same folder → same id),
    // a slow old process exiting late must not evict or overwrite the newer live
    // process — otherwise the manager would think the running program is gone.
    if (processes.get(programId) !== proc) return;

    // A code-0 exit, or one we initiated via Stop, is clean; anything else is a
    // crash the UI should surface.
    const clean = code === 0 || proc.stoppedByUser === true;
    lastExit.set(programId, { code, signal, time: Date.now(), clean });
    processes.delete(programId);

    if (!clean) handleCrash(programId, desc);
    broadcastStatus();
  });

  // Track liveness explicitly (proc.killed only reflects signal delivery,
  // not actual process exit) and spawn time for uptime calculation.
  proc.isRunning = true;
  proc.spawnDate = Date.now();

  processes.set(programId, proc);

  // Push the running-state transition to clients now. (We no longer broadcast on
  // every log chunk, so without this the card would stay "stopped" until a port
  // is detected in the logs or the ~5s health probe runs — and never, for a
  // program with no detectable/configured port.)
  scheduleBroadcast();

  return {
    id: programId,
    name: program.name,
    status: 'running',
    pid: proc.pid
  };
}

// Signal the child's entire process group (negative PID). Because programs are
// spawned detached, the bash child leads its own group, so this reaches whatever
// the Start.sh forked (node under npm, python, a waitress worker…) instead of
// leaving it orphaned and holding the port. Falls back to signalling just the
// child, and swallows ESRCH when the group is already gone.
function signalProcessTree(proc, signal) {
  if (!proc || proc.pid == null) return;
  try {
    process.kill(-proc.pid, signal);
  } catch (err) {
    try { proc.kill(signal); } catch (_) { /* already exited */ }
  }
}

function stopProgram(programId) {
  const proc = processes.get(programId);
  // Stop while a crash restart is waiting means "don't bring it back".
  const hadPendingRestart = pendingRestarts.has(programId);
  resetCrashTracking(programId);
  if (!proc || !proc.isRunning) {
    if (hadPendingRestart) {
      appendProgramLog(programId, '[system] Automatic restart cancelled');
      scheduleBroadcast();
      return { id: programId, status: 'restart cancelled' };
    }
    throw new Error('Program is not running');
  }

  proc.stoppedByUser = true;
  signalProcessTree(proc, 'SIGTERM');

  // Force-kill the whole group after 10s if it hasn't exited. Keep the handle so
  // the exit/error handler can clear it — otherwise every stop leaked a 10s timer.
  if (proc.killTimer) clearTimeout(proc.killTimer);
  proc.killTimer = setTimeout(() => {
    // The group, not just the bash leader: an app Start.sh launched without
    // `exec` can outlive it and keep the port.
    if (proc.isRunning || processGroupAlive(proc.pid)) {
      signalProcessTree(proc, 'SIGKILL');
    }
  }, 10000);
  if (proc.killTimer.unref) proc.killTimer.unref();

  return {
    id: programId,
    status: 'stopping'
  };
}

// Stop a program and resolve once it has actually exited (or after a bounded
// wait). Restart uses this instead of a fixed delay so it never races a slow
// graceful shutdown and ends up failing while leaving the program stopped.
function stopProgramAndWait(programId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const proc = processes.get(programId);
    if (!proc || !proc.isRunning) {
      return resolve(); // already stopped — nothing to wait for
    }
    let settled = false;
    const done = () => { if (settled) return; settled = true; resolve(); };
    // bash exiting isn't enough: wait for the rest of its process group too
    // (the force-kill at 10s takes care of a stubborn one).
    const waitGroup = () => {
      if (settled) return;
      if (!processGroupAlive(proc.pid)) return done();
      setTimeout(waitGroup, 100);
    };
    proc.once('exit', waitGroup);
    // Safety net: SIGKILL lands at 10s, so everything should be gone before this.
    const t = setTimeout(done, timeoutMs);
    if (t.unref) t.unref();
    try {
      stopProgram(programId);
    } catch (_) {
      done();
    }
  });
}

// Start a program once its expected port is actually free. bash exiting doesn't
// guarantee a server it backgrounded (e.g. `python app.py &`) has released its
// listening socket yet, so relaunching too early hits EADDRINUSE and the fresh
// process crashes. Assumes any previous instance was already stopped/awaited.
// Shared by /api/programs/:id/restart and the import-update auto-restart.
async function startProgramWhenPortFree(programId, config, options) {
  await new Promise(r => setTimeout(r, 300));
  const program = getProgramConfig(programId, config);
  const expectedPort = program && program.env && (program.env.PORT || program.env.port);
  if (expectedPort) {
    const deadline = Date.now() + 3000;
    const stillTaken = async () => {
      const listening = isPortListening(expectedPort);
      return listening === undefined ? probePort(expectedPort) : listening;
    };
    while (Date.now() < deadline && await stillTaken()) {
      await new Promise(r => setTimeout(r, 200));
    }
  }
  return startProgramChecked(programId, config, options);
}

// ---------------------------------------------------------------------------
// Port-in-use check (see port-check.js)
// ---------------------------------------------------------------------------
function expectedPortOf(program) {
  const raw = program && program.env && (program.env.PORT || program.env.port);
  const port = parseInt(raw, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

// Throws (code EPORTINUSE) with a message naming whatever already listens on
// the program's PORT. Programs without a PORT can't be checked and just start.
async function assertPortFree(programId, config) {
  const program = getProgramConfig(programId, config);
  const port = expectedPortOf(program);
  if (!port) return;
  let holder = findPortListener(port);
  if (holder === undefined) holder = (await probePort(port)) ? { pid: null } : null; // no /proc (not Linux)
  if (!holder) return;

  // Programs are their own process-group leaders (spawned detached), so a
  // listener in one of their groups names the managed program behind it.
  let who = null;
  if (holder.pgrp) {
    for (const [id, proc] of processes.entries()) {
      if (proc.isRunning && proc.pid === holder.pgrp) {
        const other = config.programs.find(p => p.id === id);
        who = `your program "${other ? other.name : id}"`;
      }
    }
  }
  if (!who) {
    who = holder.pid
      ? `${holder.command || 'a process'} (PID ${holder.pid})`
      : "another process (run by a different user, so it can't be named)";
  }
  const err = new Error(`Port ${port} is already in use by ${who}. Stop that, or change this program's PORT.`);
  err.code = 'EPORTINUSE';
  throw err;
}

// startProgram plus the port check. Every start goes through here except the
// raw call inside it; a program that's already running gets startProgram's
// own "already running" error rather than a port complaint about itself.
// `options.shouldAbort` (crash restarts) is checked after the awaits, right
// before launching; when it says stop, nothing starts and null comes back.
async function startProgramChecked(programId, config, options = {}) {
  const current = processes.get(programId);
  if (!(current && current.isRunning)) await assertPortFree(programId, config);
  if (options.shouldAbort && options.shouldAbort()) return null;
  return startProgram(programId, config, options);
}

// ---------------------------------------------------------------------------
// Restart on crash
// ---------------------------------------------------------------------------
function resetCrashTracking(programId) {
  const pending = pendingRestarts.get(programId);
  if (pending) {
    clearTimeout(pending.timer);
    pending.cancelled = true; // a restart already under way checks this before launching
  }
  pendingRestarts.delete(programId);
  crashHistory.delete(programId);
  restartGaveUp.delete(programId);
}

function cancelAllPendingRestarts() {
  for (const pending of pendingRestarts.values()) {
    clearTimeout(pending.timer);
    pending.cancelled = true;
  }
  pendingRestarts.clear();
}

// For the status payload: a restart waiting to fire, or that we gave up.
function restartStatus(programId) {
  const pending = pendingRestarts.get(programId);
  if (pending) {
    return {
      pending: true,
      inMs: pending.inFlight ? 0 : Math.max(0, pending.at - Date.now()),
      attempt: pending.attempt,
      maxAttempts: pending.maxAttempts
    };
  }
  const gaveUp = restartGaveUp.get(programId);
  if (gaveUp) return { gaveUp: true, crashes: gaveUp.crashes };
  return null;
}

// A program exited with an error (not via Stop). Report it, and bring it back
// if its "Restart on crash" switch is on, within the limits of restart-policy.
function handleCrash(programId, desc) {
  if (managerShuttingDown) return;
  let program = null;
  try { program = loadConfig().programs.find(p => p.id === programId) || null; } catch (_) { /* keep null */ }
  if (!program) return; // deleted meanwhile
  const name = program.name || programId;

  if (!program.restartOnCrash) {
    notifier.notify({
      title: `${name} crashed`,
      message: `Exited with ${desc}. Restart on crash is off.`,
      priority: 'high',
      tags: ['warning']
    });
    return;
  }

  const plan = planRestart([...(crashHistory.get(programId) || []), Date.now()]);
  crashHistory.set(programId, plan.recent);

  if (plan.giveUp) {
    restartGaveUp.set(programId, { crashes: plan.crashes, time: Date.now() });
    appendProgramLog(programId,
      `[system] Gave up restarting after ${plan.crashes} crashes in 10 minutes. Start it by hand once it's fixed.`);
    notifier.notify({
      title: `${name} keeps crashing`,
      message: `Exited with ${desc}. Gave up after ${plan.crashes} crashes in 10 minutes; start it by hand once it's fixed.`,
      priority: 'urgent',
      tags: ['rotating_light']
    });
    return;
  }

  const seconds = Math.round(plan.delayMs / 1000);
  appendProgramLog(programId,
    `[system] Crashed (${desc}); restarting in ${seconds}s (attempt ${plan.attempt} of ${plan.maxAttempts})`);
  notifier.notify({
    title: `${name} crashed`,
    message: `Exited with ${desc}. Restarting in ${seconds}s (attempt ${plan.attempt} of ${plan.maxAttempts}).`,
    priority: 'high',
    tags: ['warning']
  });

  // The entry stays in pendingRestarts until the attempt has finished, so a
  // Stop, a manual Start or a shutdown arriving mid-start can cancel it.
  const entry = {
    timer: null, at: Date.now() + plan.delayMs, attempt: plan.attempt, maxAttempts: plan.maxAttempts,
    inFlight: false, cancelled: false
  };
  const shouldAbort = () => entry.cancelled || managerShuttingDown;
  let retryLater = false;
  const attempt = async () => {
    entry.inFlight = true;
    retryLater = false;
    try {
      if (shouldAbort()) return;
      const current = processes.get(programId);
      if (current && current.isRunning) return; // someone started it meanwhile
      let config;
      try { config = loadConfig(); } catch (_) { config = cachedConfig; }
      const stillWanted = config && config.programs.find(p => p.id === programId && p.restartOnCrash);
      if (!stillWanted) return; // deleted, or the switch was turned off
      try {
        const started = await startProgramWhenPortFree(programId, config, { auto: true, shouldAbort });
        if (started) appendProgramLog(programId, `[system] Restarted automatically (attempt ${plan.attempt})`);
      } catch (err) {
        // Started by hand meanwhile, cancelled, or the manager is going down:
        // nothing went wrong with the program itself.
        if (err.code === 'ERESTORING' && !shouldAbort()) {
          // A backup is being restored: try again once it's done (a program
          // the restore drops has this restart cancelled meanwhile).
          entry.inFlight = false;
          entry.at = Date.now() + 2000;
          entry.timer = setTimeout(attempt, 2000);
          if (entry.timer.unref) entry.timer.unref();
          retryLater = true;
          return;
        }
        if (shouldAbort() || ['EALREADY', 'ESHUTDOWN'].includes(err.code)) return;
        // Couldn't even launch (Start.sh gone, port taken...): counts as another crash.
        appendProgramLog(programId, `[system] Automatic restart failed: ${err.message}`);
        if (pendingRestarts.get(programId) === entry) pendingRestarts.delete(programId);
        handleCrash(programId, `a failed start (${err.message})`);
      }
    } finally {
      if (!retryLater && pendingRestarts.get(programId) === entry) pendingRestarts.delete(programId);
      broadcastStatus();
    }
  };
  entry.timer = setTimeout(attempt, plan.delayMs);
  if (entry.timer.unref) entry.timer.unref();
  pendingRestarts.set(programId, entry);
}

// Launch all programs marked with autostart: true
async function launchAutostart(config) {
  if (!config || !Array.isArray(config.programs)) return;

  const autostartPrograms = config.programs.filter(p => p.autostart === true);
  if (autostartPrograms.length === 0) return;

  console.log(`\n📦 Autostarting ${autostartPrograms.length} program(s)...`);
  const failed = [];
  for (const program of autostartPrograms) {
    if (managerShuttingDown) break;
    try {
      const result = await startProgramChecked(program.id, config);
      console.log(`  ✓ ${program.name} (${program.id}) started [PID ${result.pid}]`);
    } catch (err) {
      if (err.code === 'ESHUTDOWN') break; // the manager is going down, not a failure
      console.error(`  ✗ ${program.name} (${program.id}) failed to start: ${err.message}`);
      appendProgramLog(program.id, `[system] Autostart failed: ${err.message}`);
      failed.push(`${program.name || program.id}: ${err.message}`);
    }
  }
  console.log();
  broadcastStatus();
  // After a reboot nobody is watching the console: say what didn't come up.
  if (failed.length) {
    notifier.notify({
      title: failed.length === 1 ? '1 program didn\'t autostart' : `${failed.length} programs didn't autostart`,
      message: failed.join('\n'),
      priority: 'high',
      tags: ['warning']
    });
  }
}

// Browse a directory and return discovered projects (without modifying config)
// ---------------------------------------------------------------------------
// Project import / discovery helpers
// ---------------------------------------------------------------------------

// Regenerate config.json from a projects directory, preserving per-program URL
// overrides for programs matched by ID. Shared by /api/rediscover and /api/import-repo.
function runRediscovery(projectsDir) {
  // An import's clone can outlast the start of a restore: don't write over it.
  if (maintenance === 'restore') throw new Error(MAINTENANCE_BUSY.restore);
  if (!projectsDir) {
    throw new Error('No projects directory specified. Set PROJECTS_DIR or pass projectsDir.');
  }
  if (!fs.existsSync(projectsDir)) {
    throw new Error(`Projects directory not found: ${projectsDir}`);
  }

  const existingConfig = fs.existsSync(CONFIG_FILE) ? loadConfig() : null;

  const { discoverProjects, generateConfig } = require('./discover-projects');
  const projects = discoverProjects(projectsDir);

  // Guard against clobbering a good config with an empty one. A rediscover that
  // finds nothing (wrong PROJECTS_DIR, or every project temporarily missing its
  // Start.sh) must not wipe every configured program. The import flow just cloned
  // a repo so it always finds at least that one — this only trips on a misfire.
  if (projects.length === 0 &&
      existingConfig && Array.isArray(existingConfig.programs) &&
      existingConfig.programs.length > 0) {
    throw new Error(
      'Discovery found no projects with a Start.sh; refusing to overwrite the ' +
      `existing config of ${existingConfig.programs.length} program(s). ` +
      'Check the projects directory.'
    );
  }

  // Backup existing config before we overwrite it.
  const backupFile = backupConfigFile();
  if (backupFile) {
    console.log(`[manager] Backed up config to: ${backupFile}`);
  }

  const newConfig = preserveExistingProgramOverrides(generateConfig(projects), existingConfig);
  validateConfig(newConfig);

  writeConfigFile(newConfig);
  console.log(`[manager] Regenerated config with ${projects.length} project(s)`);

  // Clear cache so the next read reloads.
  cachedConfig = null;
  cachedConfigMtimeMs = null;

  return projects;
}

// Derive a safe folder name from a git URL (or an explicit override).
function deriveRepoFolderName(repoUrl, override) {
  let name = (override || '').trim();
  if (!name) {
    // Strip query/fragment and trailing slashes, drop a ".git" suffix, then take
    // the last path segment. Handles both URL and scp-like (git@host:owner/repo).
    let u = String(repoUrl || '').trim().replace(/[#?].*$/, '').replace(/\/+$/, '');
    u = u.replace(/\.git$/i, '');
    name = u.split(/[/:]/).filter(Boolean).pop() || '';
  }
  // Sanitize to a safe directory name.
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
}

// Basic allowlist validation so we never hand arbitrary/option-like strings to git.
// Returns an error message string, or null when the URL looks acceptable.
function validateGitUrl(repoUrl) {
  const url = String(repoUrl || '').trim();
  if (!url) return 'Repository URL is required.';
  if (url.startsWith('-')) return 'Invalid repository URL.';
  const ok =
    /^https?:\/\/\S+$/i.test(url) ||
    /^git:\/\/\S+$/i.test(url) ||
    /^ssh:\/\/\S+$/i.test(url) ||
    /^[a-z0-9._-]+@[a-z0-9._-]+:\S+$/i.test(url); // scp-like git@host:owner/repo
  if (!ok) {
    return 'Unsupported repository URL. Use https://, git://, ssh://, or git@host:owner/repo.';
  }
  return null;
}

// Is this a syntactically safe git branch/ref name? The previous regex allowed a
// leading '-', '..', and leading/trailing '/', which git rejects at runtime — so
// a bad branch surfaced as an opaque HTTP 500 instead of a clean 400. Mirror
// git-check-ref-format's key rules so we reject those up front.
function isValidGitBranch(name) {
  const b = String(name || '');
  if (!b || b.length > 255) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(b)) return false; // conservative charset (no spaces, ~, ^, :, ?, *, [, \)
  if (/^[-./]/.test(b)) return false;              // no leading dash, dot, or slash
  if (/[/.]$/.test(b)) return false;               // no trailing slash or dot
  if (b.includes('..') || b.includes('//')) return false;
  if (b.endsWith('.lock')) return false;
  return true;
}

// Strip credentials embedded in a URL (scheme://user:token@host/…) before git
// output goes into an HTTP response or a log line, so a token pasted into the
// repo URL isn't echoed back on error.
function sanitizeGitOutput(text) {
  return String(text || '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
}

// Normalize a remote URL for equality checks: drop credentials, a trailing
// ".git", trailing slashes, and lowercase. Best-effort — used only to detect a
// re-import whose URL doesn't match the clone already sitting at that folder.
function normalizeRepoUrlForCompare(url) {
  return String(url || '').trim()
    .replace(/\/\/[^/@\s]+@/, '//') // drop credentials
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

// Run one git subcommand, capturing combined stdout+stderr, with a hard timeout
// so a hung/prompting git can never wedge the manager. Resolves the trimmed
// output on a clean exit; rejects (with credentials scrubbed) otherwise. A single
// `settled` guard prevents a late exit from double-settling after a timeout.
function runGitCommand(args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const git = spawn('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });

    let out = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    git.stdout.on('data', d => { out += d.toString(); });
    git.stderr.on('data', d => { out += d.toString(); });

    const timer = setTimeout(() => {
      git.kill('SIGKILL');
      finish(reject, new Error('git operation timed out after 180s.'));
    }, timeoutMs);

    git.on('error', (err) => {
      finish(reject, new Error(`Failed to run git: ${err.message}. Is git installed?`));
    });

    git.on('exit', (code) => {
      if (code === 0) {
        finish(resolve, out.trim());
      } else {
        finish(reject, new Error(
          `git exited with code ${code}: ${sanitizeGitOutput(out.trim()).slice(-500)}`
        ));
      }
    });
  });
}

// Clone a repo into destPath, or — when destPath is already a git repo — update it
// to the latest upstream of the requested (or current) branch. Uses spawn with an
// args array (never a shell string) to avoid command injection.
//
// The update path deliberately uses `fetch` + `reset --hard` instead of
// `pull --ff-only`. A plain ff-only pull ABORTS on the common real-world update
// cases and returned an opaque 500 — an untracked file the update now tracks (e.g.
// a Start.sh this manager scaffolded), a force-pushed/rebased upstream, or local
// edits all break it. These clones are deployment copies of upstream, so "update"
// means "match upstream": local edits to tracked files are discarded, while
// untracked files not tracked upstream (a generated .venv) are left in place.
async function cloneOrUpdateRepo(repoUrl, destPath, branch) {
  const existedBefore = fs.existsSync(destPath);
  const isGitRepo = existedBefore && fs.existsSync(path.join(destPath, '.git'));

  if (existedBefore && !isGitRepo) {
    throw new Error(
      `A non-git folder already exists at ${destPath}. Remove it or choose a different name.`
    );
  }

  if (!isGitRepo) {
    // Fresh clone. If it fails (including a SIGKILL on timeout, which skips git's
    // own cleanup), remove the partial directory we caused so the name isn't
    // permanently wedged for every future import. Only remove what we created.
    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push('--', repoUrl, destPath);
    try {
      const output = await runGitCommand(args);
      return { updated: false, output };
    } catch (err) {
      if (!existedBefore) {
        try { fs.rmSync(destPath, { recursive: true, force: true }); } catch (_) { /* best effort */ }
      }
      throw err;
    }
  }

  // Update path. First guard against silently updating an UNRELATED repo that
  // merely derived the same folder name: if the clone's origin doesn't match the
  // requested URL, refuse rather than pull someone else's code under this name.
  let originUrl = '';
  try {
    originUrl = (await runGitCommand(['-C', destPath, 'remote', 'get-url', 'origin'])).trim();
  } catch (_) {
    originUrl = '';
  }
  if (originUrl && normalizeRepoUrlForCompare(originUrl) !== normalizeRepoUrlForCompare(repoUrl)) {
    throw new Error(
      `A different repository is already imported under this name (origin ${sanitizeGitOutput(originUrl)}). ` +
      'Choose a different folder name, or delete the existing program (with "remove files") first.'
    );
  }

  // Resolve which branch to update to: the caller's choice, else the currently
  // checked-out branch, else the remote's default (fetched via the literal ref
  // "HEAD", which resolves to origin's default branch — also covers detached HEAD).
  let targetBranch = (branch || '').trim();
  if (!targetBranch) {
    try {
      const cur = (await runGitCommand(['-C', destPath, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      if (cur && cur !== 'HEAD') targetBranch = cur;
    } catch (_) { /* detached or unknown — fall back to the remote default below */ }
  }

  const fetchRef = targetBranch || 'HEAD';
  await runGitCommand(['-C', destPath, 'fetch', '--depth', '1', 'origin', fetchRef]);
  const resetOut = await runGitCommand(['-C', destPath, 'reset', '--hard', 'FETCH_HEAD']);

  // If the caller asked for a specific branch, move the local branch label onto
  // the fetched tip so the switch persists — otherwise a later update with no
  // branch would resolve the OLD branch name and silently revert. The working
  // tree already matches FETCH_HEAD (we just reset to it), so this touches only
  // the ref and can't hit an untracked-file conflict. Best-effort: a failure here
  // doesn't undo the successful content update.
  if (targetBranch) {
    try { await runGitCommand(['-C', destPath, 'checkout', '-B', targetBranch]); } catch (_) { /* label only */ }
  }

  const label = targetBranch ? `Updated to latest ${targetBranch}` : 'Updated to origin default branch';
  return { updated: true, output: `${label} — ${resetOut}`.trim() };
}

// Read a small file from the project, returning '' if absent/unreadable.
function readProjectFile(projectPath, name) {
  try { return fs.readFileSync(path.join(projectPath, name), 'utf8'); }
  catch (_) { return ''; }
}

function safeParseJson(text) {
  try { return JSON.parse(text); } catch (_) { return null; }
}

// Work out how to launch a freshly-imported project. A repo can ship BOTH a
// package.json (often just a JS frontend or tooling) and a Python backend, so we
// can't blindly prefer whichever manifest we see first — that launched the wrong
// program (e.g. `npm start` on an OCR app whose real server is Python). Prefer a
// Python web app when one is present; otherwise Node when it has a real start
// command; otherwise a placeholder — never a launcher guaranteed to crash (a
// nonexistent app.py, or `npm start` with no start script defined).
function detectImportRuntime(projectPath) {
  const has = (f) => fs.existsSync(path.join(projectPath, f));

  // --- Python signals ---
  const pyEntry = ['app.py', 'main.py', 'run.py', 'server.py', 'wsgi.py', 'asgi.py', 'manage.py']
    .find(has) || null;
  const reqs = has('requirements.txt') ? readProjectFile(projectPath, 'requirements.txt') : '';
  const entrySrc = pyEntry ? readProjectFile(projectPath, pyEntry) : '';
  const pyHay = `${reqs}\n${entrySrc}`.toLowerCase();
  const pyWebFramework =
    /\b(flask|fastapi|uvicorn|starlette|streamlit|django|gunicorn|bottle|tornado|aiohttp|sanic|quart|hypercorn|waitress)\b/
      .test(pyHay);

  // --- Node signals ---
  const pkg = has('package.json') ? safeParseJson(readProjectFile(projectPath, 'package.json')) : null;
  const nodeStart = !!(pkg && pkg.scripts && typeof pkg.scripts.start === 'string' && pkg.scripts.start.trim());
  const pkgMain = pkg && typeof pkg.main === 'string' && has(pkg.main) ? pkg.main : null;
  const nodeEntry = nodeStart ? null : (pkgMain || ['server.js', 'index.js', 'app.js'].find(has) || null);
  const nodeRunnable = nodeStart || !!nodeEntry;

  // Python wins when it has an entry AND either Node isn't runnable or the repo
  // clearly declares a Python web framework (the inventoryocr shape: Python
  // backend + JS frontend). Otherwise Node if runnable, then Python-if-any-entry,
  // then placeholder.
  if (pyEntry && (!nodeRunnable || pyWebFramework)) {
    return { kind: 'python', pyEntry, pyHay, entrySrc, hasManage: has('manage.py'), hasReqs: !!reqs };
  }
  if (nodeRunnable) {
    return { kind: 'node', nodeStart, nodeEntry, hasPkg: !!pkg };
  }
  if (pyEntry) {
    return { kind: 'python', pyEntry, pyHay, entrySrc, hasManage: has('manage.py'), hasReqs: !!reqs };
  }
  return { kind: 'placeholder' };
}

// Build the shell command that actually launches a detected Python web app. A
// bare `python app.py` never binds a port for apps meant to run under
// flask/streamlit/uvicorn/gunicorn/django, so pick the right launcher; fall back
// to running the script directly when it self-serves or the framework is unknown.
function buildPythonLaunch({ pyEntry, pyHay, entrySrc, hasManage }) {
  const moduleName = pyEntry.replace(/\.py$/i, '');
  // Detect the app/ASGI/WSGI callable's name so the launcher targets the right
  // object. Prefer an explicit framework constructor (`api = FastAPI()`); fall
  // back to a bare `application =`/`app =` module-level assignment (the WSGI
  // convention is `application`). Default to `app` when nothing is found.
  let appVar = 'app';
  const ctorMatch = entrySrc.match(/^\s*([A-Za-z_]\w*)\s*=\s*(?:FastAPI|Flask|Quart|Starlette|Sanic|Bottle)\s*\(/m);
  if (ctorMatch) {
    appVar = ctorMatch[1];
  } else {
    const asnMatch = entrySrc.match(/^\s*(application|app)\s*=/m);
    if (asnMatch) appVar = asnMatch[1];
  }
  const selfServes = /if\s+__name__\s*==\s*['"]__main__['"]/.test(entrySrc) &&
    /\.run\s*\(|run_simple|serve_forever|uvicorn\.run|\.serve\s*\(|make_server|httpd/i.test(entrySrc);

  if (/\bstreamlit\b/.test(pyHay)) {
    return `exec "$VENV_PY" -m streamlit run "${pyEntry}" --server.address "$HOST" --server.port "$PORT"`;
  }
  if (/\bdjango\b/.test(pyHay) && hasManage) {
    return 'exec "$VENV_PY" manage.py runserver "$HOST:$PORT"';
  }
  if (selfServes) {
    return `exec "$VENV_PY" "${pyEntry}"`;
  }
  if (/\b(fastapi|uvicorn|starlette)\b/.test(pyHay)) {
    return `exec "$VENV_PY" -m uvicorn "${moduleName}:${appVar}" --host "$HOST" --port "$PORT"`;
  }
  if (/\bflask\b/.test(pyHay)) {
    // Use module:callable so a Flask instance not named `app` is still found.
    return `exec "$VENV_PY" -m flask --app "${moduleName}:${appVar}" run --host "$HOST" --port "$PORT"`;
  }
  if (/\bgunicorn\b/.test(pyHay)) {
    return `exec "$VENV_PY" -m gunicorn "${moduleName}:${appVar}" --bind "$HOST:$PORT"`;
  }
  return `exec "$VENV_PY" "${pyEntry}"`; // best effort: run the script directly
}

// If a freshly cloned project has no Start.sh, scaffold a working one so the
// manager can launch it. Runtime detection (detectImportRuntime) picks Node vs a
// Python web app vs a placeholder, and never emits a command known to fail.
function scaffoldStartScript(projectPath) {
  const startPath = path.join(projectPath, 'Start.sh');
  if (fs.existsSync(startPath)) {
    return { created: false };
  }

  const info = detectImportRuntime(projectPath);
  let body;
  const kind = info.kind;

  if (kind === 'node') {
    // Install on first run AND whenever the manifest changed — a plain
    // `[ -d node_modules ] || npm install` never reinstalls after a git update,
    // so an updated program would be tested against stale dependencies.
    const install = info.hasPkg
      ? [
          '# Install deps on first run and whenever package.json/lock changed (e.g. after a git update).',
          'if [ ! -d node_modules ] || [ package.json -nt node_modules ] || { [ -f package-lock.json ] && [ package-lock.json -nt node_modules ]; }; then',
          '  echo "[SETUP] Installing npm dependencies..."',
          '  npm install',
          'fi'
        ].join('\n')
      : '# (no package.json — nothing to install)';
    const launch = info.nodeStart ? 'exec npm start' : `exec node "${info.nodeEntry}"`;
    body = [
      '#!/usr/bin/env bash',
      '# Auto-generated by HTTP Server Manager on import. Edit as needed.',
      'set -euo pipefail',
      'cd "$(dirname "${BASH_SOURCE[0]}")"',
      '',
      'export HOST="${HOST:-0.0.0.0}"',
      '# Default off 3000 — that is the manager\'s own port. Change to suit your app.',
      'export PORT="${PORT:-8080}"',
      '',
      install,
      launch,
      ''
    ].join('\n');
  } else if (kind === 'python') {
    const launch = buildPythonLaunch(info);
    body = [
      '#!/usr/bin/env bash',
      '# Auto-generated by HTTP Server Manager on import. Edit as needed.',
      'set -euo pipefail',
      'APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'cd "$APP_DIR"',
      '',
      'VENV_PY="$APP_DIR/.venv/bin/python"',
      'if [[ ! -x "$VENV_PY" ]]; then',
      '  SYS_PY="$(command -v python3 || true)"',
      '  [[ -n "$SYS_PY" ]] || { echo "[ERROR] python3 not found"; exit 1; }',
      '  echo "[SETUP] Creating virtualenv at .venv..."',
      '  "$SYS_PY" -m venv "$APP_DIR/.venv"',
      'fi',
      '',
      '# Install requirements on first run and whenever requirements.txt changed',
      '# (e.g. after a git update) — a stamp file avoids a slow reinstall on every',
      '# unchanged repeat start, while still picking up dependency updates.',
      'REQ_STAMP="$APP_DIR/.venv/.requirements-installed"',
      'if [[ -f requirements.txt && ( ! -f "$REQ_STAMP" || requirements.txt -nt "$REQ_STAMP" ) ]]; then',
      '  echo "[SETUP] Installing requirements..."',
      '  "$VENV_PY" -m pip install --upgrade pip >/dev/null',
      '  "$VENV_PY" -m pip install -r requirements.txt',
      '  touch "$REQ_STAMP"',
      'fi',
      '',
      'export HOST="${HOST:-0.0.0.0}"',
      'export PORT="${PORT:-8000}"',
      '',
      `echo "[RUN] Launching ${info.pyEntry} (HOST=$HOST PORT=$PORT)"`,
      launch,
      ''
    ].join('\n');
  } else {
    body = [
      '#!/usr/bin/env bash',
      '# Auto-generated placeholder — EDIT THIS before starting the program.',
      '# The manager could not detect how to launch this project. Replace the',
      '# command below with the one that starts your app, and set PORT to the',
      '# port it listens on.',
      'set -euo pipefail',
      'cd "$(dirname "${BASH_SOURCE[0]}")"',
      '',
      'export HOST="${HOST:-0.0.0.0}"',
      'export PORT="${PORT:-8080}"',
      '',
      'echo "[manager] Start.sh for this project is not configured yet." >&2',
      'echo "[manager] Edit $(pwd)/Start.sh to launch your app." >&2',
      'exit 1',
      ''
    ].join('\n');
  }

  fs.writeFileSync(startPath, body, { mode: 0o755 });
  return { created: true, kind };
}

// Resolve a path and confirm it is inside PROJECTS_DIR (or equal to it). Used to
// keep browse / add / update from ranging over the whole filesystem, matching the
// guard the git-import flow already applies to clone destinations.
function isInsideProjectsDir(targetPath) {
  try {
    const root = path.resolve(PROJECTS_DIR);
    const resolved = path.resolve(targetPath);

    // Lexical containment first — this works even for paths that don't exist yet
    // (e.g. a not-yet-created program folder) and preserves the original behavior.
    const lexicallyInside = resolved === root || resolved.startsWith(root + path.sep);
    if (!lexicallyInside) return false;

    // Then defend against a symlink *inside* the tree that escapes it: realpath the
    // root and the nearest existing ancestor of the target, and re-check
    // containment against the resolved locations. If anything can't be resolved
    // (root or ancestor missing), fall back to the lexical result — never a
    // regression, only a tightening when the real path can be determined.
    let realRoot;
    try { realRoot = fs.realpathSync(root); } catch (_) { return lexicallyInside; }

    let probe = resolved;
    const rest = [];
    while (probe !== path.dirname(probe) && !fs.existsSync(probe)) {
      rest.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
    let realProbe;
    try { realProbe = fs.realpathSync(probe); } catch (_) { return lexicallyInside; }

    const realTarget = rest.length ? path.join(realProbe, ...rest) : realProbe;
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  } catch (_) {
    return false;
  }
}

app.get('/api/browse-projects', (req, res) => {
  const dir = req.query.dir || PROJECTS_DIR;

  if (!dir) {
    return res.status(400).json({ success: false, error: 'No directory specified' });
  }

  // Confine browsing to the projects folder so this can't enumerate arbitrary
  // host directories (e.g. ?dir=/etc, /root, /home).
  if (!isInsideProjectsDir(dir)) {
    return res.status(403).json({ success: false, error: 'Directory is outside the projects folder' });
  }

  if (!fs.existsSync(dir)) {
    return res.status(404).json({ success: false, error: `Directory not found: ${dir}` });
  }

  try {
    const { parseStartScript, discoverProjects } = require('./discover-projects');
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const results = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const projectPath = path.join(dir, entry.name);
      const startScriptPath = path.join(projectPath, 'Start.sh');
      if (!fs.existsSync(startScriptPath)) continue;

      const { env } = parseStartScript(startScriptPath);
      if (!env.HOST) env.HOST = '0.0.0.0';

      // Build display name from folder name
      const displayName = entry.name
        .replace(/[-_]/g, ' ')
        .split(' ')
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');

      const id = entry.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

      // Check if already in config
      const config = loadConfig();
      const alreadyAdded = config.programs.some(p => p.path === projectPath);

      results.push({ id, name: displayName, path: projectPath, env, alreadyAdded });
    }

    res.json({ success: true, projects: results, dir });
  } catch (err) {
    console.error('[manager] Browse projects failed:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Rediscover projects and regenerate config
app.post('/api/rediscover', requireApiToken, (req, res) => {
  console.log('[manager] Rediscovery requested via /api/rediscover');

  try {
    const projectsDir = req.body.projectsDir || PROJECTS_DIR;
    const projects = runRediscovery(projectsDir);

    res.json({
      success: true,
      message: `Rediscovered ${projects.length} project(s)`,
      projectCount: projects.length
    });

    // Broadcast updated status to all clients
    setTimeout(() => broadcastStatus(), 500);
  } catch (err) {
    console.error('[manager] Rediscovery failed:', err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Import a program from a git repository: clone it into the projects folder,
// scaffold a Start.sh if the repo doesn't ship one, then rediscover so it shows
// up in the manager. Cloning uses spawn(git, [...]) — never a shell string.
app.post('/api/import-repo', requireApiToken, async (req, res) => {
  try {
    const { repoUrl, branch, name } = req.body || {};

    const urlError = validateGitUrl(repoUrl);
    if (urlError) {
      return res.status(400).json({ success: false, error: urlError });
    }

    const folderName = deriveRepoFolderName(repoUrl, name);
    if (!folderName) {
      return res.status(400).json({
        success: false,
        error: 'Could not determine a folder name from the URL. Provide a name explicitly.'
      });
    }

    const cleanBranch = (branch || '').trim();
    if (cleanBranch && !isValidGitBranch(cleanBranch)) {
      return res.status(400).json({ success: false, error: 'Invalid branch name.' });
    }

    // Ensure the projects directory exists, then resolve the destination and
    // guard against a name that would escape the projects folder.
    fs.mkdirSync(PROJECTS_DIR, { recursive: true });
    const resolvedRoot = path.resolve(PROJECTS_DIR);
    const resolvedDest = path.resolve(path.join(PROJECTS_DIR, folderName));
    if (resolvedDest !== resolvedRoot && !resolvedDest.startsWith(resolvedRoot + path.sep)) {
      return res.status(400).json({ success: false, error: 'Invalid destination path.' });
    }

    // Serialize concurrent imports to the SAME folder: two at once could race —
    // one request's failure-cleanup rmSync deleting the other's fresh clone, or
    // colliding on git's index.lock. Imports to different folders still run freely.
    if (importsInFlight.has(resolvedDest)) {
      return res.status(409).json({
        success: false,
        error: 'An import for this program is already in progress. Try again in a moment.'
      });
    }
    importsInFlight.add(resolvedDest);

    try {
      // If this is an update (the folder is already a git repo) and the program is
      // currently running, stop it first: `reset --hard` rewrites files underneath a
      // live process, which can leave a half-updated, corrupted runtime. Remember it
      // was running so we can bring it back on the updated code afterward.
      let runningId = null;
      if (fs.existsSync(path.join(resolvedDest, '.git'))) {
        try {
          const cfg = loadConfig();
          const running = (cfg.programs || []).find(p =>
            path.resolve(p.path) === resolvedDest && processes.get(p.id) && processes.get(p.id).isRunning
          );
          if (running) {
            runningId = running.id;
            console.log(`[manager] Stopping running program ${running.id} before update`);
            await stopProgramAndWait(running.id);
          }
        } catch (_) { /* best effort — proceed with the update either way */ }
      }

      console.log(`[manager] Importing ${repoUrl} -> ${resolvedDest}`);
      const cloneResult = await cloneOrUpdateRepo(String(repoUrl).trim(), resolvedDest, cleanBranch);

      // Make sure the manager can actually launch it.
      const scaffold = scaffoldStartScript(resolvedDest);

      // Regenerate config so the new project appears in the UI.
      const projects = runRediscovery(PROJECTS_DIR);
      const imported = projects.find(p => path.resolve(p.path) === resolvedDest) || null;

      // If we stopped a running program to update it, bring it back up on the new
      // code so update-and-retest stays a single action. Only on update (it was
      // already running with a working Start.sh) — never on a first clone.
      let restarted = false;
      if (runningId && imported) {
        try {
          await startProgramWhenPortFree(imported.id, loadConfig());
          restarted = true;
        } catch (err) {
          console.error(`[manager] Auto-restart after update failed: ${err.message}`);
        }
      }

      const bits = [`${cloneResult.updated ? 'Updated' : 'Cloned'} ${folderName}`];
      if (scaffold.created) {
        bits.push(scaffold.kind === 'placeholder'
          ? 'no launch command detected — edit the generated Start.sh before starting'
          : `generated a ${scaffold.kind} Start.sh — review it before starting`);
      }
      if (restarted) {
        bits.push('restarted it with the updated version');
      } else if (runningId) {
        bits.push('stopped the running program — start it again when ready');
      }
      if (!imported) {
        bits.push('not yet runnable (no Start.sh detected)');
      }

      res.json({
        success: true,
        action: cloneResult.updated ? 'updated' : 'cloned',
        folderName,
        path: resolvedDest,
        program: imported,
        scaffolded: scaffold.created ? scaffold.kind : null,
        restarted,
        message: bits.join(' — ')
      });

      setTimeout(() => broadcastStatus(), 500);
    } finally {
      importsInFlight.delete(resolvedDest);
    }
  } catch (err) {
    console.error('[manager] Import failed:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Restart manager endpoint
// ---------------------------------------------------------------------------
// Restarting the manager itself (Restart Manager, and after an update)
// ---------------------------------------------------------------------------
// Under systemd the manager exits with this code and systemd starts it again:
// any non-zero code restarts a unit with Restart=on-failure (the shipped
// template also lists it in RestartForceExitStatus/SuccessExitStatus so it
// restarts cleanly). Exiting 0 here, as before, left an on-failure unit stopped.
const RESTART_EXIT_CODE = 75;
const DEFAULT_BRANCH = 'main';

// The systemd unit we run in, from our own cgroup (null when not a service).
function systemdUnitName() {
  if (!process.env.INVOCATION_ID) return null;
  try {
    const m = fs.readFileSync('/proc/self/cgroup', 'utf8').match(/([^/\n]+\.service)\s*$/m);
    return m ? m[1] : null;
  } catch (_) { return null; }
}

// Will the manager come back after it exits? Under systemd that depends on the
// unit's Restart= setting; outside systemd it starts its own replacement.
// Something else restarts the manager when it exits (pm2, Docker, or
// MANAGER_SUPERVISED=1 for anything we can't detect).
function externallySupervised() {
  return process.env.pm_id !== undefined ||           // pm2
    process.env.SUPERVISOR_ENABLED === '1' ||          // supervisord
    process.env.MANAGER_SUPERVISED === '1' ||          // anything else (see README)
    containerMainProcess();                            // its exit ends the container: the restart policy decides
}

// In a container, our exit brings us back only if it ends the container:
// we're PID 1, or every process from us up to PID 1 is a thin wrapper (tini,
// `sh -c`, npm...) waiting on us. In a dev container whose PID 1 is
// `sleep infinity`, or an interactive shell we were started from in the
// background, nothing would restart us: then we restart ourselves.
const CONTAINER_WRAPPERS = new Set(['tini', 'docker-init', 'dumb-init', 'catatonit', 'sh', 'dash', 'ash', 'bash', 'npm', 'npm start', 'node', 'yarn', 'pnpm']);
const SHELLS = new Set(['sh', 'dash', 'ash', 'bash']);
function procStat(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // f[1] ppid, f[2] pgrp, f[4] tty_nr
  return { comm: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), ppid: Number(f[1]), pgrp: Number(f[2]), ttyNr: Number(f[4]) };
}
// Parameters for the tests (a fake process tree).
function containerMainProcess({
  pid: selfPid = process.pid, ppid: selfPpid = process.ppid, stat = procStat,
  inContainer = () => fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')
} = {}) {
  if (selfPid === 1) return true;
  if (!inContainer()) return false;
  const procStat = stat;
  try {
    let pid = selfPpid;
    for (let i = 0; i < 8 && pid > 1; i++) {
      const p = procStat(pid);
      if (!CONTAINER_WRAPPERS.has(p.comm)) return false;
      pid = p.ppid;
    }
    if (pid !== 1) return false;
    const init = procStat(1);
    if (!CONTAINER_WRAPPERS.has(init.comm)) return false;
    // An interactive shell as PID 1 (`docker run -it image bash`) puts each
    // job in its own process group: a background job's exit doesn't end it.
    if (SHELLS.has(init.comm) && init.ttyNr !== 0 && procStat('self').pgrp !== init.pgrp) return false;
    return true;
  } catch (_) {
    return false;
  }
}

// Started by hand in a terminal (./start-manager.sh): a replacement process
// would detach from that terminal (Ctrl-C would no longer stop it).
// The foreground job of a terminal: the kernel's stat line says which process
// group owns the terminal (tpgid). A job started with `&`, or one whose
// terminal has gone, isn't, and can restart itself safely.
function startedFromTerminal() {
  try {
    const stat = fs.readFileSync('/proc/self/stat', 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const pgrp = Number(f[2]);
    const ttyNr = Number(f[4]);
    const tpgid = Number(f[5]);
    return ttyNr !== 0 && tpgid > 0 && tpgid === pgrp;
  } catch (_) {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY); // no /proc (macOS)
  }
}

async function managerRestartInfo() {
  if (!process.env.INVOCATION_ID) {
    // pm2 / supervisord / MANAGER_SUPERVISED are explicit; a container is only
    // a guess, and someone running the manager by hand in a dev container's
    // terminal needs the terminal answer instead.
    // A container's main process (PID 1) counts too, even with a TTY
    // (`docker run -it`, compose `tty: true`): its restart policy decides.
    const explicit = process.env.pm_id !== undefined || process.env.SUPERVISOR_ENABLED === '1' ||
      process.env.MANAGER_SUPERVISED === '1' || process.pid === 1;
    if (explicit) return { managedBy: 'supervisor', canRestart: true };
    if (startedFromTerminal()) {
      return {
        managedBy: 'terminal', canRestart: false, manualRestart: true,
        warning: "The manager was started from a terminal, so it can't restart itself without leaving that terminal. " +
          'Restart it there (Ctrl+C, then ./start-manager.sh), or install it as a service with ./install-service.sh.'
      };
    }
    if (externallySupervised()) return { managedBy: 'supervisor', canRestart: true };
    return { managedBy: 'self', canRestart: true };
  }
  const unit = systemdUnitName();
  if (!unit) return { managedBy: 'systemd', canRestart: true, warning: "Couldn't tell which systemd unit runs the manager." };
  try {
    const out = await runCommand('systemctl', ['show', unit, '-p', 'Restart', '-p', 'RestartForceExitStatus'], { timeout: 5000 });
    const props = Object.fromEntries(out.split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    const forced = String(props.RestartForceExitStatus || '').split(/\s+/).includes(String(RESTART_EXIT_CODE));
    const policy = props.Restart || 'unknown';
    const canRestart = forced || policy === 'always' || policy === 'on-failure';
    return {
      managedBy: 'systemd', unit, restartPolicy: policy, canRestart,
      warning: canRestart ? null
        : `systemd won't start the manager again after it exits (${unit} has Restart=${policy}). ` +
          `Add "Restart=on-failure" under [Service] (sudo systemctl edit ${unit.replace(/\.service$/, '')}), then try again.`
    };
  } catch (_) {
    return { managedBy: 'systemd', unit, canRestart: true, warning: "Couldn't read the unit's Restart= setting." };
  }
}

// Stop every program and wait (up to timeoutMs) for them to really exit,
// then SIGKILL what's left. Exiting sooner would leave a slow-to-stop program
// holding its port, and the next manager would refuse to autostart it.
function stopAllProgramsAndWait(timeoutMs = 10000) {
  // Track process groups, not just the bash leaders: Start.sh may have started
  // its app without `exec`, and that app is what holds the port.
  const groups = [...processes.entries()]
    .filter(([, proc]) => proc.isRunning || processGroupAlive(proc.pid))
    .map(([id, proc]) => ({ id, proc }));
  for (const { id, proc } of groups) {
    console.log(`[manager] Stopping ${id} before restart...`);
    proc.stoppedByUser = true;
    signalProcessTree(proc, 'SIGTERM');
  }
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      const alive = groups.filter(({ proc }) => processGroupAlive(proc.pid));
      if (!alive.length) return resolve();
      if (Date.now() >= deadline) {
        for (const { id, proc } of alive) {
          console.log(`[manager] ${id} didn't stop in time; killing it`);
          signalProcessTree(proc, 'SIGKILL');
        }
        return setTimeout(resolve, 300);
      }
      setTimeout(check, 200);
    };
    check();
  });
}

function restartManagerProcess(reason) {
  console.log(`[manager] Restarting (${reason})`);
  // Programs marked autostart come back on relaunch.
  managerShuttingDown = true;
  cancelAllPendingRestarts();

  // Let the HTTP response go out, and the programs exit, then go.
  const flushed = new Promise(r => setTimeout(r, 1200));
  Promise.all([flushed, stopAllProgramsAndWait()]).then(() => {
    if (process.env.INVOCATION_ID || externallySupervised()) {
      console.log('[manager] Exiting to be restarted by the supervisor');
      process.exit(RESTART_EXIT_CODE);
    }
    // Not a service (e.g. ./start-manager.sh): start a replacement that waits
    // for this process to let go of the port, then exit.
    console.log('[manager] Starting a replacement process');
    const replacement = spawn('/bin/sh', ['-c', 'sleep 2; exec "$0" "$@"', process.execPath, ...process.argv.slice(1)], {
      cwd: process.cwd(), env: process.env, detached: true, stdio: 'inherit'
    });
    replacement.unref();
    process.exit(0);
  });
}

app.post('/api/restart-manager', requireApiToken, async (req, res) => {
  if (!claimMaintenance('restart')) return res.status(409).json({ success: false, error: busyReason() });
  let restart;
  try {
    restart = await managerRestartInfo();
  } catch (err) {
    releaseMaintenance('restart');
    return res.status(500).json({ success: false, error: err.message });
  }
  if (!restart.canRestart) {
    releaseMaintenance('restart');
    return res.status(409).json({ success: false, error: restart.warning });
  }
  res.json({ success: true, message: 'HTTP Server Manager restarting…' });
  restartManagerProcess('requested via /api/restart-manager'); // keeps the lock: we're going down
});

// ---------------------------------------------------------------------------
// Updating the manager (see self-update.js)
// ---------------------------------------------------------------------------
const updater = createUpdater({ cwd: __dirname, log: (m) => console.log(m) });
let lastNotifiedRemote = null;
let lastVersionInfo = null;   // the latest answer, for while an update holds the git lock
let runningCommit = null;     // the commit this process started from (set at startup)

async function managerVersion({ fetch = false, branch = null } = {}) {
  // During an update the updater's git lock is held for minutes (npm ci):
  // answer from the last known state instead of making the page wait.
  if (maintenance === 'update') {
    return { ...(lastVersionInfo || {}), updateInProgress: true, canUpdate: false, reason: MAINTENANCE_BUSY.update };
  }
  const [st, restart] = await Promise.all([updater.status({ fetch, branch }), managerRestartInfo()]);
  const out = { ...st, restart, defaultBranch: DEFAULT_BRANCH, updateInProgress: false };
  // Updated on disk but this process still runs the old code (a manager
  // started from a terminal is restarted by hand).
  if (runningCommit && st.current && st.current.commit !== runningCommit) {
    out.restartNeeded = true;
    out.runningCommit = runningCommit.slice(0, 7);
  }
  const result = st.canUpdate && !restart.canRestart && !restart.manualRestart
    ? { ...out, canUpdate: false, reason: restart.warning }
    : out;
  if (!branch) lastVersionInfo = result;
  return result;
}

// `?check=1` asks the git remote first; otherwise answers from the last check.
// `?branch=main` describes switching to that branch instead.
app.get('/api/manager/version', async (req, res) => {
  const branch = req.query.branch === DEFAULT_BRANCH ? DEFAULT_BRANCH : null;
  try {
    res.json(await managerVersion({ fetch: req.query.check === '1', branch }));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Body: { branch?: "main" } to switch to main instead of updating this branch.
app.post('/api/manager/update', requireApiToken, async (req, res) => {
  const branch = req.body && req.body.branch;
  if (branch && branch !== DEFAULT_BRANCH) {
    return res.status(400).json({ success: false, error: `Only switching to ${DEFAULT_BRANCH} is supported.` });
  }
  // Claimed before anything is awaited, so no second update, restart or
  // restore can slip in while this one is still checking.
  if (!claimMaintenance('update')) return res.status(409).json({ success: false, error: busyReason() });
  try {
    const restart = await managerRestartInfo();
    if (!restart.canRestart && !restart.manualRestart) {
      releaseMaintenance('update');
      return res.status(409).json({ success: false, error: restart.warning });
    }
    const result = await updater.apply({ branch: branch || null });
    if (restart.manualRestart) {
      // Started from a terminal: the new code is in place; it runs after a manual restart.
      releaseMaintenance('update');
      return res.json({ success: true, ...result, manualRestart: true, message: restart.warning });
    }
    res.json({ success: true, ...result });
    maintenance = 'restart';
    restartManagerProcess(`updated to ${result.to.slice(0, 7)}`);
  } catch (err) {
    releaseMaintenance('update');
    res.status(400).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Background device monitoring: disk filling up, reboot needed
// ---------------------------------------------------------------------------
// Every 15 minutes, check this machine (locally, always) and any device with a
// saved login name (over ssh, when the terminal is enabled), and notify when a
// writable filesystem passes DISK_ALERT_PCT or a reboot becomes needed. Each
// alert fires once until the condition clears (disk back under DISK_CLEAR_PCT).
const monitorState = new Map(); // which alerts are currently raised (see health.healthAlerts)

let monitorRunning = false;

async function monitorDevices() {
  // A pass can outlast the interval (slow ssh, a hung mount): never stack them.
  if (monitorRunning || managerShuttingDown) return;
  monitorRunning = true;
  try {
    await monitorDevicesOnce();
  } finally {
    monitorRunning = false;
  }
}

async function monitorDevicesOnce() {
  let devices = [];
  try { devices = await remoteHosts.listTailscaleDevices(); } catch (_) { /* no Tailscale: this machine only */ }
  const self = devices.find(d => d.self) || { id: 'local', name: require('os').hostname(), self: true, online: true };
  const settings = deviceSettings.loadDeviceSettings(DEVICE_SETTINGS_FILE);
  const targets = [self];
  if (TERMINAL_POLICY.enabled) {
    for (const d of devices) {
      if (!d.self && d.online && settings[d.id] && settings[d.id].user && !NO_SSH_OS.has(String(d.os).toLowerCase())) targets.push(d);
    }
  }
  for (const device of targets) {
    const user = (settings[device.id] || {}).user || '';
    const result = await deviceHealth.checkDeviceHealth(device, { user, fresh: true }).catch(() => null);
    if (result && result.ok) {
      // This machine is always 'local' for alert state: its Tailscale id isn't
      // known until tailscaled is up, and a changing id would re-send alerts.
      const alertDevice = device.self ? { ...device, id: 'local' } : device;
      for (const alert of deviceHealth.healthAlerts(monitorState, alertDevice, result.health)) notifier.notify(alert);
    }
  }
}

// Look for updates every 6 hours (and once shortly after starting), and send
// one low-priority notification per new version found.
async function backgroundUpdateCheck() {
  if (maintenance || managerShuttingDown) return;
  try {
    // managerVersion, not updater.status: it also knows when the manager
    // couldn't restart into the update (e.g. systemd Restart=no).
    const st = await managerVersion({ fetch: true });
    // Only when it can actually be applied (not blocked by local edits etc.).
    if (st.canUpdate && st.behind > 0 && st.remote && st.remote.commit !== lastNotifiedRemote) {
      lastNotifiedRemote = st.remote.commit;
      notifier.notify({
        title: 'Server Manager update available',
        message: `${st.behind} new change(s) on ${st.target}: ${st.remote.subject}. Open the manager and tap Update.`,
        priority: 'low',
        tags: ['arrow_up']
      });
    }
  } catch (_) { /* offline etc.: try again next time */ }
}

// Config editing endpoints
app.put('/api/programs/:id', requireApiToken, (req, res) => {
  try {
    const programId = req.params.id;
    const updates = req.body;

    console.log(`[manager] Updating program: ${programId}`);

    // Edit a copy: a request rejected half-way must not leave the cached
    // config changed (the next unrelated save would write it to disk).
    const config = structuredClone(loadConfig());
    const programIndex = config.programs.findIndex(p => p.id === programId);

    if (programIndex === -1) {
      return res.status(404).json({
        success: false,
        error: `Program not found: ${programId}`
      });
    }

    // Update program with new values
    const program = config.programs[programIndex];
    if (updates.name !== undefined) program.name = updates.name;
    if (updates.path !== undefined) {
      if (!ALLOW_EXTERNAL_PATHS && !isInsideProjectsDir(updates.path)) {
        return res.status(400).json({
          success: false,
          error: 'Program path must be inside the projects folder (set MANAGER_ALLOW_EXTERNAL_PATHS=1 to override)'
        });
      }
      program.path = updates.path;
    }
    if (updates.url !== undefined) program.url = updates.url;
    if (updates.env !== undefined) program.env = updates.env;
    // Allow toggling autostart from the UI.
    if (updates.autostart !== undefined) program.autostart = Boolean(updates.autostart);
    if (updates.pinned !== undefined) {
      if (updates.pinned) program.pinned = true;
      else delete program.pinned;
    }
    if (updates.note !== undefined) {
      const note = String(updates.note || '').trim();
      if (note.length > MAX_NOTE_LENGTH) {
        return res.status(400).json({ success: false, error: `Keep the note under ${MAX_NOTE_LENGTH} characters.` });
      }
      if (note) program.note = note;
      else delete program.note;
    }
    if (updates.healthPath !== undefined) {
      const hp = String(updates.healthPath || '').trim();
      if (hp && !isValidHealthPath(hp)) {
        return res.status(400).json({ success: false, error: 'Health check path must start with "/", e.g. /health.' });
      }
      if (hp) program.healthPath = hp;
      else delete program.healthPath;
    }
    if (updates.restartOnCrash !== undefined) program.restartOnCrash = Boolean(updates.restartOnCrash);

    // Validate the updated config
    validateConfig(config);

    // Backup existing config
    backupConfigFile();

    // Save updated config
    writeConfigFile(config);
    console.log(`[manager] Updated program: ${programId}`);

    // Effects on the running program, now that the change is saved.
    if (updates.healthPath !== undefined) {
      const running = processes.get(programId);
      if (running) { running.httpHealth = null; running.lastHttpCheckAt = 0; }
    }
    // Turning restart-on-crash off also drops a restart that was about to fire.
    if (updates.restartOnCrash !== undefined && !program.restartOnCrash) resetCrashTracking(programId);

    // Clear cache
    cachedConfig = null;
    cachedConfigMtimeMs = null;

    res.json({
      success: true,
      message: `Program ${programId} updated successfully`
    });

    // Broadcast updated status
    setTimeout(() => broadcastStatus(), 500);
  } catch (err) {
    console.error('[manager] Failed to update program:', err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

app.post('/api/programs', requireApiToken, (req, res) => {
  try {
    const newProgram = req.body;

    console.log(`[manager] Adding new program: ${newProgram.id}`);

    // Validate required fields
    if (!newProgram.id || !newProgram.name || !newProgram.path) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: id, name, path'
      });
    }

    if (!ALLOW_EXTERNAL_PATHS && !isInsideProjectsDir(newProgram.path)) {
      return res.status(400).json({
        success: false,
        error: 'Program path must be inside the projects folder (set MANAGER_ALLOW_EXTERNAL_PATHS=1 to override)'
      });
    }

    const config = structuredClone(loadConfig()); // see PUT: a rejected add must not touch the cache

    // Check for duplicate ID
    if (config.programs.find(p => p.id === newProgram.id)) {
      return res.status(400).json({
        success: false,
        error: `Program with ID "${newProgram.id}" already exists`
      });
    }

    // Ensure env object exists
    if (!newProgram.env) {
      newProgram.env = {};
    }
    if (newProgram.note !== undefined) {
      const note = String(newProgram.note || '').trim();
      if (note.length > MAX_NOTE_LENGTH) {
        return res.status(400).json({ success: false, error: `Keep the note under ${MAX_NOTE_LENGTH} characters.` });
      }
      if (note) newProgram.note = note;
      else delete newProgram.note;
    }
    if (newProgram.healthPath !== undefined) {
      const hp = String(newProgram.healthPath || '').trim();
      if (hp && !isValidHealthPath(hp)) {
        return res.status(400).json({ success: false, error: 'Health check path must start with "/", e.g. /health.' });
      }
      if (hp) newProgram.healthPath = hp;
      else delete newProgram.healthPath;
    }

    // Add new program
    config.programs.push(newProgram);

    // Validate the updated config
    validateConfig(config);

    // Backup existing config
    backupConfigFile();

    // Save updated config
    writeConfigFile(config);
    console.log(`[manager] Added new program: ${newProgram.id}`);

    // Clear cache
    cachedConfig = null;
    cachedConfigMtimeMs = null;

    res.json({
      success: true,
      message: `Program ${newProgram.id} added successfully`,
      program: newProgram
    });

    // Broadcast updated status
    setTimeout(() => broadcastStatus(), 500);
  } catch (err) {
    console.error('[manager] Failed to add program:', err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

app.delete('/api/programs/:id', requireApiToken, async (req, res) => {
  try {
    const programId = req.params.id;

    // Opt-in: also delete the program's folder from disk. Default OFF, so a plain
    // delete still only removes the config entry (unchanged behavior). Without
    // this, a deleted program's folder lingers and the next Import/Rediscover
    // resurrects it — and a different repo can't be imported under the same name.
    const removeFilesRaw = (req.body && req.body.removeFiles) != null
      ? req.body.removeFiles : (req.query.removeFiles || '');
    const removeFiles = /^(1|true|yes)$/i.test(String(removeFilesRaw));

    console.log(`[manager] Removing program: ${programId}${removeFiles ? ' (with files)' : ''}`);

    const config = structuredClone(loadConfig()); // edited below: never the cached copy
    const programIndex = config.programs.findIndex(p => p.id === programId);

    if (programIndex === -1) {
      return res.status(404).json({
        success: false,
        error: `Program not found: ${programId}`
      });
    }

    const programPath = config.programs[programIndex].path;

    // Decide up front whether files may be removed, so we can refuse clearly.
    // Confine deletion to a *subfolder* of PROJECTS_DIR — never an external path
    // (even with MANAGER_ALLOW_EXTERNAL_PATHS) and never the projects root itself,
    // so a leaked token or bad id can't rm arbitrary directories.
    let willRemoveFiles = false;
    if (removeFiles) {
      const resolved = programPath ? path.resolve(programPath) : '';
      const isSubfolder = programPath && isInsideProjectsDir(programPath) &&
        resolved !== path.resolve(PROJECTS_DIR);
      if (!isSubfolder) {
        return res.status(400).json({
          success: false,
          error: 'Refusing to delete files outside the projects folder. Remove the config entry only, or delete the folder manually.'
        });
      }
      willRemoveFiles = fs.existsSync(programPath);
    }

    // Stop the program if it's running. Use stopProgram() so we get the SIGTERM +
    // 10s SIGKILL escalation, and DON'T drop the registry entry here while the
    // child may still be alive: doing so would orphan the process (no handle left
    // to force-kill it) and let a re-add of the same id race its exit handler. The
    // identity-guarded exit handler removes the entry once the group truly exits.
    // When we're about to delete files, wait for the group to actually exit first —
    // removing files from under a live process leaves a corrupt half-deleted tree.
    const proc = processes.get(programId);
    const stoppingRunning = Boolean(proc && proc.isRunning);
    if (stoppingRunning) {
      console.log(`[manager] Stopping program before removal: ${programId}`);
      if (willRemoveFiles) {
        await stopProgramAndWait(programId);
      } else {
        try { stopProgram(programId); } catch (_) { /* already gone */ }
      }
    } else {
      processes.delete(programId);
    }

    // Remove from config. Read it again: the stop above may have waited, and
    // the list may have changed meanwhile (we write only what we were asked).
    const fresh = structuredClone(loadConfig());
    const freshIndex = fresh.programs.findIndex(p => p.id === programId);
    if (freshIndex !== -1) {
      fresh.programs.splice(freshIndex, 1);
      backupConfigFile();
      writeConfigFile(fresh);
    }
    console.log(`[manager] Removed program: ${programId}`);

    // Clear cache
    cachedConfig = null;
    cachedConfigMtimeMs = null;

    // Clean up process logs (keep the process entry if it's still shutting down;
    // its exit handler will clean it up).
    processLogs.delete(programId);
    // A program re-added under the same id starts with a clean slate.
    resetCrashTracking(programId);
    lastExit.delete(programId);

    // Remove the folder last — after the config is updated and the process exited.
    let filesRemoved = false;
    if (willRemoveFiles) {
      try {
        fs.rmSync(programPath, { recursive: true, force: true });
        filesRemoved = true;
        console.log(`[manager] Deleted program folder: ${programPath}`);
      } catch (err) {
        console.error(`[manager] Failed to delete folder ${programPath}: ${err.message}`);
      }
    }

    res.json({
      success: true,
      filesRemoved,
      message: `Program ${programId} removed${filesRemoved ? ' (files deleted)' : ''} successfully`
    });

    // Broadcast updated status
    setTimeout(() => broadcastStatus(), 500);
  } catch (err) {
    console.error('[manager] Failed to remove program:', err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Start server
async function startServer() {
  const config = loadConfig();

  // Seed in-memory log buffers from disk so recent history survives a manager
  // restart (the buffers are otherwise empty until a program prints again).
  preloadProgramLogs(config);

  // Backstops: a stray throw in a stream 'data' handler or timer callback (e.g.
  // loadConfig on a hand-broken config) must not take the whole manager — and
  // everything it manages — down. Log it and stay up.
  process.on('uncaughtException', (err) => {
    console.error('[manager] Uncaught exception (kept alive):', err && err.stack ? err.stack : err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[manager] Unhandled rejection (kept alive):', reason);
  });

  console.log('HTTP Server Manager');
  console.log('==================');

  const server = http.createServer(app);
  console.log('✓ Running in HTTP mode');

  // WebSocket server. handleProtocols echoes back a client-offered subprotocol
  // so browsers are satisfied while we smuggle the auth token in via another one.
  const wss = new WebSocket.Server({
    server,
    handleProtocols: (protocols) => {
      for (const p of protocols) {
        if (!String(p).startsWith('bearer.')) return p; // prefer the plain 'manager' marker
      }
      const first = protocols.values().next().value;
      return first || false;
    }
  });

  // Phones drop connections without a goodbye (screen off, Wi-Fi <-> mobile
  // data): ping every 30 s and drop sockets that didn't answer the last one,
  // so dead ones don't pile up (and dead terminals end their ssh session).
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) { client.terminate(); continue; }
      client.isAlive = false;
      try { client.ping(); } catch (_) { /* closing */ }
      // Pages can't see pings, so status pages also get a message they can:
      // a page that hears nothing for a while knows its connection is dead.
      if (wsClients.has(client)) {
        try { client.send('{"type":"ping"}'); } catch (_) { /* closing */ }
      }
    }
  }, Number(process.env.MANAGER_WS_PING_MS) || 30 * 1000); // shorter only in tests
  if (heartbeat.unref) heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // The WS upgrade bypasses the Express middleware stack, so apply the same
    // Host-header allowlist here (DNS-rebinding defense) — otherwise a rebound
    // page could open a socket and read status even in no-auth mode.
    if (!hostIsAllowed(req)) {
      ws.close(1008, 'Forbidden host');
      return;
    }

    // Require the token for WebSocket clients when auth is enabled. The token is
    // read ONLY from the `bearer.<base64url(token)>` subprotocol — never the query
    // string, which would leak the secret into reverse-proxy/access logs (the HTTP
    // path refuses ?token= for the same reason). Same constant-time compare and
    // brute-force throttle as the HTTP path.
    if (API_TOKEN) {
      const ip = clientIp(req);
      const token = decodeBearerSubprotocol(req.headers['sec-websocket-protocol']);
      if (authIsBlocked(ip) || !tokenMatches(token)) {
        if (!authIsBlocked(ip)) recordAuthFailure(ip);
        ws.close(1008, 'Unauthorized');
        return;
      }
      authFailures.delete(ip);
    }

    let pathname = '/';
    let query = new URLSearchParams();
    try {
      const u = new URL(req.url || '/', 'http://localhost');
      pathname = u.pathname;
      query = u.searchParams;
    } catch (_) { /* malformed URL: treat as the status socket */ }
    if (pathname === '/ws/terminal') {
      handleTerminalSocket(ws, req, query);
      return;
    }

    ws.urlContext = getRequestUrlContext(req);
    wsClients.add(ws);
    console.log('WebSocket client connected');

    // Send initial status with the latest config using this client's public host.
    const status = getAllProgramsStatus(loadConfig(), ws.urlContext);
    ws.send(JSON.stringify({ type: 'status', data: status }));

    ws.on('close', () => {
      wsClients.delete(ws);
      console.log('WebSocket client disconnected');
    });
  });

  // A socket at /ws/terminal is an SSH session to one tailnet device. It is a
  // shell, so on top of the Host and token checks above it requires the policy
  // (token set) and a same-origin Origin header: browsers do not apply CORS to
  // WebSockets, so without this any page you visit could open one.
  async function handleTerminalSocket(ws, req, query) {
    const fail = (message) => {
      try { ws.send(JSON.stringify({ type: 'error', message })); } catch (_) { /* closed */ }
      ws.close(1008, 'Terminal refused');
    };
    if (!TERMINAL_POLICY.enabled) return fail(TERMINAL_POLICY.reason);

    // Keystrokes can arrive while the device lookup below is still running
    // (tap Connect, start typing). Hold them and hand them to the session once
    // it exists, instead of dropping them. Capped, since nothing reads them yet.
    const early = [];
    let earlyBytes = 0;
    const holdEarly = (raw, isBinary) => {
      earlyBytes += raw.length;
      if (earlyBytes <= 64 * 1024) early.push([raw, isBinary]);
    };
    ws.on('message', holdEarly);

    let originHost = null;
    try { originHost = new URL(req.headers.origin).host.toLowerCase(); } catch (_) { /* missing */ }
    if (!originHost || originHost !== String(req.headers.host || '').toLowerCase()) {
      return fail('Cross-origin terminal request rejected.');
    }

    const user = (query.get('user') || '').trim();
    if (user && !remoteHosts.isValidSshUser(user)) return fail('Invalid SSH user name.');

    // A quick command is named by ID; its text only ever comes from the file.
    let quickCommand = null;
    if (query.get('command')) {
      quickCommand = quickCommands.findQuickCommand(
        QUICK_COMMANDS_FILE, query.get('device') || '', query.get('command'));
      if (!quickCommand) return fail('That quick command no longer exists.');
    }

    let device;
    try {
      const devices = await remoteHosts.listTailscaleDevices();
      device = devices.find(d => d.id === query.get('device'));
    } catch (err) {
      return fail(err.message);
    }
    if (!device) return fail('That device is not on this tailnet (try refreshing the list).');
    if (ws.readyState !== WebSocket.OPEN) return;

    const ip = clientIp(req);
    const session = remoteHosts.startTerminalSession(ws, {
      device,
      user,
      persist: query.get('persist') === '1',
      quickCommand,
      rows: query.get('rows'),
      cols: query.get('cols'),
      log: (msg) => console.log(`[terminal] ${ip}: ${msg}`)
    });
    ws.off('message', holdEarly);
    if (session) early.forEach(([raw, isBinary]) => ws.emit('message', raw, isBinary));
  }

  server.listen(PORT, BIND_HOST, () => {
    const activeConfig = loadConfig();

    console.log(`✓ Server listening on ${BIND_HOST}:${PORT}`);
    console.log(`✓ Loaded ${activeConfig.programs.length} program(s)`);

    // Auth / exposure status. This is a remote-capable control plane, so make the
    // security posture obvious at startup.
    if (API_TOKEN) {
      console.log('🔒 API token set — auth is ENABLED for the API and WebSocket.');
    } else if (BIND_HOST === '127.0.0.1') {
      console.log('🔒 No API token set — bound to loopback only (local access).');
      console.log('   To reach this from another device, set MANAGER_API_TOKEN and put it on a');
      console.log('   private network (Tailscale recommended). See the README "Remote access".');
    } else {
      const cause = process.env.MANAGER_HOST
        ? `MANAGER_HOST=${process.env.MANAGER_HOST}`
        : 'MANAGER_ALLOW_NO_AUTH';
      console.log(`⚠️  No API token set but bound to ${BIND_HOST} (${cause}).`);
      console.log('   Anyone who can reach this address can run programs on this machine.');
      if (BIND_HOST === '0.0.0.0') {
        console.log('   0.0.0.0 is ALL interfaces — this includes your LAN, not just Tailscale.');
        console.log('   To restrict to Tailscale only, set MANAGER_HOST to your 100.x.y.z address.');
      }
    }

    console.log(notifier.channels.length
      ? `🔔 Notifications: ${notifier.channels.join(' + ')}`
      : '🔕 Notifications off (set MANAGER_NTFY_URL or MANAGER_DISCORD_WEBHOOK to get crash alerts).');
    console.log(TERMINAL_POLICY.enabled
      ? '🖥  SSH terminal ENABLED for tailnet devices (MANAGER_SSH_TERMINAL=0 to disable).'
      : `🖥  SSH terminal off: ${TERMINAL_POLICY.reason}`);

    console.log('\nAccess the web interface at:');
    console.log(`  http://localhost:${PORT}`);

    if (BIND_HOST !== '127.0.0.1') {
      const { networkInterfaces } = require('os');
      const nets = networkInterfaces();
      Object.keys(nets).forEach((name) => {
        nets[name].forEach((net) => {
          // Skip internal and non-IPv4
          if (net.internal || net.family !== 'IPv4') return;
          console.log(`  http://${net.address}:${PORT}`);
        });
      });
    }

    // Begin probing running programs' ports so cards can show listening vs
    // running-but-not-serving.
    startHealthProbes();
    // Ask tailscale up front, so the first page load already has the answers.
    tsDnsName.refresh();
    tsServe.refresh();

    // Launch any programs marked with autostart: true
    launchAutostart(activeConfig);

    // Also confirms notifications work: restart the service and your phone pings.
    const autostarted = activeConfig.programs.filter(p => p.autostart === true).length;
    updater.status().then((st) => {
      if (st.current) runningCommit = st.current.commit;
      const version = st.current ? ` Version ${st.current.shortCommit}${st.branch ? ` (${st.branch})` : ''}.` : '';
      if (st.current) console.log(`✓ Version ${st.current.shortCommit}${st.branch ? ` on ${st.branch}` : ''}: ${st.current.subject}`);
      notifier.notify({
        title: `Server Manager started on ${require('os').hostname()}`,
        message: `${activeConfig.programs.length} program(s), ${autostarted} set to autostart.${version}`,
        priority: 'low',
        tags: ['white_check_mark']
      });
    }).catch(() => {});

    const firstMonitor = setTimeout(() => monitorDevices().catch(() => {}), 2 * 60 * 1000);
    const monitorTimer = setInterval(() => monitorDevices().catch(() => {}), 15 * 60 * 1000);
    if (firstMonitor.unref) firstMonitor.unref();
    if (monitorTimer.unref) monitorTimer.unref();

    const firstCheck = setTimeout(backgroundUpdateCheck, 60 * 1000);
    const updateTimer = setInterval(backgroundUpdateCheck, 6 * 60 * 60 * 1000);
    if (firstCheck.unref) firstCheck.unref();
    if (updateTimer.unref) updateTimer.unref();
  });

  // Graceful shutdown: Ctrl+C (SIGINT), and SIGTERM from `systemctl stop` /
  // `systemctl restart`, `kill`, Docker... Stop every program and wait until
  // it has really exited (force-killing what's left) before exiting: exiting
  // first would leave programs running with no manager, still holding their
  // ports, and the next manager's autostart would find those ports taken.
  let shuttingDownBySignal = false;
  const shutdown = (signal) => {
    if (shuttingDownBySignal) return; // a second Ctrl+C while stopping: keep waiting
    shuttingDownBySignal = true;
    console.log(`\n[manager] ${signal}: stopping programs and shutting down...`);
    managerShuttingDown = true;
    cancelAllPendingRestarts();
    try { remoteHosts.closeAllTerminalSessions(); } catch (_) { /* best effort */ }
    server.close();
    for (const client of wss.clients) { try { client.terminate(); } catch (_) { /* gone */ } }
    stopAllProgramsAndWait(8000).then(() => {
      console.log('[manager] Stopped');
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Start the server only when run directly, so the module can be required for
// testing without opening a listening socket.
if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

// Exported for tests / external callers.
// Tests swap in a recording notifier for logic that needs minutes of real time.
function __setNotifierForTests(n) { notifier = n; }

module.exports = {
  containerMainProcess,
  trackNotAnswering,
  isValidHealthPath,
  nextHttpHealth,
  checkHealthPath,
  __setNotifierForTests,
  runRediscovery,
  deriveRepoFolderName,
  validateGitUrl,
  isValidGitBranch,
  sanitizeGitOutput,
  normalizeRepoUrlForCompare,
  mergeExistingProgramOverrides,
  detectImportRuntime,
  cloneOrUpdateRepo,
  scaffoldStartScript,
  getLanIpAddress,
  getPrimaryIpAddress,
  generateProgramUrls,
  getTailscaleServeMap,
  tailscaleServeUrl,
  __setTailscaleServeCacheForTests,
  rankLanInterface,
  parseListeningPortFromLog,
  isInsideProjectsDir,
  decodeBearerSubprotocol,
  hostIsAllowed,
  sanitizeLogName
};
