'use strict';

// Browser checks of the dashboard on an emulated phone (and a desktop): the
// things unit tests can't see. Runs the real manager with stand-in
// `tailscale` and `ssh` programs. Needs Playwright's Chromium:
//   npx playwright install chromium   (once)
//   npm run test:browser
// Kept out of test/ so `npm test` doesn't need a browser.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium, devices } = require('playwright');

const TOKEN = 'browser-test-token';
const STATUS = {
  Self: { ID: 'nSelf', HostName: 'manager-box', DNSName: 'manager-box.tail.ts.net.', TailscaleIPs: ['100.64.0.1'], OS: 'linux', Online: true },
  Peer: {
    a: { ID: 'nPi', HostName: 'raspberrypi', DNSName: 'raspberrypi.tail.ts.net.', TailscaleIPs: ['100.64.0.2'], OS: 'linux', Online: true, sshHostKeys: ['k'] },
    b: { ID: 'nPhone', HostName: 'phone', DNSName: 'phone.tail.ts.net.', TailscaleIPs: ['100.64.0.3'], OS: 'android', Online: false }
  }
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

async function startManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-browser-test-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(STATUS));
  fs.writeFileSync(path.join(bin, 'tailscale'), `#!/bin/sh\ncat "${path.join(dir, 'status.json')}"\n`, { mode: 0o755 });
  // Health checks end in "sh -s"; anything else is an interactive "remote" shell.
  fs.writeFileSync(path.join(bin, 'ssh'), [
    '#!/bin/bash',
    'case "$*" in *" sh -s") exec sh -s;; esac',
    "PS1='pi@raspberrypi:~$ ' exec bash --norc -i",
    ''
  ].join('\n'), { mode: 0o755 });
  const projects = path.join(dir, 'projects');
  const programs = [
    ['chatty', 'i=0; while true; do i=$((i+1)); echo "line $i"; sleep 0.4; done'],
    ['idle', 'exec sleep 1000']
  ].map(([id, body]) => {
    fs.mkdirSync(path.join(projects, id), { recursive: true });
    fs.writeFileSync(path.join(projects, id, 'Start.sh'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    return { id, name: id[0].toUpperCase() + id.slice(1), path: path.join(projects, id), env: id === 'idle' ? { PORT: '18099' } : {} };
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ programs }));

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PORT: String(port), MANAGER_HOST: '127.0.0.1', MANAGER_API_TOKEN: TOKEN,
      CONFIG_FILE: path.join(dir, 'config.json'), PROJECTS_DIR: projects,
      MANAGER_LOG_DIR: path.join(dir, 'logs'),
      MANAGER_QUICK_COMMANDS_FILE: path.join(dir, 'qc.json'),
      MANAGER_DEVICE_SETTINGS_FILE: path.join(dir, 'ds.json'),
      MANAGER_SETTINGS_FILE: path.join(dir, 'settings.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  for (let i = 0; i < 100 && !output.includes('Server listening'); i++) await new Promise(r => setTimeout(r, 100));
  if (!output.includes('Server listening')) throw new Error(`manager did not start:\n${output}`);
  await fetch(`http://127.0.0.1:${port}/api/programs/chatty/start`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    stop: () => { child.kill('SIGINT'); setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 1500); }
  };
}

async function signIn(page, url) {
  await page.goto(url);
  await page.fill('#loginToken', TOKEN);
  await page.click('#loginSubmit');
  await page.waitForSelector('.program-card');
  await page.waitForTimeout(500);
}

// The page must never be wider than the screen (no sideways scrolling).
async function assertNoHorizontalOverflow(page, where) {
  const { scroll, width } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
  assert.ok(scroll <= width + 1, `${where}: page is ${scroll}px wide on a ${width}px screen`);
}

