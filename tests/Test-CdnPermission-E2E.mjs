// Phase 13.2.2: real Edge regression for cross-origin CDN redirects when the
// final CDN origin is NOT covered by the extension's host permissions.
//
// The test extension keeps production's loopback-only static host permissions
// plus test-only HTTPS access to 127.0.0.1 (origin A). Origin B uses
// https://localhost:<port> and intentionally sends no CORS headers, matching
// Civitai's 307 -> Cloudflare R2 redirect behavior. The test verifies:
// 1) missing CDN permission is detected via the extension's own redirect
//    observation and reported accurately without submitting aria2;
// 2) browser-native fallback still completes the download;
// 3) auto-intercept falls back to the browser download and records a redacted
//    CDN warning without any `redactText is not defined` exception;
// 4) tokens/cookies never reach the CDN and signed URL query markers never
//    enter errors, status, history, or popup UI.
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  Cdp,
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
const ARIA2_BIN = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-cdn-perm-e2e-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const BROWSER_DOWNLOADS = path.join(ROOT, 'browser-downloads');
const TEST_DIR = path.join(ROOT, 'downloads');
const ARIA2_CONF = path.join(ROOT, 'aria2.conf');
const CDP_PORT = 9543;
const SECRET = crypto.randomBytes(32).toString('hex');
const TOKEN = 'fd-e2e-cdn-token-DO-NOT-LEAK-7c91fa';
const SIGNED_MANUAL = 'fd-cdn-manual-DO-NOT-LEAK-51b0e2';
const SIGNED_AUTO = 'fd-cdn-auto-DO-NOT-LEAK-90d3c1';
const results = [];
const targets = [];
let browser = null;
let browserCdp = null;
let aria2 = null;
let aria2Stderr = '';
let rpcPort = 0;
let extensionId = '';
let worker = null;
let workerClient = null;
let serverA = null;
let serverB = null;
let originA = '';
let originB = '';
let extensionPage = null;
let popupPage = null;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' - ' + detail : ''}`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeTlsFixture() {
  const openssl = fs.existsSync('D:\\Git\\usr\\bin\\openssl.exe') ? 'D:\\Git\\usr\\bin\\openssl.exe' : 'openssl';
  const keyPath = path.join(ROOT, 'fixture-key.pem');
  const certPath = path.join(ROOT, 'fixture-cert.pem');
  const result = spawnSync(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'
  ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (result.status !== 0 || !fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    throw new Error('Unable to generate TLS fixture certificate: ' + String(result.stderr || result.error || '').slice(0, 300));
  }
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

const files = {
  manual: { name: 'fd-p1322-cdn-manual.bin', data: crypto.randomBytes(512 * 1024) },
  auto: { name: 'fd-p1322-cdn-auto.bin', data: crypto.randomBytes(768 * 1024) }
};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const serverLog = { A: [], B: [] };
function resetLogs() {
  serverLog.A.length = 0;
  serverLog.B.length = 0;
}

function sanitizeHeaderPresence(req) {
  return {
    path: new URL(req.url, 'http://127.0.0.1').pathname,
    auth: Boolean(req.headers.authorization),
    cookie: Boolean(req.headers.cookie),
    range: req.headers.range || null,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 120)
  };
}

function serveBuffer(req, res, buffer, filename, { slow = false } = {}) {
  const range = req.headers.range;
  let start = 0;
  let end = buffer.length - 1;
  let status = 200;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${buffer.length}` });
      res.end();
      return;
    }
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1;
    if (start > end || start >= buffer.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${buffer.length}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${buffer.length}`;
  }
  const chunk = buffer.subarray(start, end + 1);
  headers['Content-Length'] = chunk.length;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  if (!slow || chunk.length <= 1) {
    res.end(chunk);
    return;
  }
  let offset = 0;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset >= chunk.length) {
      res.end();
      return;
    }
    const part = chunk.subarray(offset, Math.min(offset + 16384, chunk.length));
    offset += part.length;
    if (res.write(part)) setTimeout(tick, 35);
    else res.once('drain', () => setTimeout(tick, 35));
  };
  tick();
}

function startServers(tlsOptions) {
  return new Promise((resolve, reject) => {
    serverA = https.createServer(tlsOptions, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      serverLog.A.push({ ...sanitizeHeaderPresence(req), query: Boolean(url.search) });
      if (pathname === '/api/cdn-manual.bin') {
        res.writeHead(307, {
          Location: `${originB}/signed/cdn-manual.bin?sig=${SIGNED_MANUAL}&token=manual-secret-query`,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      if (pathname === '/api/cdn-auto.bin') {
        res.writeHead(307, {
          Location: `${originB}/signed/cdn-auto.bin?sig=${SIGNED_AUTO}&token=auto-secret-query`,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      if (pathname === '/page-auto') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>cdn-auto</title><a id="dl" href="/api/cdn-auto.bin" download>download</a>');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    serverB = https.createServer(tlsOptions, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      serverLog.B.push({ ...sanitizeHeaderPresence(req), query: Boolean(url.search) });
      // Deliberately no Access-Control-Allow-Origin header: like Civitai's R2
      // redirect target, browser fetch fails without host permission, while
      // native browser navigation downloads still work.
      if (pathname === '/signed/cdn-manual.bin') {
        if (url.searchParams.get('sig') !== SIGNED_MANUAL) {
          res.writeHead(403, { 'Content-Type': 'application/xml', 'Cache-Control': 'no-store' });
          res.end('<Error><Code>AccessDenied</Code></Error>');
          return;
        }
        serveBuffer(req, res, files.manual.data, files.manual.name);
        return;
      }
      if (pathname === '/signed/cdn-auto.bin') {
        if (url.searchParams.get('sig') !== SIGNED_AUTO) {
          res.writeHead(403, { 'Content-Type': 'application/xml', 'Cache-Control': 'no-store' });
          res.end('<Error><Code>AccessDenied</Code></Error>');
          return;
        }
        serveBuffer(req, res, files.auto.data, files.auto.name, { slow: true });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    serverA.once('error', reject);
    serverB.once('error', reject);
    serverA.listen(0, '127.0.0.1', () => {
      originA = `https://127.0.0.1:${serverA.address().port}`;
      // Listen without an IPv4-only host so both ::1 and 127.0.0.1 resolve for
      // localhost on Windows.
      serverB.listen(0, () => {
        originB = `https://localhost:${serverB.address().port}`;
        resolve();
      });
    });
  });
}

