import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  Cdp,
  closeTarget,
  extensionIdFromTarget,
  launchChrome,
  openPage,
  sleep,
  waitFor,
  waitForExtensionWorker
} from './cdp.mjs';
import { redactText } from '../extension/lib/privacy.js';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-handoff-e2e-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const BROWSER_DOWNLOADS = path.join(ROOT, 'browser-downloads');
const TEST_DOWNLOADS = path.join(ROOT, 'downloads');
const ARIA2_BIN = path.join(ROOT, 'aria2c.exe');
const ARIA2_CONF = path.join(ROOT, 'aria2.conf');
const SESSION = path.join(ROOT, 'session.txt');
const RPC_PORT = 17431;
const HTTP_PORT = 18281;
const CDP_PORT = 9447;
const SECRET = crypto.randomBytes(32).toString('hex');
const results = [];
let chrome = null;
let aria2 = null;
let server = null;
let browserCdp = null;
let extensionPage = null;
let extensionId = null;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const DEFAULT_DISK_CACHE = '1024M';

function resolveDiskCache() {
  const value = process.env.TEST_DISK_CACHE ?? DEFAULT_DISK_CACHE;
  if (!/^(?:0|[1-9]\d*)(?:[KMGT])?$/i.test(value)) {
    throw new Error(`Invalid TEST_DISK_CACHE value "${value}". Use an aria2 size such as 1024M or 32M.`);
  }
  return value;
}

function resolveEnableMmap() {
  if (process.env.TEST_NO_MMAP === '1') return false;
  return process.env.TEST_ENABLE_MMAP === '1';
}

async function rpc(method, params = []) {
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${RPC_PORT}/jsonrpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'handoff-e2e',
        method,
        params: [`token:${SECRET}`, ...params]
      })
    });
  } catch (error) {
    throw new Error(`RPC ${method} transport failed: ${error.code || error.message}; aria2 exit=${aria2?.exitCode ?? 'running'}; signal=${aria2?.signalCode || 'none'}; stderr=${String(aria2?.stderrText || '').slice(-800)}`);
  }
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`RPC ${method} invalid JSON: status=${response.status}; bytes=${text.length}; body=${JSON.stringify(text.slice(0, 300))}; aria2 exit=${aria2?.exitCode ?? 'running'}; signal=${aria2?.signalCode || 'none'}; stderr=${String(aria2?.stderrText || '').slice(-800)}`);
  }
  if (data?.error) throw new Error(data.error.message);
  return data.result;
}

async function rpcReady() {
  try {
    await rpc('aria2.getVersion');
    return true;
  } catch {
    return false;
  }
}

async function findTask(url) {
  const [active, waiting, stopped] = await Promise.all([
    rpc('aria2.tellActive'),
    rpc('aria2.tellWaiting', [0, 100]),
    rpc('aria2.tellStopped', [0, 100])
  ]);
  return [...active, ...waiting, ...stopped].filter((task) =>
    (task.files || []).some((file) => (file.uris || []).some((item) => item.uri === url))
  );
}

function serveRange(req, res, body, name, status = 200) {
  const range = req.headers.range;
  let chunk = body;
  let code = status;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    chunk = body.subarray(start, end + 1);
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
  }
  headers['Content-Length'] = chunk.length;
  res.writeHead(code, headers);
  if (req.method !== 'HEAD') res.end(chunk);
  else res.end();
}

function serveSlowBrowser(req, res, body, name, { forcePartial = false, initialDelayMs = 0, metrics = null } = {}) {
  const range = req.headers.range;
  const etag = `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 24)}"`;
  const lastModified = 'Wed, 01 Jan 2025 00:00:00 GMT';
  let start = 0;
  let status = 200;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Accept-Ranges': 'bytes',
    'ETag': etag,
    'Last-Modified': lastModified,
    'Cache-Control': 'no-store'
  };
  const rangeUsable = Boolean(range);
  if (rangeUsable) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
      res.end();
      return;
    }
    start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    if (start >= body.length || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    headers['Content-Length'] = end - start + 1;
  } else {
    headers['Content-Length'] = body.length;
    if (forcePartial) {
      status = 206;
      headers['Content-Range'] = `bytes 0-${body.length - 1}/${body.length}`;
    }
  }
  res.writeHead(status, headers);
  if (range) {
    console.log('DEBUG slow range response', JSON.stringify({
      status,
      contentRange: headers['Content-Range'] || null,
      contentLength: headers['Content-Length']
    }));
  }
  if (req.method === 'HEAD') { res.end(); return; }
  const limit = rangeUsable ? start + Number(headers['Content-Length']) : body.length;
  if (metrics) {
    const afterBoost = metrics.boostRequestedAt > 0;
    const entry = {
      range: range || null,
      status,
      contentRange: headers['Content-Range'] || null,
      socketPort: req.socket.remotePort,
      afterBoost
    };
    metrics.requests.push(entry);
    const socket = req.socket;
    metrics.activeSockets.set(socket, (metrics.activeSockets.get(socket) || 0) + 1);
    const activeSocketCount = metrics.activeSockets.size;
    if (afterBoost) {
      metrics.maxConcurrentAfterBoost = Math.max(metrics.maxConcurrentAfterBoost, activeSocketCount);
    } else {
      metrics.maxConcurrentBeforeBoost = Math.max(metrics.maxConcurrentBeforeBoost, activeSocketCount);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remainingOnSocket = (metrics.activeSockets.get(socket) || 1) - 1;
      if (remainingOnSocket <= 0) metrics.activeSockets.delete(socket);
      else metrics.activeSockets.set(socket, remainingOnSocket);
    };
    res.once('finish', release);
    res.once('close', release);
  }
  let offset = start;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset >= limit) {
      res.end();
      return;
    }
    const chunk = body.subarray(offset, Math.min(offset + 32 * 1024, limit));
    offset += chunk.length;
    if (res.write(chunk)) setTimeout(tick, 20);
    else res.once('drain', () => setTimeout(tick, 20));
  };
  if (initialDelayMs > 0) setTimeout(tick, initialDelayMs);
  else tick();
}

const OK_BODY = Buffer.alloc(4 * 1024 * 1024, 0x4f);
const DROP_BODY = Buffer.alloc(8 * 1024 * 1024, 0x44);
const CRASH_BODY = Buffer.alloc(6 * 1024 * 1024, 0x43);
const BOOST_BODY = Buffer.alloc(24 * 1024 * 1024, 0x42);
const BOOST_METRICS = {
  requests: [],
  activeSockets: new Map(),
  maxConcurrentBeforeBoost: 0,
  maxConcurrentAfterBoost: 0,
  boostRequestedAt: 0
};
let dropAria2Requests = 0;
let crashAria2Requests = 0;
const LIMIT403_METRICS = { active: 0, maxActive: 0, rejected: 0, acceptedRanges: [] };

function serveConnectionLimited403(req, res) {
  const ua = String(req.headers['user-agent'] || '');
  if (!/aria2/i.test(ua)) {
    serveSlowBrowser(req, res, HTTP_BODY, 'fd-limit403.bin');
    return;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Accept-Ranges': 'bytes', 'Content-Length': HTTP_BODY.length });
    res.end();
    return;
  }
  const range = req.headers.range || '';
  let start = 0;
  let end = HTTP_BODY.length - 1;
  let status = 200;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) { res.writeHead(416, { 'Content-Range': 'bytes */' + HTTP_BODY.length }); res.end(); return; }
    start = Number(match[1]);
    if (match[2]) end = Math.min(Number(match[2]), HTTP_BODY.length - 1);
    if (start > end || start >= HTTP_BODY.length) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + HTTP_BODY.length }); res.end(); return;
    }
    status = 206;
  }
  if (LIMIT403_METRICS.active >= 2) {
    LIMIT403_METRICS.rejected += 1;
    res.writeHead(403, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  LIMIT403_METRICS.active += 1;
  LIMIT403_METRICS.maxActive = Math.max(LIMIT403_METRICS.maxActive, LIMIT403_METRICS.active);
  LIMIT403_METRICS.acceptedRanges.push(range || null);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    LIMIT403_METRICS.active = Math.max(0, LIMIT403_METRICS.active - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment; filename="fd-limit403.bin"',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Length': String(end - start + 1)
  };
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + HTTP_BODY.length;
  res.writeHead(status, headers);
  let offset = start;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset > end) { res.end(); return; }
    const chunk = HTTP_BODY.subarray(offset, Math.min(offset + 32 * 1024, end + 1));
    offset += chunk.length;
    if (res.write(chunk)) setTimeout(tick, 15);
    else res.once('drain', () => setTimeout(tick, 15));
  };
  tick();
}

