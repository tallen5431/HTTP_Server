'use strict';

// Small JSON files the manager keeps next to itself (quick commands, device
// settings, settings). They can hold secrets, so they're written owner-only,
// and atomically (temp file + rename) so a crash mid-write can't corrupt them.

const fs = require('fs');
const path = require('path');

function readJsonFile(file, fallback) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) { /* best effort */ }
}

module.exports = { readJsonFile, writeJsonFile };
