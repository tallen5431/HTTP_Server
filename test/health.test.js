'use strict';

// Device health (remote-hosts/health.js) and per-device settings
// (remote-hosts/device-settings.js): parsing, ssh options and error messages,
// alert rules, caching, storage.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const health = require('../remote-hosts/health');
const deviceSettings = require('../remote-hosts/device-settings');

const SAMPLE = [
  'hostname=raspberrypi',
  'os=Debian GNU/Linux 12 (bookworm)',
  'uptime=273612.55',
  'load=0.42',
  'cpus=4',
  'memtotal=3884196',
  'memavail=1942098',
  'disk=/|30436208|2434896|92%',
  'disk=/boot/firmware|522230|451966|14%',
  'disk=/media/image|1000|0|100%',
  'ro=/media/image',
  'temp=51234',
  'reboot=1',
  'updates=12;3',
  'garbage line',
  '=no key'
].join('\n');

test('parseHealth: reads every field, fullest writable disk first, read-only last', () => {
  const h = health.parseHealth(SAMPLE);
  assert.strictEqual(h.hostname, 'raspberrypi');
  assert.strictEqual(h.os, 'Debian GNU/Linux 12 (bookworm)');
  assert.strictEqual(h.uptimeSec, 273613);
  assert.strictEqual(h.load1, 0.42);
  assert.strictEqual(h.cpus, 4);
  assert.strictEqual(h.memUsedPct, 50);
  assert.strictEqual(h.tempC, 51.2);
  assert.strictEqual(h.rebootRequired, true);
  assert.deepStrictEqual(h.updates, { total: 12, security: 3 });
  assert.deepStrictEqual(h.disks.map(d => [d.mount, d.usePct, d.readOnly]),
    [['/', 92, false], ['/boot/firmware', 14, false], ['/media/image', 100, true]]);
});

test('parseHealth: updates without a security count; missing fields stay missing', () => {
  const h = health.parseHealth('updates=7;\nreboot=0\n');
  assert.deepStrictEqual(h.updates, { total: 7, security: null });
  assert.strictEqual(h.rebootRequired, false);
  assert.strictEqual(h.memUsedPct, undefined);
  assert.deepStrictEqual(h.disks, []);
});