// Nonuniform deterministic bytes detect misplaced or duplicated segments.
const HTTP_BODY = crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, 1), Buffer.alloc(16, 2))
  .update(Buffer.alloc(8 * 1024 * 1024));
let renewalExpired = false;
let renewalDenied = 0;
const renewalRanges = [];
const HTTP_CASES = new Map([
  ['http-ignore-range', { response: 200, rangeOnly: true }],
  ['http-wrong-range', { response: 206, rangeOnly: true }],
  ['http-416', { response: 416, rangeOnly: true }],
  ['http-403', { response: 403 }],
  ['http-429', { response: 429 }],
  ['http-503', { response: 503 }]
].map(([name, options]) => [name, { ...options, faults: [] }]));

function serveHttpCompatibility(req, res, ua, name, scenario) {
  const range = req.headers.range || '';
  const nonzeroRange = /^bytes=[1-9][0-9]*-/.test(range);
  const filename = 'fd-' + name + '.bin';
  if (!/aria2/i.test(ua) || (scenario.rangeOnly && !nonzeroRange)) {
    serveSlowBrowser(req, res, HTTP_BODY, filename);
    return;
  }
  if (req.method === 'GET') scenario.faults.push({ status: scenario.response, range });
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment; filename="' + filename + '"',
    'Cache-Control': 'no-store'
  };
  if (scenario.response === 200) {
    // Server ignores the requested offset and returns the entire entity.
    res.writeHead(200, { ...headers, 'Content-Length': HTTP_BODY.length });
    res.end(req.method === 'HEAD' ? undefined : HTTP_BODY);
  } else if (scenario.response === 206) {
    // Valid syntax, deliberately wrong starting offset.
    const body = HTTP_BODY.subarray(0, 65536);
    res.writeHead(206, { ...headers, 'Content-Length': body.length,
      'Content-Range': 'bytes 0-65535/' + HTTP_BODY.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  } else {
    if (scenario.response === 416) headers['Content-Range'] = 'bytes */' + HTTP_BODY.length;
    if ([429, 503].includes(scenario.response)) headers['Retry-After'] = '1';
    res.writeHead(scenario.response, { ...headers, 'Content-Length': 0 });
    res.end();
  }
}


function startServer() {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${HTTP_PORT}`);
    const ua = String(req.headers['user-agent'] || '');
    if (url.pathname === '/trigger') {
      const requested = url.searchParams.get('kind');
      const kind = ['drop', 'crash', 'limit403'].includes(requested) || HTTP_CASES.has(requested) ? requested : 'ok';
      const run = url.searchParams.get('run') || 'e2e';
      const href = kind === 'drop'
        ? `/drop.bin?run=${encodeURIComponent(run)}`
        : kind === 'crash'
          ? `/crash.bin?run=${encodeURIComponent(run)}`
          : kind === 'limit403'
            ? `/limit403.bin?run=${encodeURIComponent(run)}`
            : HTTP_CASES.has(kind)
            ? `/${kind}.bin?run=${encodeURIComponent(run)}`
            : `/ok.bin?run=${encodeURIComponent(run)}`;
      const body = Buffer.from(`<!doctype html><meta charset="utf-8"><title>trigger</title>
        <a id="dl" href="${href}" download>download ${kind}</a>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (url.pathname === '/ok.bin') {
      if (/aria2/i.test(ua)) serveRange(req, res, OK_BODY, 'fd-ok.bin');
      else serveSlowBrowser(req, res, OK_BODY, 'fd-ok.bin');
      return;
    }
    if (url.pathname === '/drop.bin') {
      if (/aria2/i.test(ua)) {
        dropAria2Requests += 1;
        if (dropAria2Requests === 1) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="fd-drop.bin"',
            'Content-Length': DROP_BODY.length,
            'Cache-Control': 'no-store'
          });
          res.write(DROP_BODY.subarray(0, 64 * 1024));
          setTimeout(() => res.destroy(), 2500);
          return;
        }
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('simulated mid-download HTTP failure');
        return;
      }
      serveSlowBrowser(req, res, DROP_BODY, 'fd-drop.bin');
      return;
    }
    if (url.pathname === '/crash.bin') {
      if (/aria2/i.test(ua)) {        crashAria2Requests += 1;
        if (crashAria2Requests === 1) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="fd-crash.bin"',
            'Content-Length': CRASH_BODY.length,
            'Cache-Control': 'no-store'
          });
          res.write(CRASH_BODY.subarray(0, 64 * 1024));
          setTimeout(() => res.destroy(), 2500);
          return;
        }
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('simulated crash failure');
        return;
      }
      serveSlowBrowser(req, res, CRASH_BODY, 'fd-crash.bin');
      return;
    }
    if (url.pathname === '/limit403.bin') {
      serveConnectionLimited403(req, res);
      return;
    }
    const httpCaseName = url.pathname.slice(1, -4);
    if (url.pathname.endsWith('.bin') && HTTP_CASES.has(httpCaseName)) {
      serveHttpCompatibility(req, res, ua, httpCaseName, HTTP_CASES.get(httpCaseName));
      return;
    }
    if (url.pathname === '/renewal.bin') {
      const ticket = url.searchParams.get('ticket');
      console.log('DEBUG renewal HTTP request', JSON.stringify({ ticket, method: req.method, range: req.headers.range || null, ua: /aria2/i.test(ua) ? 'aria2' : 'browser', expired: renewalExpired }));
      if (ticket === 'old' && renewalExpired) { renewalDenied++; res.writeHead(403).end(); return; }
      if (!['old','new'].includes(ticket)) { res.writeHead(404).end(); return; }
      if (ticket === 'new' && req.method === 'GET') renewalRanges.push(req.headers.range || '');
      res.once('finish', () => console.log('DEBUG renewal HTTP finish', JSON.stringify({ ticket, range: req.headers.range || null })));
      res.once('close', () => console.log('DEBUG renewal HTTP close', JSON.stringify({ ticket, range: req.headers.range || null, finished: res.writableFinished, headers: res.getHeaders() })));
      serveSlowBrowser(req, res, HTTP_BODY, 'fd-renewal.bin');
      return;
    }
    if (url.pathname === '/checksum.bin') {
      const run = url.searchParams.get('run');
      if (!['valid', 'wrong'].includes(run)) { res.writeHead(404).end(); return; }
      serveSlowBrowser(req, res, HTTP_BODY, 'fd-checksum-' + run + '.bin');
      return;
    }
    if (url.pathname === '/boost.bin') {
      const outputName = url.searchParams.get('run') === 'adaptive' ? 'fd-adaptive.bin' : 'fd-boost.bin';
      serveSlowBrowser(req, res, BOOST_BODY, outputName, { metrics: BOOST_METRICS });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(HTTP_PORT, '127.0.0.1', resolve);
  });
}

function buildExtension() {
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  const manifestPath = path.join(EXTENSION, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.name = 'FastDownloadHandoffE2E';
  manifest.version = '1.0.0.1';
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'downloads'])];
  delete manifest.optional_permissions;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

