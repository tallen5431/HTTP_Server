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

function urlHost(v) {
  try { return new URL(v).host.toLowerCase(); } catch (_) { return null; }
}

function loadSettings(file) {
  const raw = readJsonFile(file, {});
  const n = raw.notifications && typeof raw.notifications === 'object' ? raw.notifications : {};
  const notifications = {};
  for (const key of Object.keys(NOTIFICATION_ENV)) {
    if (typeof n[key] === 'string' && n[key].trim()) notifications[key] = n[key].trim();
  }
  // The ntfy server the saved token was entered for (see effectiveNotificationConfig).
  if (notifications.ntfyToken && typeof n.ntfyTokenHost === 'string' && n.ntfyTokenHost) {
    notifications.ntfyTokenHost = n.ntfyTokenHost;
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
// `input.ntfyTokenHost` (restore only): the server a restored token belongs to.
function updateNotificationSettings(file, input, env = process.env) {
  const settings = loadSettings(file);
  const n = { ...settings.notifications };
  // A token saved before hosts were recorded was only ever used with the
  // Settings URL: it belongs to that server.
  if (n.ntfyToken && !n.ntfyTokenHost && n.ntfyUrl) n.ntfyTokenHost = urlHost(n.ntfyUrl) || undefined;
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
  // A token belongs to the server it was entered for: remember that server,
  // so it's never sent to a different one if the topic URL changes later.
  const tokenSet = changes.some(([key, value]) => key === 'ntfyToken' && value);
  if (Object.prototype.hasOwnProperty.call(input, 'ntfyTokenHost')) {
    n.ntfyTokenHost = String(input.ntfyTokenHost || '').trim().toLowerCase() || undefined;
  } else if (tokenSet) {
    n.ntfyTokenHost = urlHost(n.ntfyUrl || env[NOTIFICATION_ENV.ntfyUrl] || '') || undefined;
  } else if (changes.some(([key]) => key === 'ntfyUrl') && n.ntfyToken && n.ntfyTokenHost &&
      n.ntfyTokenHost !== urlHost(n.ntfyUrl || env[NOTIFICATION_ENV.ntfyUrl] || '')) {
    // Moved to another ntfy server without a new token: the old one can't be
    // used there, and kept out of sight it could quietly come back later.
    delete n.ntfyToken;
  }
  if (!n.ntfyToken) delete n.ntfyTokenHost;
  if (n.ntfyTokenHost === undefined) delete n.ntfyTokenHost;
  const next = { ...settings, notifications: n };
  writeJsonFile(file, next);
  return next;
}

// What the notifier should use: the Settings value, else the environment.
// An ntfy token only ever goes to the server it belongs to: a token from the
// env file to the env file's ntfy host, one saved on the Settings page to the
// host it was saved for. Otherwise it would fail there, or leak the token to
// another server.
function effectiveNotificationConfig(settings, env = process.env) {
  const config = {};
  const sources = {};
  const n = settings.notifications;
  for (const [key, envName] of Object.entries(NOTIFICATION_ENV)) {
    if (n[key]) {
      config[key] = n[key];
      sources[key] = 'settings';
    } else if (env[envName]) {
      config[key] = env[envName];
      sources[key] = 'env';
    } else {
      config[key] = '';
      sources[key] = null;
    }
  }
  const host = urlHost(config.ntfyUrl);
  const tokenFits = sources.ntfyToken === 'settings'
    // Saved before the host was recorded: only with a Settings-page URL, as before.
    ? (n.ntfyTokenHost ? n.ntfyTokenHost === host : sources.ntfyUrl === 'settings')
    : urlHost(env[NOTIFICATION_ENV.ntfyUrl] || '') === host;
  if (sources.ntfyToken && !tokenFits) {
    // A Settings token that doesn't fit doesn't hide a fitting env token.
    const envToken = env[NOTIFICATION_ENV.ntfyToken];
    if (sources.ntfyToken === 'settings' && envToken && urlHost(env[NOTIFICATION_ENV.ntfyUrl] || '') === host) {
      config.ntfyToken = envToken;
      sources.ntfyToken = 'env';
    } else {
      config.ntfyToken = '';
      sources.ntfyToken = null;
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
