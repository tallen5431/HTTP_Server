'use strict';

// Per-device settings kept on the manager: the SSH login name and whether to
// keep the session in tmux. They used to live only in each browser; on the
// manager, your phone and PC see the same ones, and background health checks
// (health.js) know which login to use.

const { readJsonFile, writeJsonFile } = require('./json-file');
const { isValidDeviceId } = require('./quick-commands');

function isValidSshUser(user) {
  return typeof user === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user);
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const out = {};
  if (typeof entry.user === 'string' && entry.user.trim()) {
    const user = entry.user.trim();
    if (!isValidSshUser(user)) throw new Error('Invalid SSH user name.');
    out.user = user;
  }
  if (entry.persist === true) out.persist = true;
  return Object.keys(out).length ? out : null;
}

// { deviceId: { user?, persist? } }; anything malformed is dropped.
function loadDeviceSettings(file) {
  const raw = readJsonFile(file, {});
  const store = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!isValidDeviceId(id)) continue;
    try {
      const clean = normalizeEntry(entry);
      if (clean) store[id] = clean;
    } catch (_) { /* skip a hand-broken entry */ }
  }
  return store;
}

function setDeviceSettings(file, deviceId, entry) {
  if (!isValidDeviceId(deviceId)) throw new Error('Invalid device.');
  const clean = normalizeEntry(entry); // throws on a bad user name
  const store = loadDeviceSettings(file);
  if (clean) store[deviceId] = clean;
  else delete store[deviceId];
  writeJsonFile(file, store);
  return clean || {};
}

module.exports = { loadDeviceSettings, setDeviceSettings };