async function stopAria2ForRestart() {
  if (!aria2) return;
  try { await rpc('aria2.shutdown'); } catch {}
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (aria2.exitCode === null && aria2.signalCode === null) {
    try { spawnSync('taskkill', ['/PID', String(aria2.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  await waitFor(() => aria2.exitCode !== null || aria2.signalCode !== null, { timeout: 5000, label: 'old isolated aria2 exit' });
}

async function restartAria2ForFixture() {
  await stopAria2ForRestart();
  startAria2();
  await waitFor(rpcReady, { timeout: 20000, label: 'restarted isolated aria2 RPC' });
}

function startAria2() {
  const diskCache = resolveDiskCache();
  const enableMmap = resolveEnableMmap();
  fs.copyFileSync(ARIA2_SOURCE, ARIA2_BIN);
  fs.mkdirSync(TEST_DOWNLOADS, { recursive: true });
  fs.mkdirSync(BROWSER_DOWNLOADS, { recursive: true });
  fs.writeFileSync(SESSION, '', 'utf8');
  fs.writeFileSync(ARIA2_CONF, [
    'enable-rpc=true',
    'rpc-listen-all=false',
    'rpc-listen-port=' + RPC_PORT,
    'rpc-secret=' + SECRET,
    'dir=' + TEST_DOWNLOADS.replace(/\\/g, '/'),
    'input-file=' + SESSION.replace(/\\/g, '/'),
    'save-session=' + SESSION.replace(/\\/g, '/'),
    'save-session-interval=1',
    'force-save=false',
    'continue=true',
    'max-tries=1',
    'retry-wait=1',
    'timeout=10',
    'connect-timeout=5',
    'split=1',
    'max-connection-per-server=1',
    'min-split-size=1M',
    'auto-file-renaming=false',
    'allow-overwrite=true',
    'file-allocation=' + (process.env.TEST_FILE_ALLOC || 'none'),
    // The isolated fixture runs many large tasks back-to-back. aria2 1.37 can
    // retain write-cache accounting and abort at Piece.cc even when the cache
    // is large; the fixture restarts this process at the heavy scenario
    // boundaries below. This setting is test-only and does not change the
    // production configuration.
    'enable-mmap=' + (enableMmap ? 'true' : 'false'),
    'disk-cache=' + diskCache,
    'log=' + path.join(ROOT, 'aria2-error.log').replace(/\\/g, '/'),
    process.env.DEBUG_ARIA2 ? 'log-level=info' : 'log-level=error',
    process.env.DEBUG_ARIA2 ? 'console-log-level=info' : 'console-log-level=error'
  ].join('\n'), 'utf8');
  console.log('Isolated aria2 fixture parameters', JSON.stringify({
    'enable-mmap': enableMmap ? 'true' : 'false',
    'disk-cache': diskCache
  }));
  aria2 = spawn(ARIA2_BIN, [`--conf-path=${ARIA2_CONF}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  aria2.stderrText = '';
  aria2.stdoutText = '';
  aria2.stderr?.on('data', (chunk) => { aria2.stderrText += chunk.toString(); });
  aria2.stdout?.on('data', (chunk) => { aria2.stdoutText += chunk.toString(); });
  aria2.on('exit', (code, signal) => {
    aria2.exitCode = code;
    aria2.signalCode = signal;
    console.log('DEBUG isolated aria2 exit', JSON.stringify({ code, signal, stderr: aria2.stderrText.slice(-1200) }));
  });
}

async function setDownloadBehavior() {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for Edge DevTools endpoint`);
  const version = await response.json();
  browserCdp = await Cdp.connect(version.webSocketDebuggerUrl);
  await browserCdp.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: BROWSER_DOWNLOADS,
    eventsEnabled: true
  });
}

async function triggerDownload(page, kind, run = 'e2e') {
  try {
    await page.client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: BROWSER_DOWNLOADS
    });
  } catch {}
  await page.client.send('Page.navigate', { url: `http://127.0.0.1:${HTTP_PORT}/trigger?kind=${kind}&run=${encodeURIComponent(run)}` });
  await waitFor(async () => page.client.eval(`!!document.querySelector('#dl')`), { label: 'download link' });
  const box = await page.client.eval(`(() => {
    const r = document.querySelector('#dl').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await page.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await page.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await page.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

async function searchDownloads(urlPart) {
  return extensionPage.client.eval(`chrome.downloads.search({}).then(items => items.filter(i => i.url.includes(${JSON.stringify(urlPart)})))`);
}

async function pendingState() {
  return extensionPage.client.eval(`chrome.storage.local.get('autoInterceptPending').then(v => v.autoInterceptPending || {})`);
}

async function triggerRecovery() {
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:recover' })`);
}

async function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function setProfileDownloadDir() {
  try {
    const defaultDir = path.join(PROFILE, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    const prefPath = path.join(defaultDir, 'Preferences');
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8')); } catch {}
    prefs.download = {
      ...(prefs.download || {}),
      default_directory: BROWSER_DOWNLOADS,
      prompt_for_download: false,
      directory_upgrade: true
    };
    fs.writeFileSync(prefPath, JSON.stringify(prefs));
  } catch {}
}

async function relaunchBrowser() {
  setProfileDownloadDir();
  chrome = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-allow-origins=*',
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${CDP_PORT}`,
    `--disable-extensions-except=${EXTENSION}`,
    `--load-extension=${EXTENSION}`,
    '--window-size=1000,900',
    'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(5000)
      });
      return response.ok;
    } catch {
      return false;
    }
  }, { timeout: 20000, label: 'restarted Edge' });
  await setDownloadBehavior();
  extensionId = extensionIdFromTarget(await waitForExtensionWorker(CDP_PORT, 'FastDownloadHandoffE2E'));
  extensionPage = await openPage(CDP_PORT, `chrome-extension://${extensionId}/popup.html`);
  await waitFor(async () => extensionPage.client.eval('typeof chrome.storage?.local?.set === "function"'), { label: 'restarted extension storage' });
}

// A fresh TCP probe avoids stale HTTP keep-alive sockets after process death.
async function isCdpPortClosed() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: CDP_PORT });
    const finish = (closed) => { socket.destroy(); resolve(closed); };
    socket.once('connect', () => finish(false));
    socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => finish(false));
  });
}

async function closeBrowser(page) {
  // Simulate a crash, not Browser.close or closing the download's tab.
  // Those graceful operations can cancel an in-flight native download.
  if (!chrome) throw new Error('No isolated Edge process to terminate');
  const pid = chrome.pid;
  const killed = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    encoding: 'utf8', timeout: 10000, windowsHide: true
  });
  if (killed.error) throw killed.error;
  if (killed.status !== 0 && chrome.exitCode === null) {
    // Windows taskkill returns 128/255 when a child exited while the process
    // tree was being traversed, even though the browser tree was terminated.
    // Wait a bounded grace period for the CDP listener/process to close; only
    // fail if the endpoint is still reachable after that timeout.
    let gone = false;
    try {
      await waitFor(isCdpPortClosed, { timeout: 5000, interval: 100, label: 'CDP port close after taskkill' });
      gone = true;
    } catch {
      gone = await isCdpPortClosed().catch(() => false);
    }
    if (!gone) {
      throw new Error('Failed to terminate isolated Edge PID ' + pid + ': ' + killed.status);
    }
  }
  if (page) { try { page.client.close(); } catch {} }
  if (extensionPage) { try { extensionPage.client.close(); } catch {} extensionPage = null; }
  if (browserCdp) { try { browserCdp.close(); } catch {} browserCdp = null; }
  await waitFor(isCdpPortClosed, { timeout: 20000, label: 'closed Edge TCP endpoint' });
  chrome = null;
  await sleep(500);
}

async function setTrustedSha(buffer) {
  if (!extensionPage) throw new Error('extension page is not open');
  const digest = sha256Buffer(buffer);
  await extensionPage.client.eval('chrome.storage.local.set({autoInterceptExpectedSha256:' + JSON.stringify(digest) + '})');
  return digest;
}

