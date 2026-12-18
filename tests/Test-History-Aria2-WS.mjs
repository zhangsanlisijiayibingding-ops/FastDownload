import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Aria2Client } from '../extension/lib/aria2.js';
import { HistoryRepository } from '../extension/lib/history.js';
import {
  closeHistorySocket,
  ensureHistorySocket,
  parseAria2HistoryNotification,
  syncStoppedHistory,
  syncTaskHistory
} from '../extension/lib/history-sync.js';

const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-history-ws-'));
const ARIA2_BIN = path.join(ROOT, 'aria2c.exe');
const SESSION = path.join(ROOT, 'session.txt');
const DOWNLOADS = path.join(ROOT, 'downloads');
const SECRET = crypto.randomBytes(24).toString('hex');
const results = [];
let aria2 = null;
let httpServer = null;
let rpcPort = 0;
let httpPort = 0;
let stderr = '';
let originalFetch = null;
const requests = [];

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
function makeStorage() {
  const data = {};
  return {
    data,
    async get(key) {
      if (typeof key === 'string') return { [key]: data[key] };
      return { ...data };
    },
    async set(values) {
      Object.assign(data, JSON.parse(JSON.stringify(values)));
    }
  };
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
async function waitFor(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}
async function rpcReady(client) {
  try { await client.getVersion(); return true; } catch { return false; }
}

try {
  assert.ok(fs.existsSync(ARIA2_SOURCE), `aria2 binary not found: ${ARIA2_SOURCE}`);
  fs.copyFileSync(ARIA2_SOURCE, ARIA2_BIN);
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.writeFileSync(SESSION, '');
  rpcPort = await freePort();
  httpPort = await freePort();

  httpServer = http.createServer((req, res) => {
    if (req.url.startsWith('/error')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden');
      return;
    }
    if (req.url.startsWith('/slow')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(64 * 1024 * 1024)
      });
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
        const chunk = Buffer.alloc(32 * 1024, 0x41);
        sent += chunk.length;
        if (sent >= 64 * 1024 * 1024) { res.end(); clearInterval(timer); return; }
        res.write(chunk);
      }, 50);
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

  const conf = path.join(ROOT, 'aria2.conf');
  fs.writeFileSync(conf, [
    'enable-rpc=true',
    `rpc-listen-port=${rpcPort}`,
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
  aria2 = spawn(ARIA2_BIN, [`--conf-path=${conf}`], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  aria2.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    try {
      const body = JSON.parse(options.body);
      requests.push({
        url: String(url),
        jsonrpc: body.jsonrpc,
        id: typeof body.id,
        method: body.method,
        tokenPresent: typeof body.params?.[0] === 'string' && body.params[0].startsWith('token:'),
        paramCount: body.params?.length || 0
      });
    } catch {
      // The client only sends JSON-RPC; keep the transport wrapper transparent.
    }
    return originalFetch(url, options);
  };

  const client = new Aria2Client({
    rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`,
    rpcSecret: SECRET
  });
  await waitFor(() => rpcReady(client), 'real aria2 RPC ready');
  const storage = makeStorage();
  const repository = new HistoryRepository({ storage });
  const notifications = [];

  await test('FastDownload Aria2Client JSON-RPC request/response format works against real aria2', async () => {
    const version = await client.getVersion();
    const stat = await client.getGlobalStat();
    assert.equal(version.version, '1.37.0');
    assert.ok('numActive' in stat && 'numWaiting' in stat && 'numStopped' in stat);
    const versionRequest = requests.find((item) => item.method === 'aria2.getVersion');
    assert.ok(versionRequest);
    assert.equal(versionRequest.jsonrpc, '2.0');
    assert.equal(versionRequest.id, 'string');
    assert.equal(versionRequest.tokenPresent, true);
    assert.equal(versionRequest.paramCount, 1);
    assert.ok(!JSON.stringify(requests).includes(SECRET), 'test log must not include the secret');
    return `aria2 ${version.version}; JSON-RPC token wrapper and response fields verified`;
  });

  await test('FastDownload opens one real aria2 WebSocket and parses notifications', async () => {
    closeHistorySocket();
    const opened = await ensureHistorySocket({
      rpcUrl: client.url,
      onNotification: async (notification) => {
        notifications.push(notification);
        console.log(`[WS] ${notification.method} gid=${notification.gid}`);
        await syncTaskHistory({ client, repository, gid: notification.gid });
      }
    });
    assert.equal(opened, true);
    return 'real WebSocket connected to temp aria2';
  });

  await test('real complete task emits onDownloadStart + onDownloadComplete and persists history', async () => {
    const gid = await client.addUri([`http://127.0.0.1:${httpPort}/complete.bin?ws=real`]);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadStart' && item.gid === gid), 'onDownloadStart complete task');
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadComplete' && item.gid === gid), 'onDownloadComplete');
    await waitFor(async () => (await repository.read()).records.some((item) => item.gid === gid && item.status === 'complete'), 'complete history record');
    const recordState = (await repository.read()).records.find((item) => item.gid === gid);
    assert.equal(recordState.status, 'complete');
    assert.ok(recordState.instanceId);
    // Duplicate notification for the real task must be idempotent.
    await syncTaskHistory({ client, repository, gid });
    await syncTaskHistory({ client, repository, gid });
    assert.equal((await repository.read()).records.filter((item) => item.gid === gid).length, 1);
    return `gid=${gid}; real complete notification persisted once`;
  });

  await test('real error task emits onDownloadStart + onDownloadError and persists error history', async () => {
    const gid = await client.addUri([`http://127.0.0.1:${httpPort}/error.bin?ws=real`]);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadStart' && item.gid === gid), 'onDownloadStart error task');
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadError' && item.gid === gid), 'onDownloadError');
    await waitFor(async () => (await repository.read()).records.some((item) => item.gid === gid && item.status === 'error'), 'error history record');
    const recordState = (await repository.read()).records.find((item) => item.gid === gid);
    assert.equal(recordState.status, 'error');
    assert.ok(recordState.errorCode);
    return `gid=${gid}; real error notification persisted`;
  });

  await test('real pause emits onDownloadPause and never creates completed history', async () => {
    const gid = await client.addUri([`http://127.0.0.1:${httpPort}/slow-pause.bin?ws=real`]);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadStart' && item.gid === gid), 'onDownloadStart pause task');
    await client.pause(gid);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadPause' && item.gid === gid), 'onDownloadPause');
    assert.equal((await repository.read()).records.some((item) => item.gid === gid), false);
    assert.equal((await client.tellStatus(gid)).status, 'paused');
    await client.remove(gid).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    await client.removeDownloadResult(gid).catch(() => {});
    return `gid=${gid}; pause notification seen; paused task not in history`;
  });

  await test('real remove emits onDownloadStop (active task) and does not create active/waiting history', async () => {
    const gid = await client.addUri([`http://127.0.0.1:${httpPort}/slow-stop.bin?ws=real`]);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadStart' && item.gid === gid), 'onDownloadStart stop task');
    await client.remove(gid);
    await waitFor(() => notifications.some((item) => item.method === 'aria2.onDownloadStop' && item.gid === gid), 'onDownloadStop');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const records = (await repository.read()).records.filter((item) => item.gid === gid);
    assert.ok(records.every((item) => item.status !== 'active' && item.status !== 'waiting' && item.status !== 'paused'));
    await client.removeDownloadResult(gid).catch(() => {});
    return `gid=${gid}; real onDownloadStop observed`;
  });

  await test('disconnect loses a notification; reconnect + stopped sync backfills the task once', async () => {
    closeHistorySocket();
    const gid = await client.addUri([`http://127.0.0.1:${httpPort}/lost.bin?ws=real`]);
    await waitFor(async () => {
      try { return (await client.tellStatus(gid)).status === 'complete'; } catch { return false; }
    }, 'task completes while WebSocket disconnected');
    assert.equal(notifications.some((item) => item.gid === gid), false);
    const reopened = await ensureHistorySocket({
      rpcUrl: client.url,
      onNotification: async (notification) => {
        notifications.push(notification);
        console.log(`[WS] ${notification.method} gid=${notification.gid}`);
        await syncTaskHistory({ client, repository, gid: notification.gid });
      }
    });
    assert.equal(reopened, true);
    await syncStoppedHistory({ client, repository });
    await syncStoppedHistory({ client, repository });
    const state = await repository.read();
    assert.equal(state.records.filter((item) => item.gid === gid).length, 1);
    assert.equal(state.records.find((item) => item.gid === gid).status, 'complete');
    return `gid=${gid}; missed notification backfilled once after reconnect`;
  });

  await test('notification parser handles real notification JSON shape and malformed messages', async () => {
    const real = notifications.find((item) => item.method === 'aria2.onDownloadComplete');
    assert.ok(real);
    const parsed = parseAria2HistoryNotification(JSON.stringify({ method: real.method, params: [{ gid: real.gid }] }));
    assert.deepEqual(parsed, { method: 'aria2.onDownloadComplete', gids: [real.gid] });
    assert.equal(parseAria2HistoryNotification('{bad'), null);
    return 'real notification shape accepted';
  });
} finally {
  closeHistorySocket();
  if (originalFetch && globalThis.fetch !== originalFetch) globalThis.fetch = originalFetch;
  if (aria2) {
    try { aria2.kill(); } catch {}
  }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  const failed = results.filter((result) => !result.ok);
  console.log('');
  if (stderr.trim()) console.log('aria2 stderr tail:', stderr.trim().slice(-800));
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