test('dashboard in the browser', async (t) => {
  const manager = await startManager();
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); manager.stop(); });

  await t.test('phone: header, cards, filters, no sideways scrolling', async () => {
    const page = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await signIn(page, manager.url);
    await assertNoHorizontalOverflow(page, 'phone dashboard');
    assert.strictEqual(await page.isVisible('#btnRediscover'), false, 'secondary actions folded away');
    await page.tap('#btnMoreActions');
    assert.strictEqual(await page.isVisible('#btnRediscover'), true);
    await page.tap('.stat-item[data-filter="running"]');
    const shown = await page.$$eval('.program-card', cs => cs.filter(c => c.offsetParent).map(c => c.dataset.programId));
    assert.deepStrictEqual(shown, ['chatty']);
    assert.deepStrictEqual(errors, []);
  });

  await t.test('phone: a log selection survives live updates', async () => {
    const page = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
    await signIn(page, manager.url);
    const card = page.locator('.program-card[data-program-id="chatty"]');
    await card.locator('.btn-logs').tap();
    await page.waitForFunction(() => /line \d/.test(document.querySelector('[data-program-id="chatty"] .logs-content').textContent));
    await card.locator('.logs-content').evaluate((el) => {
      const node = el.firstChild;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, Math.min(12, node.length));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    const selected = await page.evaluate(() => getSelection().toString());
    await page.waitForTimeout(5500); // two polls
    assert.strictEqual(await page.evaluate(() => getSelection().toString()), selected);
    assert.strictEqual(await card.locator('.logs-new').isVisible(), true);
  });

  await t.test('phone: devices, health, terminal, swipe, password field', async () => {
    const context = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await context.newPage();
    await signIn(page, manager.url);
    await page.tap('#btnDevices');
    await page.waitForSelector('.device-row');
    await page.waitForFunction(() => document.querySelectorAll('.health-chip').length > 0, null, { timeout: 15000 });
    await assertNoHorizontalOverflow(page, 'devices list');

    await page.locator('.device-row', { hasText: 'raspberrypi' }).locator('.device-connect').tap();
    await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent.includes('pi@raspberrypi'), null, { timeout: 10000 });
    await page.keyboard.type('seq 1 300\n');
    await page.waitForTimeout(600);

    // Swipe down over the terminal: its history scrolls, the page doesn't.
    const cdp = await context.newCDPSession(page);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
    const box = await page.locator('#terminalContainer').boundingBox();
    const x = box.x + box.width / 2;
    const before = await page.evaluate(() => ({ view: terminalState.term.buffer.active.viewportY, page: scrollY }));
    await touch('touchStart', [[x, box.y + 60]]);
    for (let i = 1; i <= 10; i++) { await page.waitForTimeout(40); await touch('touchMove', [[x, box.y + 60 + 30 * i]]); }
    await page.waitForTimeout(150);
    await touch('touchEnd', []);
    const after = await page.evaluate(() => ({ view: terminalState.term.buffer.active.viewportY, page: scrollY }));
    assert.ok(after.view < before.view, `terminal scrolled back (${before.view} -> ${after.view})`);
    assert.strictEqual(after.page, before.page, 'page did not move');

    // A password prompt offers the private field; what's typed arrives intact.
    await page.tap('#terminalScrollBottom').catch(() => {});
    await page.keyboard.type('read -s -p "[sudo] password for tj: " pw; echo; echo "got:[$pw]"\n');
    await page.waitForSelector('#terminalPasswordHint:not(.hidden)', { timeout: 5000 });
    await page.tap('#terminalPasswordHintOpen');
    await page.fill('#terminalPasswordInput', 'S3cret pass!');
    await page.press('#terminalPasswordInput', 'Enter');
    await page.waitForFunction(() => document.querySelector('.xterm-rows').textContent.includes('got:[S3cret pass!]'), null, { timeout: 5000 });
  });

  await t.test('opened by its Tailscale IP: program links use that IP, not the MagicDNS name', async () => {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    // Stand in for http://100.64.0.1:<port> (this machine's Tailscale IP).
    const viaIp = `http://100.64.0.1:${manager.port}`;
    await ctx.route(`${viaIp}/**`, async (route) => {
      route.fulfill({ response: await route.fetch({ url: route.request().url().replace(viaIp, `http://127.0.0.1:${manager.port}`) }) });
    });
    const page = await ctx.newPage();
    await signIn(page, `${viaIp}/`);
    const links = await page.$$eval('[data-program-id="idle"] .program-url', as => as.map(a => a.href));
    assert.ok(links.includes('http://100.64.0.1:18099/'), JSON.stringify(links));
    assert.ok(!links.some(l => l.includes('.ts.net')), JSON.stringify(links));
    // Opened any other way (here 127.0.0.1), the link keeps the name.
    const byName = await (await browser.newContext()).newPage();
    await signIn(byName, manager.url);
    const named = await byName.$$eval('[data-program-id="idle"] .program-url', as => as.map(a => a.href));
    assert.ok(named.includes('http://manager-box.tail.ts.net:18099/'), JSON.stringify(named));
  });

  await t.test('a dropped live connection comes back as soon as the page is shown again', async () => {
    const page = await (await browser.newContext({ ...devices['Pixel 7'] })).newPage();
    await signIn(page, manager.url);
    await page.waitForFunction(() => document.getElementById('wsStatusText').textContent === 'Connected');
    // As when the phone drops it in the background: the server side goes away.
    await page.evaluate(() => { ws.onclose({ code: 1006 }); ws.onclose = null; ws.close(); });
    assert.strictEqual(await page.textContent('#wsStatusText'), 'Reconnecting…');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.getElementById('wsStatusText').textContent === 'Connected', null, { timeout: 2000 });

    // Looks open but has been silent (the network changed in the background):
    // replaced on return, without a reload.
    await page.evaluate(() => { window.__oldWs = ws; lastWsMessageAt = Date.now() - 60000; });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => ws !== window.__oldWs && ws.readyState === WebSocket.OPEN &&
      document.getElementById('wsStatusText').textContent === 'Connected', null, { timeout: 3000 });
    // A fresh, quiet-for-a-moment connection is left alone.
    await page.evaluate(() => { window.__oldWs = ws; document.dispatchEvent(new Event('visibilitychange')); });
    assert.strictEqual(await page.evaluate(() => ws === window.__oldWs), true);
  });

  await t.test('dark mode follows the system setting', async () => {
    const page = await (await browser.newContext({ ...devices['Pixel 7'], colorScheme: 'dark' })).newPage();
    await page.goto(manager.url);
    assert.strictEqual(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);
  });

  await t.test('desktop: no sideways scrolling; Settings and Update open', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await signIn(page, manager.url);
    await assertNoHorizontalOverflow(page, 'desktop dashboard');
    await page.click('#btnSettings');
    await page.waitForFunction(() => document.getElementById('settingsAbout').children.length > 0);
    await page.click('#settingsModalClose');
    await page.click('#btnUpdateManager');
    await page.waitForFunction(() => !/Checking/.test(document.getElementById('updateState').textContent), null, { timeout: 30000 });
  });
});