async function scenarioRestartFailure() {
  await setTrustedSha(CRASH_BODY);
  const url = `http://127.0.0.1:${HTTP_PORT}/crash.bin?run=restart`;
  const page = await openPage(CDP_PORT, 'about:blank');
  await triggerDownload(page, 'crash', 'restart');
  await waitFor(async () => {
    const items = await searchDownloads('/crash.bin');
    return items.find((entry) => entry.state === 'in_progress' && entry.paused) || null;
  }, { timeout: 20000, label: 'crash browser paused' });
  await waitFor(async () => {
    const pending = await pendingState();
    return Object.values(pending).some((entry) => entry.stage === 'monitoring');
  }, { timeout: 30000, label: 'crash monitoring' });
  const initialCrashItem = (await searchDownloads('/crash.bin'))[0];
  record('E2E restart: initial DownloadItem state', Boolean(initialCrashItem), initialCrashItem ? `state=${initialCrashItem.state}, paused=${initialCrashItem.paused}, canResume=${initialCrashItem.canResume}, error=${initialCrashItem.error || 'none'}` : 'missing');
  await waitFor(async () => {
    const [task] = await findTask(url);
    return task?.status === 'error' ? task : null;
  }, { timeout: 45000, label: 'crash aria2 error' });

  await closeBrowser(page);
  await relaunchBrowser();
  const itemAfter = await waitFor(async () => {
    const items = await searchDownloads('/crash.bin');
    return items[0] || null;
  }, { timeout: 20000, label: 'crash item after restart' });
  record('E2E restart: DownloadItem found after browser restart', Boolean(itemAfter), itemAfter ? itemAfter.state : 'missing');
  if (!itemAfter.filename.startsWith(BROWSER_DOWNLOADS + path.sep)) {
    throw new Error('browser restart download escaped the temporary download directory; refusing to delete it');
  }

  if (itemAfter.state === 'interrupted') {
    record('E2E restart: interrupted item canResume observed', itemAfter.canResume === true, `canResume=${itemAfter.canResume}, error=${itemAfter.error || 'none'}`);
    await triggerRecovery();
  }
  await waitFor(async () => {
    const items = await searchDownloads('/crash.bin');
    return items.find((entry) => entry.state === 'in_progress' && entry.paused === false) || null;
  }, { timeout: 20000, label: 'crash resumed browser transfer' });
  record('E2E restart: browser resumed after aria2 failure', true, 'state=in_progress paused=false');
  await waitFor(async () => {
    const items = await searchDownloads('/crash.bin');
    return items.find((entry) => entry.state === 'complete') || null;
  }, { timeout: 45000, label: 'crash browser complete' });
  const browserFile = path.join(BROWSER_DOWNLOADS, 'fd-crash.bin');
  await waitFor(() => fs.existsSync(browserFile), { timeout: 20000, label: 'crash browser file' });
  assertSecureEqual(await sha256File(browserFile), sha256Buffer(CRASH_BODY), 'crash browser hash');
  await waitFor(async () => Object.keys(await pendingState()).length === 0, { timeout: 30000, label: 'crash pending clear' });
  record('E2E restart: browser recovery completed with matching SHA-256', true, 'hash matched');
}
async function scenarioFirstByteFailure() {
  await setTrustedSha(DROP_BODY);
  const url = `http://127.0.0.1:${HTTP_PORT}/drop.bin?run=e2e`;
  const page = await openPage(CDP_PORT, 'about:blank');
  await triggerDownload(page, 'drop');
  const item = await waitFor(async () => {
    const items = await searchDownloads('/drop.bin');
    return items.find((entry) => entry.state === 'in_progress') || null;
  }, { timeout: 20000, label: 'drop browser download' });
  await waitFor(async () => {
    const items = await searchDownloads('/drop.bin');
    return items.some((entry) => entry.paused) || null;
  }, { timeout: 20000, label: 'browser paused' });
  const task = await waitFor(async () => {
    const tasks = await findTask(url);
    return tasks.length === 1 ? tasks[0] : null;
  }, { timeout: 20000, label: 'drop aria2 task' });
  await waitFor(async () => {
    const pending = await pendingState();
    return Object.values(pending).some((entry) => entry.stage === 'monitoring');
  }, { timeout: 30000, label: 'monitoring state' });
  const failedTask = await waitFor(async () => {
    const [current] = await findTask(url);
    return current?.status === 'error' ? current : null;
  }, { timeout: 45000, label: 'aria2 drop failure' });
  record('Isolated E2E: aria2 fails after first byte', Boolean(failedTask?.status === 'error'), failedTask?.errorCode || '');

  await triggerRecovery();
  await waitFor(async () => {
    const items = await searchDownloads('/drop.bin');
    return items.find((entry) => entry.state === 'complete') || null;
  }, { timeout: 45000, label: 'browser restored download' });
  const browserFile = path.join(BROWSER_DOWNLOADS, 'fd-drop.bin');
  await waitFor(() => fs.existsSync(browserFile), { timeout: 20000, label: 'restored browser file' });
  assertSecureEqual(await sha256File(browserFile), sha256Buffer(DROP_BODY), 'drop browser hash');
  record('E2E: failed aria2 download restored browser copy', true, 'hash matched');
  closePage(page);
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function assertSecureEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: ${actual} != ${expected}`);
}

async function scenarioCdpTimeoutGuards() {
  const startedAt = Date.now();
  let waitForTimedOut = false;
  try {
    await waitFor(() => new Promise(() => {}), {
      timeout: 100,
      label: 'never-resolving predicate'
    });
  } catch (error) {
    waitForTimedOut = error.message.includes('Timed out waiting for never-resolving predicate');
  }
  assertSecureEqual(String(waitForTimedOut), 'true', 'waitFor bounds a never-resolving predicate');
  record('CDP helper: waitFor timeout applies to pending predicates', true, `${Date.now() - startedAt}ms`);

  const sockets = new Set();
  const fakeServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let handshake = '';
    const handleData = (chunk) => {
      handshake += chunk.toString('latin1');
      if (!handshake.includes('\r\n\r\n')) return;
      const key = /^sec-websocket-key:\s*(.+)$/im.exec(handshake)?.[1]?.trim();
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.off('data', handleData);
    };
    socket.on('data', handleData);
  });
  await new Promise((resolve, reject) => {
    fakeServer.once('error', reject);
    fakeServer.listen(0, '127.0.0.1', resolve);
  });

  let client;
  try {
    client = await Cdp.connect(`ws://127.0.0.1:${fakeServer.address().port}/devtools/browser/timeout-test`);
    let commandTimedOut = false;
    try {
      await client.send('Runtime.evaluate', {}, { timeout: 100 });
    } catch (error) {
      commandTimedOut = error.message.includes('CDP command Runtime.evaluate timed out after 100ms');
    }
    assertSecureEqual(String(commandTimedOut), 'true', 'CDP command timeout');

    const pending = client.send('Runtime.evaluate', {}, { timeout: 5000 });
    for (const socket of sockets) socket.destroy();
    let closeRejected = false;
    let closeError = 'pending command did not reject';
    try {
      await pending;
    } catch (error) {
      closeError = error.message;
      closeRejected = closeError.includes('CDP websocket closed') || closeError.includes('CDP websocket error');
    }
    if (!closeRejected) throw new Error(`pending CDP command did not reject on websocket disconnect: ${closeError}`);
  } finally {
    if (client) client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => fakeServer.close(resolve));
  }
  record('CDP helper: command timeout and socket-close handling', true,
    'silent peer timed out; disconnect rejected the pending command');
}

async function scenarioCompletion() {
  await setTrustedSha(OK_BODY);
  const url = `http://127.0.0.1:${HTTP_PORT}/ok.bin?run=e2e`;
  const page = await openPage(CDP_PORT, 'about:blank');
  await triggerDownload(page, 'ok');
  await waitFor(async () => {
    const items = await searchDownloads('/ok.bin');
    return items.find((entry) => entry.state === 'in_progress' && entry.paused) || null;
  }, { timeout: 20000, label: 'ok browser paused' });
  const task = await waitFor(async () => {
    const [current] = await findTask(url);
    return current || null;
  }, { timeout: 20000, label: 'ok aria2 task' });
  await waitFor(async () => {
    const [current] = await findTask(url);
    return current?.status === 'complete' ? current : null;
  }, { timeout: 30000, label: 'ok aria2 complete' });
  await triggerRecovery();
  await waitFor(async () => {
    const items = await searchDownloads('/ok.bin');
    return items.length === 0;
  }, { timeout: 20000, label: 'browser fallback cleared' });
  const file = path.join(TEST_DOWNLOADS, 'fd-ok.bin');
  await waitFor(() => fs.existsSync(file), { timeout: 10000, label: 'aria2 complete file' });
  assertSecureEqual(await sha256File(file), sha256Buffer(OK_BODY), 'ok aria2 hash');
  record('E2E: aria2 completion clears paused browser fallback', true, 'hash matched');
  closePage(page);
}