test('the real health script runs here and parses', () => {
  const r = spawnSync('sh', ['-s'], { input: health.HEALTH_SCRIPT, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const h = health.parseHealth(r.stdout);
  assert.ok(h.hostname);
  assert.ok(h.disks.length >= 1);
  assert.strictEqual(typeof h.rebootRequired, 'boolean');
});

test('healthSshArgs: non-interactive, login name and address after --, script on stdin', () => {
  const args = health.healthSshArgs({ address: '100.64.0.2' }, 'pi');
  assert.deepStrictEqual(args.slice(0, 2), ['-o', 'BatchMode=yes']);
  assert.ok(args.includes('ConnectTimeout=8'));
  assert.deepStrictEqual(args.slice(-6), ['-l', 'pi', '--', '100.64.0.2', 'sh', '-s']);
  assert.ok(!health.healthSshArgs({ address: '100.64.0.2' }, '').includes('-l'));
});

test('explainSshFailure: plain-language reasons', () => {
  assert.match(health.explainSshFailure('Permission denied (publickey).', false), /login refused/);
  assert.match(health.explainSshFailure('Host key verification failed.', false), /host key isn't trusted/);
  assert.match(health.explainSshFailure('ssh: connect to host x port 22: Connection refused', false), /Not reachable/);
  assert.match(health.explainSshFailure('', true), /Timed out/);
  assert.match(health.explainSshFailure('To authenticate, visit: https://login.tailscale.com/a/xyz', true), /re-authenticate/);
  assert.match(health.explainSshFailure('weird thing happened', false), /SSH failed: weird thing happened/);
});

test('checkDeviceHealth: this machine runs locally, others over ssh; cached; errors explained', async () => {
  health.__clearHealthCacheForTests();
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'ssh' && args.includes('denied-host')) return { code: 255, stdout: '', stderr: 'Permission denied (publickey).', timedOut: false };
    return { code: 0, stdout: SAMPLE, stderr: '', timedOut: false };
  };
  const self = await health.checkDeviceHealth({ id: 'nSelf', self: true }, { run });
  assert.strictEqual(self.ok, true);
  assert.strictEqual(calls[0], 'sh -s');

  const pi = { id: 'nPi', address: '100.64.0.2' };
  const first = await health.checkDeviceHealth(pi, { user: 'pi', run });
  assert.strictEqual(first.ok, true);
  assert.match(calls[1], /^ssh -o BatchMode=yes .* -l pi -- 100\.64\.0\.2 sh -s$/);
  await health.checkDeviceHealth(pi, { user: 'pi', run });
  assert.strictEqual(calls.length, 2, 'second call within 2 minutes is cached');
  await health.checkDeviceHealth(pi, { user: 'pi', run, fresh: true });
  assert.strictEqual(calls.length, 3, 'fresh skips the cache');
  await health.checkDeviceHealth(pi, { user: 'other', run });
  assert.strictEqual(calls.length, 4, 'a different login is a different check');

  const denied = await health.checkDeviceHealth({ id: 'nX', address: 'denied-host' }, { run });
  assert.strictEqual(denied.ok, false);
  assert.match(denied.error, /login refused/);
});

test('healthAlerts: disk alert once at 90%, all-clear under 85%; reboot once', () => {
  const state = new Map();
  const dev = { id: 'nPi', name: 'raspberrypi' };
  const at = (pct, reboot = false) => ({ disks: [{ mount: '/', usePct: pct, availKb: 2 * 1024 * 1024, readOnly: false },
    { mount: '/img', usePct: 100, readOnly: true }], rebootRequired: reboot });

  assert.deepStrictEqual(health.healthAlerts(state, dev, at(70)), []);
  const full = health.healthAlerts(state, dev, at(92));
  assert.strictEqual(full.length, 1);
  assert.strictEqual(full[0].title, 'Disk almost full on raspberrypi');
  assert.strictEqual(full[0].message, '/ is 92% full (2.0 GB free).');
  assert.strictEqual(full[0].priority, 'high');
  assert.deepStrictEqual(health.healthAlerts(state, dev, at(95)), [], 'not repeated while still full');
  assert.deepStrictEqual(health.healthAlerts(state, dev, at(88)), [], 'no all-clear between 85 and 90');
  assert.strictEqual(health.healthAlerts(state, dev, at(80))[0].title, 'Disk space OK again on raspberrypi');
  assert.strictEqual(health.healthAlerts(state, dev, at(91)).length, 1, 'alerts again after clearing');

  const reboot = health.healthAlerts(state, dev, at(91, true));
  assert.deepStrictEqual(reboot.map(a => a.title), ['raspberrypi needs a reboot']);
  assert.deepStrictEqual(health.healthAlerts(state, dev, at(91, true)), []);
  health.healthAlerts(state, dev, at(91, false));
  assert.strictEqual(health.healthAlerts(state, dev, at(91, true)).length, 1, 'next reboot-needed alerts again');
});

test('device settings: stored owner-only, validated, cleared when empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-settings-'));
  const file = path.join(dir, 'device-settings.json');
  try {
    assert.deepStrictEqual(deviceSettings.loadDeviceSettings(file), {});
    deviceSettings.setDeviceSettings(file, 'nPi', { user: ' tjing2u1 ', persist: true });
    assert.deepStrictEqual(deviceSettings.loadDeviceSettings(file), { nPi: { user: 'tjing2u1', persist: true } });
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.throws(() => deviceSettings.setDeviceSettings(file, 'nPi', { user: '-oProxyCommand=x' }), /Invalid SSH user/);
    assert.throws(() => deviceSettings.setDeviceSettings(file, '../x', { user: 'pi' }), /Invalid device/);
    deviceSettings.setDeviceSettings(file, 'nPi', { user: '', persist: false });
    assert.deepStrictEqual(deviceSettings.loadDeviceSettings(file), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseHealth: mount points with spaces, escaped read-only entries, no duplicate mounts', () => {
  const h = health.parseHealth([
    'disk=/media/pi/My Passport|1000|50|95%',
    'ro=/media/pi/My\\040Passport',
    'disk=/|100|50|50%',
    'disk=/|100|50|50%'
  ].join('\n'));
  assert.deepStrictEqual(h.disks.map(d => [d.mount, d.readOnly]), [['/', false], ['/media/pi/My Passport', true]]);
  assert.deepStrictEqual(health.healthAlerts(new Map(), { id: 'x', name: 'pi' }, h), [], 'the full read-only drive never alerts');
});

test('runScript: a hung check settles at the timeout and takes its children with it', async () => {
  const { execFileSync } = require('child_process');
  const count = () => { try { return execFileSync('pgrep', ['-f', 'sleep 4321'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch (_) { return 0; } };
  const started = Date.now();
  // The background sleep keeps the pipes open, like a df stuck on a dead NFS mount.
  const r = await health.runScript('sh', ['-c', 'sleep 4321 & sleep 4321'], { timeoutMs: 400 });
  assert.strictEqual(r.timedOut, true);
  assert.ok(Date.now() - started < 3000, 'settled promptly');
  await new Promise(res => setTimeout(res, 200));
  assert.strictEqual(count(), 0, 'no leftover processes');
});
