'use strict';

// Is something already listening on a program's port, and who?
//
// Starting a program whose port is taken just ends in a crash a moment later
// (EADDRINUSE), and with Restart on crash it would retry until it gave up. So
// the manager checks first and says what holds the port.
//
// On Linux the kernel's socket table (/proc/net/tcp, tcp6) lists listening
// sockets on every address, including ones bound only to a Tailscale or LAN
// IP; matching the socket's inode against /proc/<pid>/fd finds the owner.
// Processes of other users can't be inspected without root, so the owner may
// be unknown even when the port is clearly taken.

const fs = require('fs');
const path = require('path');

const TCP_LISTEN = '0A';

// Inodes of listening sockets on `port` in one /proc/net/tcp{,6} table.
function listeningInodes(table, port) {
  const inodes = [];
  for (const line of String(table).split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== TCP_LISTEN) continue;
    const localPort = parseInt(f[1].split(':').pop(), 16);
    if (localPort === port && f[9] !== '0') inodes.push(f[9]);
  }
  return inodes;
}

// The process group from /proc/<pid>/stat ("pid (comm) state ppid pgrp ...";
// comm may contain spaces or parentheses, so split after the last ')').
function processGroupFromStat(stat) {
  const rest = String(stat).slice(String(stat).lastIndexOf(')') + 2).split(' ');
  const pgrp = parseInt(rest[2], 10);
  return Number.isFinite(pgrp) ? pgrp : null;
}

function readOr(file, fallback = null) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return fallback; }
}

// null when nothing listens on `port`; otherwise { pid, command, pgrp }, where
// the owner fields are null when it couldn't be identified. Returns undefined
// when /proc isn't available (not Linux), so the caller can fall back.
function findPortListener(port, { procRoot = '/proc' } = {}) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const tables = ['net/tcp', 'net/tcp6'].map(t => readOr(path.join(procRoot, t)));
  if (tables.every(t => t === null)) return undefined;

  const inodes = new Set(tables.flatMap(t => (t ? listeningInodes(t, port) : [])));
  if (!inodes.size) return null;

  const targets = new Set([...inodes].map(i => `socket:[${i}]`));
  let pids = [];
  try { pids = fs.readdirSync(procRoot).filter(n => /^\d+$/.test(n)); } catch (_) { /* none */ }
  for (const pid of pids) {
    let fds;
    try { fds = fs.readdirSync(path.join(procRoot, pid, 'fd')); } catch (_) { continue; } // another user's
    for (const fd of fds) {
      let link;
      try { link = fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)); } catch (_) { continue; }
      if (targets.has(link)) {
        const command = (readOr(path.join(procRoot, pid, 'comm'), '') || '').trim() || null;
        return { pid: Number(pid), command, pgrp: processGroupFromStat(readOr(path.join(procRoot, pid, 'stat'), '')) };
      }
    }
  }
  return { pid: null, command: null, pgrp: null };
}

// Cheap "is anything listening on this port, on any address?" for the health
// probe that runs every few seconds: reads only the socket tables, no /proc
// scan for the owner. undefined when /proc isn't available.
function isPortListening(port, { procRoot = '/proc' } = {}) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const tables = ['net/tcp', 'net/tcp6'].map(t => readOr(path.join(procRoot, t)));
  if (tables.every(t => t === null)) return undefined;
  return tables.some(t => t && listeningInodes(t, port).length > 0);
}

module.exports = { findPortListener, isPortListening, listeningInodes, processGroupFromStat };