async function scenarioHttpCompatibility() {
  await setTrustedSha(HTTP_BODY);
  await extensionPage.client.eval('chrome.storage.local.set({ split: 2, maxConnectionPerServer: 2, minSplitSize: "1M" })');
  for (const [name, scenario] of HTTP_CASES) {
    const route = '/' + name + '.bin';
    const url = 'http://127.0.0.1:' + HTTP_PORT + route + '?run=compat';
    const page = await openPage(CDP_PORT, 'about:blank');
    try {
      await triggerDownload(page, name, 'compat');
      await waitFor(() => scenario.faults.length > 0,
        { timeout: 30000, label: name + ' fault actually delivered to aria2' });
      const outcome = await waitFor(async () => {
        await triggerRecovery();
        const [items, tasks, pending] = await Promise.all([
          searchDownloads(route), findTask(url), pendingState()
        ]);
        if (Object.keys(pending).length || tasks.some((task) => ['active', 'waiting', 'paused'].includes(task.status))) return null;
        const browser = items.find((item) => item.state === 'complete');
        const complete = tasks.find((task) => task.status === 'complete');
        if (browser && complete) throw new Error(name + ': both download owners report complete');
        if (browser) return { owner: 'browser', file: browser.filename };
        if (complete && items.length === 0) return {
          owner: 'aria2', file: path.join(TEST_DOWNLOADS, 'fd-' + name + '.bin'),
          completed: complete.completedLength, total: complete.totalLength
        };
        return null;
      }, { timeout: 50000, interval: 400, label: name + ' terminal safe outcome' });
      const expectedDir = outcome.owner === 'browser' ? BROWSER_DOWNLOADS : TEST_DOWNLOADS;
      const expectedFile = path.join(expectedDir, 'fd-' + name + '.bin');
      assertSecureEqual(path.resolve(outcome.file), path.resolve(expectedFile), name + ' isolated destination');
      assertSecureEqual(fs.statSync(expectedFile).size, HTTP_BODY.length, name + ' final length');
      assertSecureEqual(await sha256File(expectedFile), sha256Buffer(HTTP_BODY), name + ' SHA-256');
      if (outcome.owner === 'aria2') {
        assertSecureEqual(Number(outcome.completed), HTTP_BODY.length, name + ' aria2 completed length');
        assertSecureEqual(Number(outcome.total), HTTP_BODY.length, name + ' aria2 total length');
      }
      if (!scenario.rangeOnly) assertSecureEqual(outcome.owner, 'browser', name + ' persistent error fallback');
      record('E2E HTTP compatibility: ' + name, true,
        'fault=' + scenario.response + '; requests=' + scenario.faults.length
        + '; firstRange=' + (scenario.faults[0].range || 'none')
        + '; owner=' + outcome.owner + '; bytes=' + HTTP_BODY.length + '; SHA-256 matched; pending cleared');
    } finally {
      closePage(page);
    }
  }
}

async function scenarioConnectionLimit403() {
  LIMIT403_METRICS.active = 0;
  LIMIT403_METRICS.maxActive = 0;
  LIMIT403_METRICS.rejected = 0;
  LIMIT403_METRICS.acceptedRanges.length = 0;
  const url = 'http://127.0.0.1:' + HTTP_PORT + '/limit403.bin?run=limit403';
  const gid = await rpc('aria2.addUri', [[url], {
    dir: TEST_DOWNLOADS,
    out: 'fd-limit403.bin',
    split: '4',
    'max-connection-per-server': '4',
    'min-split-size': '1M'
  }]);
  const deadline = Date.now() + 45000;
  let terminal = null;
  let lastCompleted = -1;
  let lastProgressAt = Date.now();
  while (Date.now() < deadline) {
    const current = await rpc('aria2.tellStatus', [gid, [
      'status', 'completedLength', 'totalLength', 'connections', 'errorCode', 'errorMessage'
    ]]).catch(() => null);
    if (!current) break;
    if (['complete', 'error', 'removed'].includes(current.status)) { terminal = current; break; }
    const completed = Number(current.completedLength) || 0;
    if (completed !== lastCompleted) {
      lastCompleted = completed;
      lastProgressAt = Date.now();
    }
    if (Date.now() - lastProgressAt > 12000) {
      terminal = { ...current, status: 'stalled' };
      break;
    }
    await sleep(250);
  }
  const detail = 'acceptedMax=' + LIMIT403_METRICS.maxActive
    + '; rejected403=' + LIMIT403_METRICS.rejected
    + '; acceptedRanges=' + JSON.stringify(LIMIT403_METRICS.acceptedRanges)
    + '; status=' + (terminal?.status || 'missing')
    + '; completed=' + (terminal?.completedLength || '0')
    + '/' + (terminal?.totalLength || HTTP_BODY.length)
    + '; connections=' + (terminal?.connections || '0');
  try {
    if (!terminal) throw new Error('aria2 task disappeared while server was enforcing the connection limit: ' + detail);
    if (LIMIT403_METRICS.rejected < 1 || LIMIT403_METRICS.maxActive !== 2) {
      throw new Error('The test server did not enforce the intended two-connection limit: ' + detail);
    }
    if (terminal.status === 'complete') {
      const file = path.join(TEST_DOWNLOADS, 'fd-limit403.bin');
      await waitFor(() => fs.existsSync(file), { timeout: 10000, label: 'limit403 aria2 output' });
      assertSecureEqual(await sha256File(file), sha256Buffer(HTTP_BODY), 'limit403 aria2 hash');
      record('E2E connection limit: aria2 recovers refused 403 ranges without corruption', true, detail + '; SHA-256 matched');
    } else if (terminal.status === 'error') {
      const file = path.join(TEST_DOWNLOADS, 'fd-limit403.bin');
      const exists = fs.existsSync(file);
      const size = exists ? fs.statSync(file).size : 0;
      if (size === HTTP_BODY.length && await sha256File(file) === sha256Buffer(HTTP_BODY)) {
        throw new Error('aria2 reported error even though the complete resource was written: ' + detail);
      }
      record('E2E connection limit: aria2 exposes 403 failure without false completion', true,
        detail + '; partial data retained=' + exists + '; bytes=' + size);
    } else {
      throw new Error('aria2 stalled after the server refused extra connections: ' + detail);
    }
  } finally {
    await rpc('aria2.forceRemove', [gid]).catch(() => {});
    await rpc('aria2.removeDownloadResult', [gid]).catch(() => {});
  }
}