async function rpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${rpcPort}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 'cdn-e2e', method, params: [`token:${SECRET}`, ...params] })
  });
  const data = await response.json();
  if (data?.error) throw new Error(`${method}: ${data.error.message}`);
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

async function startAria2() {
  rpcPort = await freePort();
  const conf = [
    'enable-rpc=true',
    'rpc-listen-all=false',
    `rpc-listen-port=${rpcPort}`,
    `rpc-secret=${SECRET}`,
    `dir=${TEST_DIR.replace(/\\/g, '/')}`,
    'continue=true',
    'allow-overwrite=true',
    'auto-file-renaming=false',
    'max-concurrent-downloads=4',
    'split=4',
    'max-connection-per-server=4',
    'min-split-size=1M',
    'file-allocation=none',
    'check-certificate=false',
    'summary-interval=0',
    'console-log-level=warn',
    'no-want-digest-header=true'
  ].join('\n');
  fs.writeFileSync(ARIA2_CONF, conf + '\n', 'utf8');
  aria2 = spawn(ARIA2_BIN, [`--conf-path=${ARIA2_CONF}`], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      all_proxy: ''
    }
  });
  aria2.stderr?.on('data', (chunk) => { aria2Stderr = (aria2Stderr + chunk.toString()).slice(-4000); });
  await waitFor(rpcReady, { timeout: 15000, label: 'isolated aria2 RPC' });
}

async function setDownloadBehavior() {
  const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  browserCdp = await Cdp.connect(version.webSocketDebuggerUrl);
  await browserCdp.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: BROWSER_DOWNLOADS,
    eventsEnabled: true
  }).catch(() => {});
}

async function allTasks() {
  const [active, waiting, stopped] = await Promise.all([
    rpc('aria2.tellActive'),
    rpc('aria2.tellWaiting', [0, 100]),
    rpc('aria2.tellStopped', [0, 100])
  ]);
  return [...active, ...waiting, ...stopped];
}

async function purgeStopped() {
  const stopped = await rpc('aria2.tellStopped', [0, 200]).catch(() => []);
  for (const task of stopped) {
    await rpc('aria2.removeDownloadResult', [task.gid]).catch(() => {});
  }
}

async function findTasksByPath(pathname) {
  const tasks = await allTasks();
  return tasks.filter((task) => (task.files || []).some((file) =>
    (file.uris || []).some((entry) => {
      try { return new URL(entry.uri).pathname === pathname; } catch { return false; }
    })
  ));
}

