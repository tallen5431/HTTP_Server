'use strict';

// Settings changed from the web UI (the Settings page), kept in settings.json
// next to the manager: owner-only, since webhook URLs and tokens work like
// passwords. A value set here overrides the matching environment variable;
// clearing it falls back to the environment again.
//
// Today: notification channels (ntfy topic URL + optional token, Discord
// webhook), which used to need an edit of /etc/http-server-manager.env.

const { readJsonFile, writeJsonFile } = require('./remote-hosts/json-file');
const { parseNtfyUrl } = require('./notify');

const NOTIFICATION_ENV = {
  ntfyUrl: 'MANAGER_NTFY_URL',
  ntfyToken: 'MANAGER_NTFY_TOKEN',
  discordWebhook: 'MANAGER_DISCORD_WEBHOOK'
};

function isHttpUrl(v) {
  try { return /^https?:$/.test(new URL(v).protocol); } catch (_) { return false; }
}

function loadSettings(file) {
  const raw = readJsonFile(file, {});
  const n = raw.notifications && typeof raw.notifications === 'object' ? raw.notifications : {};
  const notifications = {};
  for (const key of Object.keys(NOTIFICATION_ENV)) {
    if (typeof n[key] === 'string' && n[key].trim()) notifications[key] = n[key].trim();
  }
  return { notifications };
}

// Throws with a message for the UI when a non-empty value is invalid.
function checkNotificationValue(key, value) {
  if (!value) return;
  if (value.length > 2000) throw new Error('That value is too long.');
  if (key === 'ntfyUrl' && !parseNtfyUrl(value)) {
    throw new Error('The ntfy URL needs a topic, like https://ntfy.sh/your-topic.');
  }
  if (key === 'discordWebhook' && !isHttpUrl(value)) throw new Error('The Discord webhook must be an https:// URL.');
  if (key === 'ntfyToken' && /\s/.test(value)) throw new Error("The ntfy token can't contain spaces.");
}

// `input` fields: undefined = leave as is, '' = clear (back to the env value).
// Everything is checked before anything is written.
function updateNotificationSettings(file, input) {
  const settings = loadSettings(file);
  const n = { ...settings.notifications };
  const changes = [];
  for (const key of Object.keys(NOTIFICATION_ENV)) {
    if (input[key] === undefined) continue;
    const value = String(input[key] == null ? '' : input[key]).trim();
    checkNotificationValue(key, value);
    changes.push([key, value]);
  }
  for (const [key, value] of changes) {
    if (value) n[key] = value;
    else delete n[key];
  }
  const next = { ...settings, notifications: n };
  writeJsonFile(file, next);
  return next;
}

// What the notifier should use: the Settings value, else the environment.
// The ntfy URL and token are a pair: a topic URL set on the Settings page
// never borrows the env file's token, which belongs to the env file's server
// (it would fail there, or leak the token to another server).
function effectiveNotificationConfig(settings, env = process.env) {
  const config = {};
  const sources = {};
  for (const [key, envName] of Object.entries(NOTIFICATION_ENV)) {
    if (settings.notifications[key]) {
      config[key] = settings.notifications[key];
      sources[key] = 'settings';
    } else if (env[envName] && !(key === 'ntfyToken' && sources.ntfyUrl === 'settings')) {
      config[key] = env[envName];
      sources[key] = 'env';
    } else {
      config[key] = '';
      sources[key] = null;
    }
  }
  return { config, sources };
}

// For showing a secret without revealing it: "…" plus its last few characters.
function hint(value, keep = 4) {
  if (!value) return null;
  return value.length <= keep ? '…' : `…${value.slice(-keep)}`;
}

module.exports = {
  checkNotificationValue,
  loadSettings,
  updateNotificationSettings,
  effectiveNotificationConfig,
  hint,
  NOTIFICATION_ENV
};