async function scenarioAdaptiveConnections() {
  await setTrustedSha(BOOST_BODY);
  BOOST_METRICS.requests.length = 0;
  BOOST_METRICS.activeSockets.clear();
  BOOST_METRICS.maxConcurrentBeforeBoost = 0;
  BOOST_METRICS.maxConcurrentAfterBoost = 0;
  BOOST_METRICS.boostRequestedAt = 0;
  const url = 'http://127.0.0.1:' + HTTP_PORT + '/boost.bin?run=adaptive';
  await extensionPage.client.eval('chrome.storage.local.set({ split: 2, maxConnectionPerServer: 2, adaptiveConnections: true, minSplitSize: "1M" })');
  const oldPopup = extensionPage;
  try { oldPopup.client.close(); } catch {}
  await closeTarget(CDP_PORT, oldPopup.target.id).catch(() => {});
  extensionPage = await openPage(CDP_PORT, 'chrome-extension://' + extensionId + '/popup.html');
  await waitFor(async () => extensionPage.client.eval(`document.readyState === 'complete' && Boolean(document.querySelector('#urlInput')) && chrome.storage.local.get('adaptiveConnections').then(v => v.adaptiveConnections === true)`), {
    timeout: 15000,
    label: 'adaptive popup loaded saved settings'
  });
  await sleep(1000);

  const urlLiteral = JSON.stringify(url);
  await extensionPage.client.eval(`(() => {
    const input = document.querySelector('#urlInput');
    input.value = ${urlLiteral};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#addButton').click();
    return true;
  })()`);

  const task = await waitFor(async () => {
    const tasks = await findTask(url);
    return tasks.find((item) => item.status === 'active') || null;
  }, { timeout: 20000, label: 'adaptive download task active' });
  await waitFor(async () => {
    const stored = await extensionPage.client.eval(`chrome.storage.local.get('adaptiveTasks').then(v => v.adaptiveTasks || {})`);
    return Boolean(stored[task.gid]);
  }, { timeout: 10000, label: 'adaptive task registered by GID' });
  const adaptiveAlarm = await extensionPage.client.eval("chrome.alarms.get('fastdownload-adaptive')");
  assertSecureEqual(String(adaptiveAlarm?.periodInMinutes), '0.5', 'adaptive background alarm period');

  const before = await waitFor(async () => {
    const current = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'connections']]);
    return Number(current.completedLength) >= 1024 * 1024
      && Number(current.connections) === 1
      && BOOST_METRICS.maxConcurrentBeforeBoost === 1
      ? current
      : null;
  }, { timeout: 20000, label: 'adaptive starts with one actual TCP connection' });
  record('E2E adaptive: new task starts at one connection', true,
    'aria2 connections=' + before.connections + '; server-observed TCP sockets=' + BOOST_METRICS.maxConcurrentBeforeBoost);

  const firstTick = await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:test-adaptive-tick' })`);
  if (!firstTick?.ok || firstTick.changed < 1) throw new Error('Adaptive controller did not apply its first connection probe');
  const afterIncrease = await waitFor(async () => {
    const current = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'connections']]);
    return Number(current.connections) >= 2 && BOOST_METRICS.maxConcurrentBeforeBoost >= 2 ? current : null;
  }, { timeout: 15000, label: 'adaptive probe creates two real HTTP connections' });

  await sleep(2000);
  const secondTick = await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:test-adaptive-tick' })`);
  if (!secondTick?.ok) throw new Error('Adaptive controller could not evaluate the throughput probe');
  const accepted = await waitFor(async () => {
    const stored = await extensionPage.client.eval(`chrome.storage.local.get('adaptiveTasks').then(v => v.adaptiveTasks || {})`);
    const state = stored[task.gid];
    return state && state.currentConnections === 2 && !state.probe ? state : null;
  }, { timeout: 10000, label: 'adaptive controller accepts measured throughput gain' });
  record('E2E adaptive: throughput probe keeps two connections', true,
    'server-observed TCP sockets=' + BOOST_METRICS.maxConcurrentBeforeBoost
    + '; bestSpeed=' + Math.round(accepted.bestSpeed) + ' bytes/s');

  const completed = await waitFor(async () => {
    const current = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'totalLength']]);
    return current.status === 'complete' ? current : null;
  }, { timeout: 60000, label: 'adaptive download completes' });
  const file = path.join(TEST_DOWNLOADS, 'fd-adaptive.bin');
  await waitFor(() => fs.existsSync(file), { timeout: 10000, label: 'adaptive output file' });
  assertSecureEqual(await sha256File(file), sha256Buffer(BOOST_BODY), 'adaptive download hash');
  record('E2E adaptive: 24 MiB file completes with matching SHA-256', true,
    completed.completedLength + '/' + completed.totalLength + ' bytes');
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:test-adaptive-tick' })`);
  await waitFor(async () => {
    const stored = await extensionPage.client.eval(`chrome.storage.local.get('adaptiveTasks').then(v => v.adaptiveTasks || {})`);
    return !stored[task.gid];
  }, { timeout: 10000, label: 'completed adaptive task removed from controller state' });
  const clearedAlarm = await extensionPage.client.eval("chrome.alarms.get('fastdownload-adaptive')");
  assertSecureEqual(String(clearedAlarm), 'undefined', 'adaptive alarm cleared when no tasks remain');
  record('E2E adaptive: completed task state and alarm cleaned', true, 'GID state removed; alarm cleared');
}

async function scenarioDynamicBoost() {
  await setTrustedSha(BOOST_BODY);
  BOOST_METRICS.requests.length = 0;
  BOOST_METRICS.activeSockets.clear();
  BOOST_METRICS.maxConcurrentBeforeBoost = 0;
  BOOST_METRICS.maxConcurrentAfterBoost = 0;
  BOOST_METRICS.boostRequestedAt = 0;
  const url = `http://127.0.0.1:${HTTP_PORT}/boost.bin?run=boost`;
  await extensionPage.client.eval(`chrome.storage.local.set({ split: 2, maxConnectionPerServer: 2, adaptiveConnections: false })`);
  await extensionPage.client.send('Page.reload');
  await waitFor(async () => {
    const text = await extensionPage.client.eval("document.querySelector('#statusText')?.textContent || ''");
    return text.includes('在线');
  }, { timeout: 15000, label: 'popup reloaded with two-connection settings' });

  const urlLiteral = JSON.stringify(url);
  await extensionPage.client.eval(`(() => {
    const input = document.querySelector('#urlInput');
    input.value = ${urlLiteral};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#addButton').click();
    return true;
  })()`);

  const task = await waitFor(async () => {
    const tasks = await findTask(url);
    return tasks.find((item) => item.status === 'active') || null;
  }, { timeout: 20000, label: 'dynamic boost task active' });
  const before = await waitFor(async () => {
    const current = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'connections']]);
    return Number(current.completedLength) >= 1024 * 1024
      && BOOST_METRICS.maxConcurrentBeforeBoost >= 2
      ? current
      : null;
  }, { timeout: 20000, label: 'dynamic boost pre-change progress and two live HTTP connections' });
  assertSecureEqual(String(BOOST_METRICS.maxConcurrentBeforeBoost), '2', 'pre-boost observed HTTP concurrency');
  assertSecureEqual(String(before.connections), '2', 'pre-boost aria2-reported connection count');
  const preBoostRangeRequests = BOOST_METRICS.requests.filter((request) => !request.afterBoost && request.range);
  if (!preBoostRangeRequests.length || preBoostRangeRequests.some((request) => request.status !== 206)) {
    throw new Error('No valid HTTP 206 Range request was observed before boost');
  }

  const buttonVisible = await waitFor(async () => extensionPage.client.eval(`(() => {
    const card = [...document.querySelectorAll('.task')].find((item) =>
      item.querySelector('.task-name')?.textContent.includes('fd-boost.bin')
    );
    return Boolean(card?.querySelector('[data-action="boost"]'));
  })()`), { timeout: 15000, label: 'dynamic boost action visible' });
  if (!buttonVisible) throw new Error('动态加速按钮未显示');

  BOOST_METRICS.boostRequestedAt = Date.now();
  BOOST_METRICS.maxConcurrentAfterBoost = Math.max(
    BOOST_METRICS.maxConcurrentAfterBoost,
    BOOST_METRICS.activeSockets.size
  );
  await extensionPage.client.eval(`(() => {
    window.confirm = () => true;
    const card = [...document.querySelectorAll('.task')].find((item) =>
      item.querySelector('.task-name')?.textContent.includes('fd-boost.bin')
    );
    card.querySelector('[data-action="boost"]').click();
    return true;
  })()`);
  await waitFor(async () => {
    const message = await extensionPage.client.eval("document.querySelector('#message')?.textContent || ''");
    return message.includes('连接数已提升至 6');
  }, { timeout: 15000, label: 'dynamic boost UI confirmation' });

  const observedConcurrency = await waitFor(async () => {
    const postBoostRanges = BOOST_METRICS.requests.filter((request) => request.afterBoost && request.range);
    return BOOST_METRICS.maxConcurrentAfterBoost >= 6 && postBoostRanges.length >= 4
      ? { maxConcurrent: BOOST_METRICS.maxConcurrentAfterBoost, postBoostRangeCount: postBoostRanges.length }
      : null;
  }, { timeout: 30000, label: 'server observes six simultaneous HTTP connections after dynamic boost' });

  const options = await rpc('aria2.getOption', [task.gid]);
  const after = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'connections']]);
  assertSecureEqual(String(options.split), '6', 'dynamic boost split');
  assertSecureEqual(String(options['max-connection-per-server']), '6', 'dynamic boost per-server limit');
  if (Number(after.completedLength) < Number(before.completedLength)) {
    throw new Error('动态扩容后下载进度发生回退');
  }
  record('E2E dynamic boost: popup changes split from 2 to 6', true, 'aria2 options verified; progress preserved');
  assertSecureEqual(String(observedConcurrency.maxConcurrent), '6', 'post-boost observed HTTP concurrency');
  const postBoostRangeRequests = BOOST_METRICS.requests.filter((request) => request.afterBoost && request.range);
  for (const request of postBoostRangeRequests) {
    const requested = /^bytes=(\d+)-(\d*)$/.exec(request.range);
    const actual = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(request.contentRange || '');
    if (
      request.status !== 206
      || !requested
      || !actual
      || Number(actual[1]) !== Number(requested[1])
      || (requested[2] && Number(actual[2]) !== Number(requested[2]))
      || Number(actual[3]) !== BOOST_BODY.length
    ) {
      throw new Error('Dynamic boost received an invalid HTTP Range response: ' + JSON.stringify(request));
    }
  }
  record(
    'E2E dynamic boost: actual HTTP concurrency increases from 2 to 6',
    true,
    'server-observed active TCP sockets=' + BOOST_METRICS.maxConcurrentBeforeBoost + '->' + observedConcurrency.maxConcurrent + '; new HTTP 206 Range requests=' + observedConcurrency.postBoostRangeCount
  );
  record(
    'E2E dynamic boost: post-boost Content-Range offsets and total size verified',
    true,
    postBoostRangeRequests.length + ' HTTP 206 responses validated against requested byte ranges and ' + BOOST_BODY.length + '-byte resource'
  );

  const completed = await waitFor(async () => {
    const current = await rpc('aria2.tellStatus', [task.gid, ['status', 'completedLength', 'totalLength']]);
    return current.status === 'complete' ? current : null;
  }, { timeout: 60000, label: 'dynamic boost task complete' });
  const file = path.join(TEST_DOWNLOADS, 'fd-boost.bin');
  await waitFor(() => fs.existsSync(file), { timeout: 10000, label: 'dynamic boost output file' });
  assertSecureEqual(await sha256File(file), sha256Buffer(BOOST_BODY), 'dynamic boost file hash');
  record('E2E dynamic boost: 24 MiB task completes with matching SHA-256', true,
    `${completed.completedLength}/${completed.totalLength} bytes`);
}