async function removeFile(name) {
  for (const dir of [TEST_DIR, BROWSER_DOWNLOADS]) {
    for (const suffix of ['', '.aria2', '.crdownload']) {
      fs.rmSync(path.join(dir, name + suffix), { force: true });
    }
  }
}

async function setValue(client, selector, value) {
  const sel = JSON.stringify(selector);
  const val = JSON.stringify(value);
  await client.eval(`(() => {
    const el = document.querySelector(${sel});
    if (!el) throw new Error('missing ${selector}');
    el.value = ${val};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

async function click(client, selector, { userGesture = false } = {}) {
  const sel = JSON.stringify(selector);
  await client.eval(`(() => {
    const el = document.querySelector(${sel});
    if (!el) throw new Error('missing ${selector}');
    el.click();
    return true;
  })()`, { userGesture });
}

async function waitText(client, selector, expected, timeout = 15000) {
  const sel = JSON.stringify(selector);
  return waitFor(async () => {
    const text = await client.eval(`document.querySelector(${sel})?.textContent || ''`);
    return String(text).includes(expected) ? text : false;
  }, { timeout, label: `${selector} contains ${expected}` });
}

async function openExtensionPage(page) {
  const opened = await openPage(CDP_PORT, `chrome-extension://${extensionId}/${page}`);
  targets.push(opened.target.id);
  return opened;
}

async function clickDownloadLink(page) {
  const box = await page.client.eval(`(() => {
    const r = document.querySelector('#dl').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await page.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await page.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await page.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

function assertNoSecrets(value, label) {
  const text = JSON.stringify(value);
  for (const marker of [TOKEN, SIGNED_MANUAL, SIGNED_AUTO, 'manual-secret-query', 'auto-secret-query']) {
    if (text.includes(marker)) throw new Error(`${label} leaked ${marker}`);
  }
}

async function main() {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(BROWSER_DOWNLOADS, { recursive: true });
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  const manifestPath = path.join(EXTENSION, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const productionManifest = JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION, 'manifest.json'), 'utf8'));
  record('Production manifest keeps webRequest optional and static host permissions loopback-only',
    (productionManifest.optional_permissions || []).includes('webRequest') &&
    !(productionManifest.permissions || []).includes('webRequest') &&
    !(productionManifest.permissions || []).includes('cookies') &&
    JSON.stringify(productionManifest.host_permissions) === JSON.stringify(['http://127.0.0.1/*', 'http://localhost/*']));
  // Test-only static permissions: headless Edge cannot confirm the native
  // optional-permission prompt. Static host access covers origin A only; origin
  // B (localhost) deliberately lacks permission.
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'downloads', 'webRequest'])];
  manifest.optional_permissions = (manifest.optional_permissions || []).filter((item) => item !== 'downloads' && item !== 'webRequest');
  manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'https://127.0.0.1/*'])];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const tlsOptions = makeTlsFixture();
  await startServers(tlsOptions);
  await startAria2();
  browser = await launchChrome({
    chrome: EDGE,
    extension: EXTENSION,
    profile: PROFILE,
    port: CDP_PORT,
    extraArgs: ['--ignore-certificate-errors']
  });
  await setDownloadBehavior();
  worker = await waitForExtensionWorker(CDP_PORT, 'FastDownload');
  extensionId = extensionIdFromTarget(worker);
  workerClient = await Cdp.connect(worker.webSocketDebuggerUrl);
  await workerClient.send('Runtime.enable');
  record('Test extension with missing CDN host permission, isolated aria2 and Edge start', true,
    `extension=${extensionId} originA=127.0.0.1 originB=localhost aria2Rpc=${rpcPort}`);

  extensionPage = await openExtensionPage('options.html');
  await waitFor(async () => extensionPage.client.eval(`!!document.querySelector('#rpcUrl')`), { label: 'options page' });
  await extensionPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`,
    rpcSecret: SECRET,
    downloadDir: TEST_DIR,
    split: 4,
    maxConnectionPerServer: 4,
    minSplitSize: '1M',
    autoIntercept: false,
    adaptiveConnections: false,
    pollIntervalMs: 800,
    siteAuthRules: [{
      origin: originA,
      authType: 'bearer',
      headerName: 'Authorization',
      token: TOKEN,
      includeSubdomains: true
    }]
  })})`);

  popupPage = await openExtensionPage('popup.html');
  await waitText(popupPage.client, '#statusText', '在线', 15000);

  // 1) Manual add: missing CDN host permission must be detected and explained,
  // without submitting a task, and without a false generic auth error.
  resetLogs();
  await purgeStopped();
  await removeFile(files.manual.name);
  await setValue(popupPage.client, '#urlInput', `${originA}/api/cdn-manual.bin`);
  await click(popupPage.client, '#addButton');
  const missingMessage = await waitText(popupPage.client, '#message', 'CDN 域名 localhost', 20000);
  const missingUi = await popupPage.client.eval(`(() => ({
    cdnRowHidden: document.querySelector('#cdnPermissionRow').classList.contains('hidden'),
    cdnButton: document.querySelector('#cdnPermissionButton').textContent,
    cdnHint: document.querySelector('#cdnPermissionHint').textContent,
    fallbackHidden: document.querySelector('#browserFallbackRow').classList.contains('hidden'),
    bodyText: document.body.innerText
  }))()`);
  const missingTasksA = await findTasksByPath('/api/cdn-manual.bin');
  const missingTasksB = await findTasksByPath('/signed/cdn-manual.bin');
  const missingLogsA = serverLog.A.filter((entry) => entry.path === '/api/cdn-manual.bin');
  const missingLogsB = serverLog.B.filter((entry) => entry.path === '/signed/cdn-manual.bin');
  record('Missing CDN host permission fails closed with exact CDN domain guidance and no aria2 task',
    missingMessage.includes('尚未获得该域名的访问权限') &&
    missingMessage.includes('未提交 aria2') &&
    missingMessage.includes('localhost') &&
    missingUi.cdnRowHidden === false &&
    missingUi.cdnButton.includes('允许访问 CDN 域名 localhost') &&
    missingUi.cdnHint.includes(originB) &&
    missingUi.fallbackHidden === false &&
    missingTasksA.length === 0 &&
    missingTasksB.length === 0 &&
    missingLogsA.some((entry) => entry.auth === false && entry.cookie === false) &&
    missingLogsA.some((entry) => entry.auth === true && entry.cookie === false) &&
    missingLogsB.length >= 1 &&
    missingLogsB.every((entry) => entry.auth === false && entry.cookie === false && entry.range === 'bytes=0-0') &&
    !missingUi.bodyText.includes(TOKEN) &&
    !missingUi.bodyText.includes(SIGNED_MANUAL) &&
    !missingUi.bodyText.includes('manual-secret-query'),
    `message=${missingMessage.slice(0, 110)} A=${missingLogsA.length} B=${missingLogsB.length} tasks=${missingTasksA.length + missingTasksB.length}`);

  // 2) Browser fallback from the popup completes natively (no CORS restriction
  // on navigation downloads), proving the user is never blocked.
  await click(popupPage.client, '#browserFallback', { userGesture: true });
  await waitFor(async () => {
    const file = path.join(BROWSER_DOWNLOADS, files.manual.name);
    return fs.existsSync(file) && fs.statSync(file).size === files.manual.data.length;
  }, { timeout: 30000, interval: 250, label: 'browser fallback download completes' });
  const manualFallbackPath = path.join(BROWSER_DOWNLOADS, files.manual.name);
  const fallbackPopupText = await popupPage.client.eval(`document.querySelector('#message').textContent || ''`);
  const fallbackTasks = (await findTasksByPath('/api/cdn-manual.bin')).length + (await findTasksByPath('/signed/cdn-manual.bin')).length;
  record('Popup browser-native fallback downloads the redirect target without granting CDN host permission',
    sha256(fs.readFileSync(manualFallbackPath)) === sha256(files.manual.data) &&
    fallbackPopupText.includes('已交给浏览器原生下载') &&
    fallbackTasks === 0,
    `bytes=${fs.statSync(manualFallbackPath).size} hashMatch=${sha256(fs.readFileSync(manualFallbackPath)) === sha256(files.manual.data)}`);

  // 3) Auto-intercept while CDN host permission is missing: preflight fails
  // before pausing, browser download continues untouched, and the background
  // records a redacted warning (covers the old `redactText` ReferenceError path).
  resetLogs();
  await purgeStopped();
  await removeFile(files.auto.name);
  await popupPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    autoIntercept: true,
    autoInterceptThresholdBytes: 65536,
    autoInterceptExpectedSha256: ''
  })})`);
  await sleep(500);
  const autoPage = await openPage(CDP_PORT, originA + '/page-auto');
  targets.push(autoPage.target.id);
  await waitFor(async () => autoPage.client.eval(`!!document.querySelector('#dl')`), { label: 'auto cdn page' });
  await clickDownloadLink(autoPage);
  const autoStatus = await waitFor(async () => {
    const value = await popupPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
    const last = value?.lastAutoIntercept;
    return last?.reason === 'cdn-permission-required' && last?.skipped === true ? last : null;
  }, { timeout: 20000, interval: 250, label: 'auto-intercept cdn fallback status' }).catch(async () => {
    const value = await popupPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
    return value?.lastAutoIntercept || null;
  });
  await waitFor(async () => {
    const file = path.join(BROWSER_DOWNLOADS, files.auto.name);
    return fs.existsSync(file) && fs.statSync(file).size === files.auto.data.length;
  }, { timeout: 45000, interval: 300, label: 'auto-intercept browser fallback completes' });
  const autoBrowserPath = path.join(BROWSER_DOWNLOADS, files.auto.name);
  const autoTasks = (await findTasksByPath('/api/cdn-auto.bin')).length + (await findTasksByPath('/signed/cdn-auto.bin')).length;
  const autoWarning = String(autoStatus?.warning || '');
  const autoLogsB = serverLog.B.filter((entry) => entry.path === '/signed/cdn-auto.bin');
  record('Auto-intercept with missing CDN permission preserves browser download and records redacted CDN warning (no redactText ReferenceError)',
    sha256(fs.readFileSync(autoBrowserPath)) === sha256(files.auto.data) &&
    autoStatus?.ok === true &&
    autoStatus?.skipped === true &&
    autoStatus?.browserFallback === true &&
    autoStatus?.reason === 'cdn-permission-required' &&
    autoStatus?.cdnOrigin === originB &&
    autoStatus?.cdnHost === 'localhost' &&
    autoWarning.includes('未接管') &&
    autoWarning.includes('已保留浏览器原生下载') &&
    autoWarning.includes('CDN 域名 localhost') &&
    !autoWarning.includes('redactText') &&
    !autoWarning.includes('ReferenceError') &&
    !autoWarning.includes('is not defined') &&
    !autoWarning.includes(TOKEN) &&
    !autoWarning.includes(SIGNED_AUTO) &&
    autoTasks === 0 &&
    autoLogsB.length >= 1 &&
    autoLogsB.every((entry) => entry.auth === false && entry.cookie === false),
    `reason=${autoStatus?.reason} cdn=${autoStatus?.cdnHost} A=${serverLog.A.filter((entry) => entry.path === '/api/cdn-auto.bin').length} B=${autoLogsB.length} tasks=${autoTasks}`);

  // Popup must surface the background CDN warning AND offer the exact CDN
  // permission button (retry is manual because the right-click/auto download
  // did not retain a raw retry URL).
  await popupPage.client.eval('location.reload(); true');
  await sleep(700);
  await waitText(popupPage.client, '#statusText', '在线', 15000);
  const noticeUi = await waitFor(async () => popupPage.client.eval(`(() => {
    const noticeHidden = document.querySelector('#autoNotice').classList.contains('hidden');
    const text = document.querySelector('#autoNoticeText').textContent || '';
    const cdnHidden = document.querySelector('#cdnPermissionRow').classList.contains('hidden');
    const cdnButton = document.querySelector('#cdnPermissionButton').textContent;
    return !noticeHidden && !cdnHidden && text.includes('localhost') && cdnButton.includes('localhost')
      ? { text, cdnButton }
      : null;
  })()`), { timeout: 10000, interval: 250, label: 'popup background CDN notice and button' }).catch(() => null);
  const noticeLeakText = await popupPage.client.eval(`document.body.innerText`);
  record('Popup shows background CDN fallback notice and exact CDN authorization button without leaking secrets',
    noticeUi !== null &&
    noticeUi.text.includes('已保留浏览器原生下载') &&
    noticeUi.cdnButton.includes('允许访问 CDN 域名 localhost') &&
    !noticeLeakText.includes(TOKEN) &&
    !noticeLeakText.includes(SIGNED_AUTO) &&
    !noticeLeakText.includes('auto-secret-query'),
    noticeUi ? `button=${noticeUi.cdnButton}` : 'notice/button missing');

  // Storage/status/privacy checks.
  const privacy = await popupPage.client.eval(`(async () => {
    const local = await chrome.storage.local.get(null);
    const scoped = JSON.stringify({
      lastAction: local.lastAction,
      lastAutoIntercept: local.lastAutoIntercept,
      autoInterceptPending: local.autoInterceptPending,
      history: local.fastDownloadHistory
    });
    const markers = ${JSON.stringify([TOKEN, SIGNED_MANUAL, SIGNED_AUTO, 'manual-secret-query', 'auto-secret-query'])};
    const withoutRules = { ...local };
    delete withoutRules.siteAuthRules;
    const signedOnly = ${JSON.stringify([SIGNED_MANUAL, SIGNED_AUTO, 'manual-secret-query', 'auto-secret-query'])};
    return {
      leakedInStatus: markers.filter((marker) => scoped.includes(marker)),
      leakedOutsideRules: markers.filter((marker) => JSON.stringify(withoutRules).includes(marker)),
      signedLeaksIncludingRules: signedOnly.filter((marker) => JSON.stringify(local).includes(marker)),
      lastAction: local.lastAction || null,
      lastAutoIntercept: local.lastAutoIntercept || null,
      pending: local.autoInterceptPending || {}
    };
  })()`);
  record('Token only lives in siteAuthRules; token and signed URL query markers never enter status, pending state, history or other storage',
    privacy.leakedInStatus.length === 0 &&
    privacy.leakedOutsideRules.length === 0 &&
    privacy.signedLeaksIncludingRules.length === 0 &&
    Object.keys(privacy.pending || {}).length === 0,
    `statusLeaks=${privacy.leakedInStatus.length} outsideRules=${privacy.leakedOutsideRules.length} signedLeaks=${privacy.signedLeaksIncludingRules.length}`);

  const exceptionText = JSON.stringify({
    worker: workerClient?.exceptions || [],
    extensionPage: extensionPage.client.exceptions || [],
    popupPage: popupPage.client.exceptions || [],
    autoPage: autoPage.client.exceptions || [],
    workerConsole: workerClient?.console || [],
    popupConsole: popupPage.client.console || [],
    extensionConsole: extensionPage.client.console || []
  });
  record('No uncaught extension exception (including redactText ReferenceError) occurred during browser flows',
    !exceptionText.includes('redactText') &&
    !exceptionText.includes('ReferenceError') &&
    !exceptionText.includes('is not defined') &&
    !exceptionText.includes(TOKEN) &&
    !exceptionText.includes(SIGNED_MANUAL) &&
    !exceptionText.includes(SIGNED_AUTO),
    `workerExceptions=${(workerClient?.exceptions || []).length} popupExceptions=${(popupPage.client.exceptions || []).length}`);
}

