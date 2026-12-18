import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Aria2Client } from '../extension/lib/aria2.js';
import {
  closeTarget,
  extensionIdFromTarget,
  launchChrome,
  listTargets,
  openPage,
  sleep,
  waitFor,
  waitForExtensionWorker
} from './cdp.mjs';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-history-edge-lifecycle-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const DOWNLOADS = path.join(ROOT, 'downloads');
const SESSION = path.join(ROOT, 'session.txt');
const ARIA2_BIN = path.join(ROOT, 'aria2c.exe');
const ARIA2_CONF = path.join(ROOT, 'aria2.conf');
const CDP_PORT = 9472;
const SECRET = crypto.randomBytes(24).toString('hex');
const results = [];
let browser = null;
let browserPort = CDP_PORT;
let extensionId = '';
let extensionPages = [];
let controller = null;
let popup = null;
let aria2 = null;
let aria2Client = null;
let aria2Port = 0;
let httpPort = 0;
let proxyPort = 0;
let proxy = null;
let proxySockets = new Set();
let httpServer = null;
let stderr = '';

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function test(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error.message);
  }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
async function launchEdge() {
  fs.mkdirSync(PROFILE, { recursive: true });
  const child = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-allow-origins=*',
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${browserPort}`,
    `--disable-extensions-except=${EXTENSION}`,
    `--load-extension=${EXTENSION}`,
    '--window-size=1000,900',
    'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${browserPort}/json/version`, { signal: AbortSignal.timeout(2000) });
      return response.ok;
    } catch {
      return false;
    }
  }, { timeout: 20000, label: 'Edge CDP endpoint' });
  return child;
}
async function closeEdgeGracefully(child) {
  try {
    const response = await fetch(`http://127.0.0.1:${browserPort}/json/version`, { signal: AbortSignal.timeout(2000) });
    const version = await response.json();
    const { Cdp } = await import('./cdp.mjs');
    const client = await Cdp.connect(version.webSocketDebuggerUrl);
    await client.send('Browser.close');
    client.close();
  } catch {
    // fall through to process termination
  }
  try {
    await waitFor(() => child.exitCode !== null, { timeout: 15000, label: 'Edge process exit' });
  } catch {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await waitFor(() => child.exitCode !== null, { timeout: 10000, label: 'Edge process exit after fallback termination' }).catch(() => {});
  }
}
async function openExtPage(page) {
  const opened = await openPage(browserPort, `chrome-extension://${extensionId}/${page}`);
  await waitFor(async () => {
    const ready = await opened.client.eval(`location.protocol === 'chrome-extension:' && typeof chrome !== 'undefined' && !!chrome.storage?.local`);
    return ready;
  }, { timeout: 15000, label: `extension page ${page}` });
  return opened;
}
async function workerTarget(targetId = null) {
  const targets = await listTargets(browserPort);
  return targets.find((target) =>
    target.type === 'service_worker' &&
    target.url.includes(`chrome-extension://${extensionId}/`) &&
    (!targetId || target.id === targetId)
  ) || null;
}
async function closeWorker() {
  const target = await workerTarget();
  assert.ok(target, 'extension service worker target not found');
  const oldId = target.id;
  await closeTarget(browserPort, oldId);
  await waitFor(async () => !(await workerTarget(oldId)), { timeout: 10000, label: 'service worker target removed' });
  return oldId;
}
async function getHistory(client = controller.client) {
  return client.eval(`chrome.storage.local.get('fastDownloadHistory').then((result) => result.fastDownloadHistory)`);
}
async function sendSync(client = controller.client) {
  return client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:sync-history' })`);
}
async function waitForRecord(gid, statuses = ['complete'], timeout = 15000, client = controller.client) {
  await waitFor(async () => {
    const history = await getHistory(client);
    return history?.records?.some((record) => record.gid === gid && statuses.includes(record.status));
  }, { timeout, label: `history record ${gid} ${statuses.join('/')}` });
}
async function waitForNoRecord(gid, client = controller.client) {
  await waitFor(async () => {
    const history = await getHistory(client);
    return !history?.records?.some((record) => record.gid === gid);
  }, { timeout: 10000, label: `no history record ${gid}` });
}
async function rpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${aria2Port}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: method, method, params: [`token:${SECRET}`, ...params]
    }),
    signal: AbortSignal.timeout(5000)
  });
  const data = await response.json();
  if (data.error) throw new Error(`${method}: ${data.error.message}`);
  return data.result;
}
async function startAria2() {
  aria2 = spawn(ARIA2_BIN, [`--conf-path=${ARIA2_CONF}`], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  aria2.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  aria2Client = new Aria2Client({ rpcUrl: `http://127.0.0.1:${aria2Port}/jsonrpc`, rpcSecret: SECRET });
  await waitFor(async () => {
    try { await aria2Client.getVersion(); return true; } catch { return false; }
  }, { timeout: 20000, label: 'temp aria2 RPC ready' });
}
async function stopAria2Gracefully() {
  if (!aria2) return;
  try { await rpc('aria2.saveSession'); } catch {}
  try { await rpc('aria2.shutdown'); } catch {}
  await waitFor(() => aria2.exitCode !== null, { timeout: 15000, label: 'temp aria2 graceful exit' });
  aria2 = null;
  aria2Client = null;
}
function startProxy() {
  return new Promise((resolve, reject) => {
    proxy = net.createServer((socket) => {
      proxySockets.add(socket);
      socket.on('close', () => proxySockets.delete(socket));
      const upstream = net.connect(aria2Port, '127.0.0.1');
      proxySockets.add(upstream);
      upstream.on('close', () => proxySockets.delete(upstream));
      upstream.on('error', () => {});
      socket.on('error', () => {});
      socket.pipe(upstream).pipe(socket);
    });
    proxy.on('error', reject);
    proxy.listen(proxyPort, '127.0.0.1', () => resolve());
  });
}
function stopProxy() {
  return new Promise((resolve) => {
    for (const socket of proxySockets) {
      try { socket.destroy(); } catch {}
    }
    proxySockets.clear();
    if (!proxy) return resolve();
    const current = proxy;
    proxy = null;
    current.close(() => resolve());
  });
}

try {
  assert.ok(fs.existsSync(ARIA2_SOURCE), `aria2 binary not found: ${ARIA2_SOURCE}`);
  fs.copyFileSync(ARIA2_SOURCE, ARIA2_BIN);
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.writeFileSync(SESSION, '');
  aria2Port = await freePort();
  httpPort = await freePort();
  proxyPort = await freePort();

  httpServer = http.createServer((req, res) => {
    if (req.url.startsWith('/error')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    if (req.url.startsWith('/slow')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(64 * 1024 * 1024) });
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
        const chunk = Buffer.alloc(32 * 1024, 0x41);
        sent += chunk.length;
        if (sent >= 64 * 1024 * 1024) { res.end(); clearInterval(timer); return; }
        res.write(chunk);
      }, 60);
      req.on('close', () => clearInterval(timer));
      return;
    }
    const body = Buffer.alloc(1024 * 1024, 0x42);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': body.length,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `attachment; filename="${path.basename(req.url.split('?')[0])}"`
    });
    res.end(body);
  });
  await new Promise((resolve) => httpServer.listen(httpPort, '127.0.0.1', resolve));

  fs.writeFileSync(ARIA2_CONF, [
    'enable-rpc=true',
    `rpc-listen-port=${aria2Port}`,
    'rpc-listen-all=false',
    `rpc-secret=${SECRET}`,
    `dir=${DOWNLOADS}`,
    `save-session=${SESSION}`,
    `input-file=${SESSION}`,
    'force-save=false',
    'max-download-result=100',
    'continue=true',
    'allow-overwrite=true',
    'auto-file-renaming=false',
    'file-allocation=none',
    'disable-ipv6=true',
    'quiet=true',
    'max-concurrent-downloads=3',
    'split=1',
    'max-connection-per-server=1',
    'min-split-size=1M'
  ].join('\n'));
  await startAria2();
  await startProxy();

  browser = await launchEdge();
  const worker = await waitForExtensionWorker(browserPort, 'FastDownload');
  extensionId = extensionIdFromTarget(worker);
  console.log(`[SETUP] Edge pid=${browser.pid} extension=${extensionId} worker=${worker.id} aria2=${aria2.pid}`);
  controller = await openExtPage('options.html');
  extensionPages.push(controller.target.id);
  await waitFor(async () => {
    const history = await getHistory(controller.client);
    return history?.schemaVersion === 2 && Array.isArray(history.records);
  }, { timeout: 15000, label: 'background history initialization' });
  await controller.client.eval(`chrome.storage.local.set({
    rpcUrl: 'http://127.0.0.1:${proxyPort}/jsonrpc',
    rpcSecret: ${JSON.stringify(SECRET)},
    downloadDir: ${JSON.stringify(DOWNLOADS)},
    autoIntercept: false,
    pollIntervalMs: 1000
  })`);
  await sendSync(controller.client);
  await sleep(1200);

  await test('real Edge loads extension, starts service worker and connects RPC + WebSocket', async () => {
    const completeGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/ws-probe.bin?edge=1`]);
    // No popup/message is opened here; a quick history write proves the
    // background WebSocket listener, not the one-minute alarm, handled it.
    await waitForRecord(completeGid, ['complete'], 10000);
    const rows = await getHistory(controller.client);
    const rec = rows.records.find((item) => item.gid === completeGid);
    assert.equal(rec.status, 'complete');
    assert.ok(rec.displayUrl.startsWith('http://127.0.0.1:'));
    assert.ok(!rec.displayUrl.includes('edge=1'));
    assert.ok(rec.fileName.includes('ws-probe.bin'));
    assert.ok(rec.finishedAt > 0);
    return `real Edge worker + JSON-RPC + WebSocket produced history in <10s`;
  });

  await test('real Edge history records success, error and multiple simultaneous completions', async () => {
    const errorGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/error.bin?edge=1`]);
    await waitForRecord(errorGid, ['error']);
    const [a, b] = await Promise.all([
      aria2Client.addUri([`http://127.0.0.1:${httpPort}/multi-a.bin?edge=1`]),
      aria2Client.addUri([`http://127.0.0.1:${httpPort}/multi-b.bin?edge=1`])
    ]);
    await waitForRecord(a, ['complete']);
    await waitForRecord(b, ['complete']);
    const state = await getHistory(controller.client);
    for (const gid of [errorGid, a, b]) {
      assert.equal(state.records.filter((record) => record.gid === gid).length, 1);
    }
    assert.equal(state.records.find((record) => record.gid === errorGid).status, 'error');
    return 'complete/error/concurrent records each stored once';
  });

  await test('real Edge pause and stop do not create active/waiting history records', async () => {
    const pausedGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/slow-pause.bin?edge=1`]);
    await waitFor(async () => (await aria2Client.tellStatus(pausedGid)).status === 'active', { label: 'slow task active' });
    await aria2Client.pause(pausedGid);
    await waitFor(async () => (await aria2Client.tellStatus(pausedGid)).status === 'paused', { label: 'slow task paused' });
    await waitForNoRecord(pausedGid);
    const stoppedGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/slow-stop.bin?edge=1`]);
    await waitFor(async () => (await aria2Client.tellStatus(stoppedGid)).status === 'active', { label: 'stop task active' });
    await aria2Client.remove(stoppedGid);
    await sleep(500);
    await waitFor(async () => {
      const history = await getHistory(controller.client);
      const record = history?.records?.find((item) => item.gid === stoppedGid);
      return !record || record.status === 'removed';
    }, { timeout: 10000, label: 'stopped task is not active/waiting history' });
    await aria2Client.remove(pausedGid).catch(() => {});
    await aria2Client.removeDownloadResult(pausedGid).catch(() => {});
    await aria2Client.removeDownloadResult(stoppedGid).catch(() => {});
    return 'paused/stopped tasks not in history';
  });

  await test('repeated history sync does not duplicate records', async () => {
    const before = (await getHistory(controller.client)).records.length;
    await sendSync(controller.client);
    await sendSync(controller.client);
    await sleep(500);
    const after = (await getHistory(controller.client)).records.length;
    assert.equal(after, before);
    return `record count stable at ${before}`;
  });

  await test('real popup open/close/reopen and tab switch keep history stable', async () => {
    popup = await openExtPage('popup.html');
    extensionPages.push(popup.target.id);
    await waitFor(async () => (await getHistory(popup.client))?.records?.length > 0, { label: 'popup history storage' });
    await waitFor(async () => Number(await popup.client.eval(`document.querySelectorAll('.task').length`)) > 0, { label: 'popup renders tasks' });
    const countBefore = Number(await popup.client.eval(`document.querySelectorAll('.task').length`));
    await closeTarget(browserPort, popup.target.id);
    const blank = await openPage(browserPort, 'about:blank');
    await sleep(300);
    popup = await openExtPage('popup.html');
    extensionPages.push(popup.target.id);
    await waitFor(async () => Number(await popup.client.eval(`document.querySelectorAll('.task').length`)) === countBefore, { label: 'popup history after reopen' });
    const after = await getHistory(popup.client);
    assert.ok(after.records.length > 0);
    blank.client.close();
    return `popup rows stable at ${countBefore}`;
  });

  await test('real Service Worker terminates, alarm wakes it, and stopped history is backfilled once', async () => {
    // Close extension pages so no page-driven message can wake the worker.
    for (const page of [popup, controller]) {
      if (page) await closeTarget(browserPort, page.target.id).catch(() => {});
    }
    popup = null;
    controller = null;
    extensionPages = [];
    const oldWorker = await workerTarget();
    assert.ok(oldWorker);
    const alarm = await (async () => {
      // Need an extension page to read the alarm; open it before killing the
      // worker, then close it and never call runtime messages while waiting.
      const temp = await openExtPage('options.html');
      extensionPages.push(temp.target.id);
      const value = await temp.client.eval(`chrome.alarms.get('fastdownload-history')`);
      await closeTarget(browserPort, temp.target.id).catch(() => {});
      extensionPages = [];
      return value;
    })();
    const oldId = oldWorker.id;
    let idleTerminated = false;
    const idleDeadline = Date.now() + 45000;
    while (Date.now() < idleDeadline) {
      // With no extension pages and no API traffic, Edge terminates the real
      // worker after its idle timeout. If a WebSocket keeps it alive, fall
      // back to an explicit target close and record that distinction.
      if (!(await workerTarget())) {
        idleTerminated = true;
        break;
      }
      await sleep(500);
    }
    if (!idleTerminated) await closeWorker();
    // Add and complete a task while the worker is actually gone; the alarm
    // must wake the worker and backfill this stopped result.
    const gid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/after-sw.bin?edge=1`]);
    await waitFor(async () => (await aria2Client.tellStatus(gid)).status === 'complete', { label: 'task complete while worker was down' });
    const deadline = Date.now() + 80000;
    let newWorker = null;
    while (Date.now() < deadline) {
      newWorker = await workerTarget();
      if (newWorker && newWorker.id !== oldId) break;
      await sleep(500);
    }
    assert.ok(newWorker && newWorker.id !== oldId, 'worker did not restart at alarm');
    // Wait for the new worker to start its alarm/background sync and record it.
    await sleep(1500);
    // Open a fresh controller page to inspect storage; this page does not send
    // a sync message before we inspect.
    controller = await openExtPage('options.html');
    extensionPages.push(controller.target.id);
    await waitForRecord(gid, ['complete'], 30000);
    const state = await getHistory(controller.client);
    assert.equal(state.records.filter((record) => record.gid === gid).length, 1);
    // The restarted worker must re-establish WebSocket notifications, not
    // wait for the next alarm, to record a new task.
    const wsGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/after-sw-ws.bin?edge=1`]);
    await waitForRecord(wsGid, ['complete'], 10000, controller.client);
    assert.ok(alarm, 'history alarm was not scheduled');
    return `worker target changed ${oldId} -> ${newWorker.id} (${idleTerminated ? 'natural idle termination' : 'forced target close'}); task backfilled once; WS re-established`;
  });

  await test('browser process fully exits and restarts with same profile; offline local history is visible', async () => {
    const oldPid = browser.pid;
    // Ensure worker/controller is alive and history exists.
    assert.ok(controller);
    await stopProxy();
    await sleep(500);
    for (const page of [...extensionPages]) await closeTarget(browserPort, page).catch(() => {});
    extensionPages = [];
    controller = null;
    popup = null;
    await closeEdgeGracefully(browser);
    const oldExit = browser.exitCode;
    assert.notEqual(oldExit, null);
    browser = await launchEdge();
    await waitForExtensionWorker(browserPort, 'FastDownload');
    extensionId = extensionIdFromTarget(await waitForExtensionWorker(browserPort, 'FastDownload'));
    controller = await openExtPage('options.html');
    extensionPages.push(controller.target.id);
    const state = await getHistory(controller.client);
    assert.ok(state.records.length > 0, 'history storage.local lost after browser restart');
    popup = await openExtPage('popup.html');
    extensionPages.push(popup.target.id);
    await waitFor(async () => Number(await popup.client.eval(`document.querySelectorAll('.task').length`)) > 0, { label: 'offline popup history after browser restart' });
    const body = await popup.client.eval('document.body.innerText');
    assert.match(body, /已完成|失败/);
    assert.ok(!body.includes('下载中'), 'stale active task shown while RPC is offline');
    return `Edge pid changed ${oldPid} -> ${browser.pid}; local history persisted offline`;
  });

  await test('RPC reconnect after browser restart deduplicates existing history and records new tasks', async () => {
    await startProxy();
    await sendSync(popup.client);
    await waitFor(async () => {
      const history = await getHistory(popup.client);
      return history?.schemaVersion === 2 && Array.isArray(history.records) && history.records.length > 0;
    }, { timeout: 5000, label: 'history after reconnect sync' });
    const before = (await getHistory(popup.client)).records;
    const gid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/after-browser-restart.bin?edge=1`]);
    await waitForRecord(gid, ['complete'], 15000, popup.client);
    const after = (await getHistory(popup.client)).records;
    assert.ok(after.length > before.length);
    assert.equal(after.filter((record) => record.gid === gid).length, 1);
    return `history count ${before.length} -> ${after.length}; no duplicates`;
  });

  await test('aria2 graceful restart preserves history and does not merge old/new tasks', async () => {
    const before = (await getHistory(popup.client)).records;
    const oldGid = before[0]?.gid;
    assert.ok(oldGid);
    const activeGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/slow-restart.bin?edge=1`]);
    await waitFor(async () => ['active', 'waiting', 'paused'].includes((await aria2Client.tellStatus(activeGid)).status), { label: 'restart active task' });
    const beforeStop = await getHistory(popup.client);
    assert.ok(!beforeStop.records.some((record) => record.gid === activeGid));
    await stopAria2Gracefully();
    await sleep(500);
    const offlineHistory = await getHistory(controller.client);
    assert.equal(offlineHistory.records.length, before.length);
    await startAria2();
    await sendSync(popup.client);
    let settled = null;
    let lastSyncAt = 0;
    await waitFor(async () => {
      // The restarted aria2 process may answer RPC before it has loaded the
      // saved session, so a missing GID is not a settled state. Poll until the
      // task status and history agree, nudging stopped-history sync as needed.
      const active = await aria2Client.tellStatus(activeGid).catch(() => null);
      if (!active) {
        if (Date.now() - lastSyncAt > 500) {
          lastSyncAt = Date.now();
          await sendSync(popup.client).catch(() => {});
        }
        return false;
      }
      const history = await getHistory(popup.client);
      const record = history?.records?.find((item) => item.gid === activeGid);
      if (['active', 'waiting', 'paused'].includes(active.status)) {
        if (record) return false;
        settled = { afterRestart: history, activeAfterRestart: active };
        return true;
      }
      if (record && record.status === active.status) {
        settled = { afterRestart: history, activeAfterRestart: active };
        return true;
      }
      if (Date.now() - lastSyncAt > 500) {
        lastSyncAt = Date.now();
        await sendSync(popup.client).catch(() => {});
      }
      return false;
    }, { timeout: 15000, interval: 150, label: 'restarted aria2 task history settled' });
    const afterRestart = settled.afterRestart;
    const activeAfterRestart = settled.activeAfterRestart;
    const activeRecord = afterRestart.records.find((record) => record.gid === activeGid);
    if (activeAfterRestart && ['active', 'waiting', 'paused'].includes(activeAfterRestart.status)) {
      assert.ok(!activeRecord, 'non-terminal restarted task must not be in history');
      assert.equal(afterRestart.records.length, before.length);
    } else if (activeAfterRestart) {
      assert.equal(activeAfterRestart.status, 'error');
      assert.equal(activeRecord?.status, 'error', 'terminal restarted task must match aria2 status');
      assert.equal(afterRestart.records.length, before.length + 1);
    } else {
      assert.equal(afterRestart.records.length, before.length);
    }
    await aria2Client.remove(activeGid).catch(() => {});
    await aria2Client.removeDownloadResult(activeGid).catch(() => {});
    const newGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/after-aria2-restart.bin?edge=1`]);
    await waitForRecord(newGid, ['complete'], 20000, popup.client);
    const final = await getHistory(popup.client);
    assert.equal(final.records.filter((record) => record.gid === oldGid).length, 1);
    assert.equal(final.records.filter((record) => record.gid === newGid).length, 1);
    assert.notEqual(oldGid, newGid);
    return `old history preserved; new gid ${newGid} recorded separately`;
  });

  await test('offline clear history suppresses old stopped results and records new tasks after RPC recovery', async () => {
    // Leave real stopped results in aria2, then make only RPC unavailable to
    // the extension by stopping the test proxy.
    const oldGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/before-offline-clear.bin?edge=1`]);
    await waitForRecord(oldGid, ['complete'], 15000, popup.client);
    const preClear = await getHistory(popup.client);
    assert.ok(preClear.records.some((record) => record.gid === oldGid));
    await stopProxy();
    await sleep(500);
    const offlineGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/completed-while-offline.bin?edge=1`]);
    await waitFor(async () => (await aria2Client.tellStatus(offlineGid)).status === 'complete', { label: 'offline completion' });
    await popup.client.eval('window.confirm = () => true');
    await popup.client.eval(`document.querySelector('#clearHistory').click()`);
    await waitFor(async () => {
      const history = await getHistory(popup.client);
      return history?.records?.length === 0 && history?.pendingClear === true;
    }, { timeout: 15000, label: 'offline clear pendingClear' });
    const notice = await popup.client.eval(`document.querySelector('#historyNotice')?.textContent || ''`);
    assert.match(notice, /历史已清空/);
    assert.match(notice, /旧的已停止记录/);
    const stoppedBefore = await aria2Client.tellStopped(0, 100);
    assert.ok(stoppedBefore.some((task) => task.gid === oldGid), 'old stopped result should remain in aria2 while proxy is down');
    assert.ok(stoppedBefore.some((task) => task.gid === offlineGid), 'offline completion should remain in aria2 while proxy is down');
    await startProxy();
    await sendSync(popup.client);
    await waitFor(async () => {
      const history = await getHistory(popup.client);
      return history?.pendingClear === false && history?.records?.length === 0;
    }, { timeout: 20000, label: 'pendingClear resolved after reconnect' });
    const stoppedAfter = await aria2Client.tellStopped(0, 100);
    assert.ok(!stoppedAfter.some((task) => task.gid === oldGid), 'old stopped result was not removed');
    assert.ok(!stoppedAfter.some((task) => task.gid === offlineGid), 'offline stopped result was not removed');
    const newGid = await aria2Client.addUri([`http://127.0.0.1:${httpPort}/after-offline-clear.bin?edge=1`]);
    await waitForRecord(newGid, ['complete'], 15000, popup.client);
    const final = await getHistory(popup.client);
    assert.equal(final.records.filter((record) => record.gid === oldGid).length, 0);
    assert.equal(final.records.filter((record) => record.gid === offlineGid).length, 0);
    assert.equal(final.records.filter((record) => record.gid === newGid).length, 1);
    return `old + offline stopped results removed (documented safe degradation); new gid ${newGid} recorded`;
  });
} finally {
  for (const page of extensionPages) await closeTarget(browserPort, page).catch(() => {});
  if (browser) await closeEdgeGracefully(browser).catch(() => {});
  if (proxy) await stopProxy().catch(() => {});
  if (aria2) {
    try { aria2.kill(); } catch {}
    await sleep(300);
  }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  sleep(500).then(() => {
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  });
  const failed = results.filter((result) => !result.ok);
  console.log('');
  if (stderr.trim()) console.log('aria2 stderr tail:', stderr.trim().slice(-800));
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