function closePage(page) {
  try { page.client.close(); } catch {}
  closeTarget(CDP_PORT, page.target.id).catch(() => {});
}

async function scenarioChecksumPopup() {
  await extensionPage.client.eval('chrome.storage.local.set({ split: 2, maxConnectionPerServer: 2, adaptiveConnections: false, minSplitSize: "1M" })');
  const oldPopup = extensionPage;
  try { oldPopup.client.close(); } catch {}
  await closeTarget(CDP_PORT, oldPopup.target.id).catch(() => {});
  extensionPage = await openPage(CDP_PORT, 'chrome-extension://' + extensionId + '/popup.html');
  await waitFor(async () => extensionPage.client.eval('document.readyState === "complete" && Boolean(document.querySelector("#checksumInput")) && document.querySelector("#statusPill").classList.contains("is-online")'), {
    timeout: 15000, label: 'checksum popup ready'
  });
  const base = 'http://127.0.0.1:' + HTTP_PORT + '/checksum.bin?run=';
  const submit = async (urls, digest) => extensionPage.client.eval(
    '(() => { const input = document.querySelector("#urlInput"); input.value = '
    + JSON.stringify(urls) + '; input.dispatchEvent(new Event("input", { bubbles: true })); '
    + 'document.querySelector("#checksumInput").value = ' + JSON.stringify(digest)
    + '; document.querySelector("#addButton").click(); return true; })()');
  const digest = sha256Buffer(HTTP_BODY);
  await submit(base + 'valid', 'not-a-digest');
  if (!(await extensionPage.client.eval('document.querySelector("#message").textContent.includes("SHA-256")'))) throw new Error('Invalid digest not rejected by popup');
  assertSecureEqual((await findTask(base + 'valid')).length, 0, 'invalid digest task count');
  await submit(base + 'valid' + '\n' + base + 'wrong', digest);
  if (!(await extensionPage.client.eval('document.querySelector("#message").textContent.includes("SHA-256")'))) throw new Error('Digest batch not rejected');
  assertSecureEqual((await findTask(base + 'valid')).length + (await findTask(base + 'wrong')).length, 0, 'batch digest task count');
  record('E2E checksum popup: malformed and batch checksums rejected', true, 'no aria2 tasks created');
  for (const run of ['valid', 'wrong']) {
    const expected = run === 'valid' ? digest.toUpperCase() : '0'.repeat(64);
    await submit(base + run, expected);
    const finished = await waitFor(async () => {
      const [current] = await findTask(base + run);
      return current && ['complete', 'error', 'removed'].includes(current.status) ? current : null;
    }, { timeout: 30000, label: 'checksum popup ' + run + ' terminal state' });
    if (run === 'valid') {
      assertSecureEqual(finished.status, 'complete', 'valid checksum status');
      const file = path.join(TEST_DOWNLOADS, 'fd-checksum-valid.bin');
      assertSecureEqual(await sha256File(file), digest, 'valid checksum hash');
    } else {
      assertSecureEqual(finished.status, 'error', 'wrong checksum status');
      assertSecureEqual(String(finished.errorCode), '32', 'checksum error code');
    }
    await waitFor(async () => extensionPage.client.eval('document.querySelector("#checksumInput").value === ""'), { label: 'checksum input cleared after submission' });
    record('E2E checksum popup: ' + run, true, 'status=' + finished.status + '; errorCode=' + (finished.errorCode || '0'));
  }
}

