'use strict';

// Push notifications to your phone when something needs attention: a program
// crashed, the manager gave up restarting it, the manager itself (re)started.
//
// Two optional channels, set in the environment (e.g. /etc/http-server-manager.env):
//   MANAGER_NTFY_URL         https://ntfy.sh/<your-secret-topic> (or a self-hosted server)
//   MANAGER_NTFY_TOKEN       access token, only for a protected ntfy topic
//   MANAGER_DISCORD_WEBHOOK  a Discord channel webhook URL
//
// Both URLs work like passwords (anyone who has them can post to you, or read
// your topic on public ntfy.sh), so they are never logged. Sending never throws
// and never blocks the caller: a failure is one log line.

const PRIORITY = { low: 2, default: 3, high: 4, urgent: 5 };
const SEND_TIMEOUT_MS = 8000;

// ntfy accepts JSON at the server root with the topic in the body, which keeps
// non-ASCII titles (program names) out of HTTP headers.
function parseNtfyUrl(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  const topic = parts.pop();
  if (!topic) return null;
  return { endpoint: `${url.origin}/${parts.map(p => p + '/').join('')}`, topic };
}

function buildNtfyRequest(ntfy, token, event) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return {
    url: ntfy.endpoint,
    init: {
      method: 'POST',
      headers,
      body: JSON.stringify({
        topic: ntfy.topic,
        title: event.title,
        message: event.message || event.title,
        priority: PRIORITY[event.priority] || PRIORITY.default,
        tags: event.tags || []
      })
    }
  };
}

function buildDiscordRequest(webhook, event) {
  const text = event.message ? `**${event.title}**\n${event.message}` : `**${event.title}**`;
  return {
    url: webhook,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Discord rejects content over 2000 characters.
      body: JSON.stringify({ content: text.slice(0, 2000) })
    }
  };
}

function createNotifier({
  ntfyUrl = '',
  ntfyToken = '',
  discordWebhook = '',
  fetchImpl = globalThis.fetch,
  log = (msg) => console.warn(msg)
} = {}) {
  const ntfy = ntfyUrl ? parseNtfyUrl(ntfyUrl) : null;
  if (ntfyUrl && !ntfy) log('[notify] MANAGER_NTFY_URL is not a valid http(s) URL with a topic; ntfy is off.');
  let discord = null;
  if (discordWebhook) {
    try {
      if (/^https?:$/.test(new URL(discordWebhook).protocol)) discord = discordWebhook;
    } catch (_) { /* reported below */ }
    if (!discord) log('[notify] MANAGER_DISCORD_WEBHOOK is not a valid http(s) URL; Discord is off.');
  }

  const channels = [ntfy && 'ntfy', discord && 'discord'].filter(Boolean);

  // Resolves to { channel, ok, error? }; never rejects.
  async function send(name, { url, init }) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (res.ok) return { channel: name, ok: true };
      log(`[notify] ${name} answered HTTP ${res.status}; notification not delivered.`);
      return { channel: name, ok: false, error: `HTTP ${res.status}` };
    } catch (err) {
      const why = err.name === 'TimeoutError' ? 'timed out' : err.message;
      log(`[notify] ${name} unreachable (${why}).`);
      return { channel: name, ok: false, error: why };
    }
  }

  // event: { title, message?, priority?: 'low'|'default'|'high'|'urgent', tags?: string[] }
  // Resolves to one { channel, ok, error? } per configured channel (the
  // Settings page's "Send test" shows them); background callers ignore it.
  function notify(event) {
    const sends = [];
    if (ntfy) sends.push(send('ntfy', buildNtfyRequest(ntfy, ntfyToken, event)));
    if (discord) sends.push(send('Discord', buildDiscordRequest(discord, event)));
    return Promise.all(sends);
  }

  return { channels, notify };
}

module.exports = {
  createNotifier,
  parseNtfyUrl,
  buildNtfyRequest,
  buildDiscordRequest
};