try {
  await main();
} catch (error) {
  record('CDN permission E2E run', false, error?.message || String(error));
  console.log('DEBUG aria2Stderr=' + JSON.stringify(String(aria2Stderr).slice(-1000)));
  console.log('DEBUG serverA=' + JSON.stringify(serverLog.A.slice(-15).map((e) => ({ path: e.path, auth: e.auth, cookie: e.cookie, range: e.range }))));
  console.log('DEBUG serverB=' + JSON.stringify(serverLog.B.slice(-15).map((e) => ({ path: e.path, auth: e.auth, cookie: e.cookie, range: e.range }))));
  try {
    console.log('DEBUG browserDownloads=' + JSON.stringify(fs.existsSync(BROWSER_DOWNLOADS) ? fs.readdirSync(BROWSER_DOWNLOADS) : []));
    console.log('DEBUG testDownloads=' + JSON.stringify(fs.existsSync(TEST_DIR) ? fs.readdirSync(TEST_DIR) : []));
  } catch {}
} finally {
  for (const id of targets) await closeTarget(CDP_PORT, id).catch(() => {});
  try {
    const remaining = await listTargets(CDP_PORT);
    for (const target of remaining) {
      if (target.type === 'page' && !target.url.startsWith('chrome-extension://')) {
        await closeTarget(CDP_PORT, target.id).catch(() => {});
      }
    }
  } catch {}
  if (browserCdp) browserCdp.close();
  if (browser?.pid) {
    spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  }
  if (aria2?.pid) {
    try { await rpc('aria2.forceShutdown'); } catch {}
    await sleep(300);
    try { if (aria2.exitCode === null) spawnSync('taskkill', ['/PID', String(aria2.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }); } catch {}
  }
  for (const server of [serverA, serverB]) {
    if (!server) continue;
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
  }
  await sleep(600);
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
  console.log('');
  const failed = results.filter((item) => !item.ok);
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