async function scenarioRenewalPopup() {
  await setTrustedSha(HTTP_BODY);
  await extensionPage.client.eval('chrome.storage.local.set({ split: 1, maxConnectionPerServer: 1, adaptiveConnections: false, minSplitSize: "1M" })');
  const oldPopup = extensionPage;
  try { oldPopup.client.close(); } catch {}
  await closeTarget(CDP_PORT, oldPopup.target.id).catch(() => {});
  extensionPage = await openPage(CDP_PORT, 'chrome-extension://' + extensionId + '/popup.html');
  await waitFor(async () => extensionPage.client.eval('document.readyState === "complete" && document.querySelector("#statusPill").classList.contains("is-online")'), { label: 'renewal popup ready' });
  const base = 'http://127.0.0.1:' + HTTP_PORT + '/renewal.bin?ticket=';
  const oldUrl = base + 'old', newUrl = base + 'new';
  const digest = sha256Buffer(HTTP_BODY);
  const gid = await rpc('aria2.addUri', [[oldUrl], {
    dir: TEST_DOWNLOADS,
    out: 'fd-renewal.bin',
    split: '1',
    'max-connection-per-server': '1',
    'min-split-size': '1M',
    checksum: 'sha-256=' + digest
  }]);
  await waitFor(async () => {
    const [t] = await findTask(oldUrl);
    return t?.status === 'active' && Number(t.completedLength) >= 1048576 ? t : null;
  }, { timeout: 20000, label: 'renewal partial data' });
  async function clickAction(action) {
    const selector = 'button[data-gid="' + gid + '"][data-action="' + action + '"]';
    await waitFor(async () => extensionPage.client.eval('Boolean(document.querySelector(' + JSON.stringify(selector) + '))'), { label: 'task action ' + action });
    await extensionPage.client.eval('document.querySelector(' + JSON.stringify(selector) + ').click()');
  }
  const status = () => rpc('aria2.tellStatus',[gid]);
  await clickAction('pause');
  const before = await waitFor(async () => {
    const t = await status(); return t.status === 'paused' ? t : null;
  }, { label: 'renewal task paused' });
  renewalExpired = true;
  await clickAction('renew-link');
  await waitFor(async () => extensionPage.client.eval('document.querySelector("#renewalDialog").open'), { label: 'renewal dialog open' });
  await extensionPage.client.eval('document.querySelector("#renewalInput").value = "https://example.invalid/wrong?ticket=new"; document.querySelector("#renewalSubmit").click()');
  await waitFor(async () => extensionPage.client.eval('document.querySelector("#renewalError").textContent.length > 0 && !document.querySelector("#renewalSubmit").disabled'), { label: 'cross-origin renewal rejected' });
  const unchanged = await rpc('aria2.getFiles',[gid]);
  assertSecureEqual(unchanged[0].uris.every(u=>u.uri===oldUrl),true,'invalid update leaves original links');
  record('E2E renewal popup: cross-origin replacement rejected',true,'original task unchanged');
  await extensionPage.client.eval('document.querySelector("#renewalInput").value = ' + JSON.stringify(newUrl) + '; document.querySelector("#renewalSubmit").click()');
  await waitFor(async () => extensionPage.client.eval('!document.querySelector("#renewalDialog").open'), { timeout: 15000, label: 'verified renewal closes dialog' });
  const after = await status();
  assertSecureEqual(after.status,'paused','renewed task remains paused');
  assertSecureEqual(after.gid,gid,'renewal retains GID');
  assertSecureEqual(Number(after.completedLength)>=Number(before.completedLength),true,'renewal retains partial data');
  const files = await rpc('aria2.getFiles',[gid]);
  assertSecureEqual(files[0].uris.every(u=>u.uri===newUrl),true,'all URIs renewed');
  if (!process.env.RENEWAL_NO_SHA) assertSecureEqual((await rpc('aria2.getOption',[gid])).checksum,'sha-256='+digest,'checksum preserved');
  record('E2E renewal popup: same GID and partial bytes retained',true,after.completedLength+' bytes; still paused');
  await clickAction('unpause');
  let done;
  try {
    done=await waitFor(async()=>{ const t=await status(); return t.status==='complete'?t:null; },{timeout:30000,label:'renewed download complete'});
  } catch (error) {
    const debugTask = await status().catch((e) => ({ error: e.message }));
    const debugOptions = await rpc('aria2.getOption',[gid]).catch((e) => ({ error: e.message }));
    const debugFiles = await rpc('aria2.getFiles',[gid]).catch((e) => ({ error: e.message }));
    console.log('DEBUG renewal status', JSON.stringify(debugTask));
    console.log('DEBUG renewal options', JSON.stringify({ status: debugOptions.status, checksum: debugOptions.checksum, split: debugOptions.split, dir: debugOptions.dir }));
    console.log('DEBUG renewal files', JSON.stringify(debugFiles));
    console.log('DEBUG renewal server', JSON.stringify({ ranges: renewalRanges, denied: renewalDenied, expired: renewalExpired }));
    console.log('DEBUG aria2 stderr', String(aria2?.stderrText || '').slice(-6000));
    try { const logText = fs.readFileSync(path.join(ROOT, 'aria2-error.log'), 'utf8'); console.log('DEBUG aria2 error lines', logText.split(/\r?\n/).filter((line) => /ERROR|Exception|Invalid|No URI|CUID#.*(?:Download|abort)|errorCode|range header/i.test(line)).slice(-120).join('\n')); } catch (e) { console.log('DEBUG aria2 log unreadable', e.code); }
    throw error;
  }
  assertSecureEqual(await sha256File(path.join(TEST_DOWNLOADS,'fd-renewal.bin')),digest,'renewed file checksum');
  assertSecureEqual(renewalRanges.some(range=>/^bytes=[1-9][0-9]*-/.test(range)),true,'real nonzero Range request');
  assertSecureEqual(renewalDenied,0,'no expired URL retried');
  record('E2E renewal popup: verified resume completed',true,done.completedLength+'/'+done.totalLength+' bytes; SHA-256 matched');
}

async function main() {
  await scenarioCdpTimeoutGuards();
  if (!fs.existsSync(EDGE)) throw new Error(`Edge not found: ${EDGE}`);
  if (!fs.existsSync(ARIA2_SOURCE)) throw new Error(`aria2c.exe not found: ${ARIA2_SOURCE}`);
  buildExtension();
  startAria2();
  await waitFor(rpcReady, { timeout: 20000, label: 'isolated aria2 RPC' });
  await startServer();
  chrome = await launchChrome({ chrome: EDGE, extension: EXTENSION, profile: PROFILE, port: CDP_PORT });
  await setDownloadBehavior();
  const worker = await waitForExtensionWorker(CDP_PORT, 'FastDownloadHandoffE2E');
  extensionId = extensionIdFromTarget(worker);
  extensionPage = await openPage(CDP_PORT, `chrome-extension://${extensionId}/popup.html`);
  await waitFor(async () => extensionPage.client.eval('typeof chrome.storage?.local?.set === "function"'), { label: 'extension storage' });
  await extensionPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    rpcUrl: `http://127.0.0.1:${RPC_PORT}/jsonrpc`,
    rpcSecret: SECRET,
    downloadDir: TEST_DOWNLOADS,
    split: 1,
    maxConnectionPerServer: 1,
    minSplitSize: '1M',
    autoIntercept: true
  })})`);
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:refresh-permissions' })`);
  await sleep(1000);
  record('Isolated E2E extension loads', true, extensionId);
  record('Isolated aria2 instance RPC online', await rpcReady(), `port ${RPC_PORT}`);

  if (process.env.ONLY_RENEWAL) { await scenarioRenewalPopup(); return; }
  if (process.env.ONLY_CHECKSUM) { await scenarioChecksumPopup(); return; }
  if (process.env.ONLY_LIMIT403) { await scenarioConnectionLimit403(); return; }
  if (process.env.ONLY_ADAPTIVE) { await scenarioAdaptiveConnections(); return; }
  await scenarioFirstByteFailure();
  if (!process.env.SKIP_RESTART) await scenarioRestartFailure();
  await scenarioCompletion();
  await scenarioHttpCompatibility();
  await scenarioConnectionLimit403();
  await scenarioAdaptiveConnections();
  await scenarioDynamicBoost();
  // aria2 1.37 on Windows can retain write-cache accounting across many
  // sequential E2E tasks and abort at Piece.cc even with a large cache.
  // Restart only the isolated fixture before renewal; production is untouched.
  await restartAria2ForFixture();
  await scenarioChecksumPopup();
  await restartAria2ForFixture();
  await scenarioRenewalPopup();
}

try {
  await main();
} catch (error) {
  record('Isolated E2E run', false, redactText(error.message));
  console.log('DEBUG aria2 lifecycle', JSON.stringify({ pid: aria2?.pid || null, exitCode: aria2?.exitCode ?? null, signalCode: aria2?.signalCode ?? null, stderr: String(aria2?.stderrText || '').slice(-1600) }));
  if (extensionPage) {
    const items = await searchDownloads('').catch(() => []);
    console.log('DEBUG downloads', JSON.stringify(items.map((item) => ({
      state: item.state,
      paused: item.paused,
      filename: item.filename
    }))));
    console.log('DEBUG pending', JSON.stringify(await pendingState().catch(() => ({}))));
    console.log('DEBUG lastAuto', JSON.stringify(
      await extensionPage.client.eval(`chrome.storage.local.get('lastAutoIntercept').then(v => v.lastAutoIntercept || null)`).catch(() => null)
    ));
    try {
      const tasks = await findTask(`http://127.0.0.1:${HTTP_PORT}/drop.bin?run=e2e`);
      console.log('DEBUG aria2', JSON.stringify(tasks.map((task) => ({ status: task.status, completed: task.completedLength, total: task.totalLength }))));
    } catch {}
  }
} finally {
  try { if (await rpcReady()) await rpc('aria2.shutdown'); } catch {}
  if (aria2) {
    try {
      spawnSync('taskkill', ['/PID', String(aria2.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10000
      });
    } catch {}
  }
  if (browserCdp) browserCdp.close();
  if (extensionPage) {
    try { extensionPage.client.close(); } catch {}
  }
  if (chrome) {
    try {
      spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 10000
      });
    } catch {}
  }
  if (server) {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await Promise.race([closed, sleep(3000)]);
  }
  await sleep(1500);
  try {
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    record('Temporary E2E directory cleanup', false, error.code || error.message);
  }
  const failed = results.filter((result) => !result.ok);
  console.log('');
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
