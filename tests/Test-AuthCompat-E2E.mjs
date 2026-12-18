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
  openPage,
  sleep,
  waitFor,
  waitForExtensionWorker
} from './cdp.mjs';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ARIA2_BIN = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-authcompat-e2e-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const BROWSER_DOWNLOADS = path.join(ROOT, 'browser-downloads');
const TEST_DIR = path.join(ROOT, 'downloads');
const ARIA2_CONF = path.join(ROOT, 'aria2.conf');
const CDP_PORT = 9541;
const SECRET = crypto.randomBytes(32).toString('hex');
const TOKEN = 'fd-e2e-civitai-token-DO-NOT-LEAK-9b2c14';
const COOKIE_VALUE = 'e2e-session-cookie-DO-NOT-LEAK-5d8a31';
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
  public: { name: 'fd-p1321-public.bin', data: crypto.randomBytes(512 * 1024) },
  manual: { name: 'fd-p1321-manual.bin', data: crypto.randomBytes(1024 * 1024) },
  auto: { name: 'fd-p1321-auto.bin', data: crypto.randomBytes(1024 * 1024) },
  cookie: { name: 'fd-p1321-cookie.bin', data: crypto.randomBytes(1024 * 1024) },
  direct: { name: 'fd-p1321-direct.bin', data: crypto.randomBytes(256 * 1024) }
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

function serveBuffer(req, res, buffer, filename, { slow = false, contentType = 'application/octet-stream' } = {}) {
  const range = req.headers.range;
  let start = 0;
  let end = buffer.length - 1;
  let status = 200;
  const headers = {
    'Content-Type': contentType,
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

function signedRequest(req, expectedSig, { requireCookie = false } = {}) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.searchParams.get('sig') !== expectedSig) return { ok: false, status: 403 };
  if (requireCookie && !String(req.headers.cookie || '').includes(`site_session=${COOKIE_VALUE}`)) {
    return { ok: false, status: 401 };
  }
  return { ok: true, url };
}

function startServers(tlsOptions) {
  return new Promise((resolve, reject) => {
    serverA = https.createServer(tlsOptions, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      if (pathname !== '/set-cookie') serverLog.A.push({ ...sanitizeHeaderPresence(req), query: Boolean(url.search) });
      if (pathname === '/set-cookie') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': `site_session=${COOKIE_VALUE}; Path=/; SameSite=Lax`,
          'Cache-Control': 'no-store'
        });
        res.end('<!doctype html><title>cookie</title>ok');
        return;
      }
      if (pathname === '/public.bin') {
        serveBuffer(req, res, files.public.data, files.public.name);
        return;
      }
      if (pathname === '/page-auth') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>auth</title><a id="dl" href="/api/auth-auto.bin" download>download</a>');
        return;
      }
      if (pathname === '/page-cookie') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>cookie</title><a id="dl" href="/api/cookie-only.bin" download>download</a>');
        return;
      }
      const authorization = String(req.headers.authorization || '');
      const cookie = String(req.headers.cookie || '');
      const hasBearer = authorization === `Bearer ${TOKEN}`;
      const hasCookie = cookie.includes(`site_session=${COOKIE_VALUE}`);
      if (pathname === '/api/auth-manual.bin') {
        if (!hasBearer && !hasCookie) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'authorization required' }));
          return;
        }
        res.writeHead(307, {
          Location: `${originB}/signed/fd-p1321-manual.bin?sig=SIGNED_MANUAL`,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      if (pathname === '/api/auth-auto.bin') {
        if (!hasBearer && !hasCookie) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'authorization required' }));
          return;
        }
        res.writeHead(307, {
          Location: `${originB}/signed/fd-p1321-auto.bin?sig=SIGNED_AUTO`,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      if (pathname === '/api/cookie-only.bin') {
        if (!hasCookie) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'browser login required' }));
          return;
        }
        res.writeHead(307, {
          Location: `${originB}/signed/fd-p1321-cookie.bin?sig=SIGNED_COOKIE`,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      if (pathname === '/api/login-page.bin') {
        res.writeHead(307, { Location: `${originB}/login`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (pathname === '/api/forbidden.bin') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'gated resource' }));
        return;
      }
      if (pathname === '/api/direct-auth.bin') {
        if (!hasBearer) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ error: 'authorization required' }));
          return;
        }
        serveBuffer(req, res, files.direct.data, files.direct.name);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    serverB = https.createServer(tlsOptions, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      serverLog.B.push({ ...sanitizeHeaderPresence(req), query: Boolean(url.search) });
      if (pathname === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><title>login</title><p>Please sign in</p>');
        return;
      }
      if (pathname === '/signed/fd-p1321-manual.bin') {
        const check = signedRequest(req, 'SIGNED_MANUAL');
        if (!check.ok) {
          res.writeHead(check.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end('{"error":"bad or expired signature"}');
          return;
        }
        serveBuffer(req, res, files.manual.data, files.manual.name);
        return;
      }
      if (pathname === '/signed/fd-p1321-auto.bin') {
        const check = signedRequest(req, 'SIGNED_AUTO');
        if (!check.ok) {
          res.writeHead(check.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end('{"error":"bad or expired signature"}');
          return;
        }
        serveBuffer(req, res, files.auto.data, files.auto.name, { slow: true });
        return;
      }
      if (pathname === '/signed/fd-p1321-cookie.bin') {
        const check = signedRequest(req, 'SIGNED_COOKIE', { requireCookie: true });
        if (!check.ok) {
          res.writeHead(check.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end('{"error":"browser session required"}');
          return;
        }
        serveBuffer(req, res, files.cookie.data, files.cookie.name, { slow: true });
        return;
      }
      if (pathname === '/signed/expired.bin') {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end('{"error":"expired signed link"}');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });

    serverA.once('error', reject);
    serverB.once('error', reject);
    serverA.listen(0, '127.0.0.1', () => {
      originA = `https://127.0.0.1:${serverA.address().port}`;
      serverB.listen(0, '127.0.0.1', () => {
        originB = `https://127.0.0.1:${serverB.address().port}`;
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
    body: JSON.stringify({ jsonrpc: '2.0', id: 'auth-e2e', method, params: [`token:${SECRET}`, ...params] })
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

async function waitTask(pathname, statuses, timeout = 45000) {
  const wanted = new Set(Array.isArray(statuses) ? statuses : [statuses]);
  return waitFor(async () => {
    const matches = await findTasksByPath(pathname);
    return matches.find((task) => wanted.has(task.status)) || null;
  }, { timeout, interval: 250, label: `aria2 task ${pathname} ${[...wanted].join('/')}` });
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

function assertLogsNoCredentials() {
  const leaks = serverLog.B.filter((entry) => entry.auth || entry.cookie);
  if (leaks.length) {
    throw new Error(`credentials reached CDN: ${JSON.stringify(leaks.map((entry) => ({ path: entry.path, auth: entry.auth, cookie: entry.cookie })))}`);
  }
}

async function main() {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(BROWSER_DOWNLOADS, { recursive: true });
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  const manifestPath = path.join(EXTENSION, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const productionManifest = JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION, 'manifest.json'), 'utf8'));
  record('Production manifest keeps downloads/webRequest optional, loopback-only static host permissions and no broad permissions',
    (productionManifest.optional_permissions || []).includes('downloads') &&
    (productionManifest.optional_permissions || []).includes('webRequest') &&
    !(productionManifest.permissions || []).includes('downloads') &&
    !(productionManifest.permissions || []).includes('webRequest') &&
    !(productionManifest.permissions || []).includes('cookies') &&
    JSON.stringify(productionManifest.host_permissions) === JSON.stringify(['http://127.0.0.1/*', 'http://localhost/*']));
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'downloads', 'webRequest'])];
  manifest.optional_permissions = (manifest.optional_permissions || []).filter((item) => item !== 'downloads' && item !== 'webRequest');
  // Test-only static HTTPS permission for the self-signed loopback fixture.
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
  record('Test extension and isolated aria2 start', true, `extension=${extensionId} aria2Rpc=${rpcPort}`);

  // Initial settings + site-auth UI test.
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
    pollIntervalMs: 700
  })})`);

  // Reload options so it reads saved RPC/download settings, then save site auth via UI.
  await extensionPage.client.eval('location.reload(); true');
  await sleep(800);
  await waitFor(async () => extensionPage.client.eval(`!!document.querySelector('#siteAuthOrigin') && document.querySelector('#siteAuthCount')?.textContent === '0 条'`), { label: 'options site-auth initialized' });
  const uiDefaults = await extensionPage.client.eval(`(() => ({
    authOptions: [...document.querySelectorAll('#siteAuthType option')].map((option) => option.value),
    hasCustomHeaderField: Boolean(document.querySelector('#siteAuthHeaderField')),
    subdomainsChecked: document.querySelector('#siteAuthSubdomains').checked,
    sectionText: document.querySelector('#siteAuthTitle')?.closest('section')?.textContent || ''
  }))()`);
  await setValue(extensionPage.client, '#siteAuthOrigin', originA);
  await setValue(extensionPage.client, '#siteAuthToken', TOKEN);
  await click(extensionPage.client, '#siteAuthSave', { userGesture: true });
  const saveMessage = await waitText(extensionPage.client, '#siteAuthMessage', '已保存', 15000);
  await waitFor(async () => extensionPage.client.eval(`document.querySelectorAll('.site-auth-item').length === 1`), { timeout: 10000, label: 'site auth rule listed' });
  const uiState = await extensionPage.client.eval(`(async () => {
    const s = await chrome.storage.local.get(['siteAuthRules']);
    const listText = document.querySelector('#siteAuthList').textContent || '';
    const tokenInput = document.querySelector('#siteAuthToken').value;
    const contains = await chrome.permissions.contains({ origins: [${JSON.stringify(originA + '/*')}] });
    const webRequest = await chrome.permissions.contains({ permissions: ['webRequest'] });
    return { rules: s.siteAuthRules || [], listText, tokenInput, contains, webRequest };
  })()`);
  record('Options page saves site auth rule locally through permission-gated UI',
    saveMessage.includes('已保存') &&
    uiState.rules.length === 1 &&
    uiState.rules[0].origin === originA &&
    uiState.rules[0].token === TOKEN &&
    uiState.rules[0].includeSubdomains === false &&
    uiState.tokenInput === '' &&
    !uiState.listText.includes(TOKEN) &&
    uiState.contains === true &&
    uiState.webRequest === true,
    'listShowsOrigin=' + uiState.listText.includes(originA) + ' permission=' + uiState.contains + ' webRequest=' + uiState.webRequest);
  record('Site auth UI defaults to HTTPS exact origin, subdomains unchecked and custom headers disabled',
    uiDefaults.authOptions.length === 1 &&
    uiDefaults.authOptions[0] === 'bearer' &&
    uiDefaults.hasCustomHeaderField === false &&
    uiDefaults.subdomainsChecked === false &&
    uiDefaults.sectionText.includes('非加密') &&
    uiDefaults.sectionText.includes('HTTPS') &&
    uiState.rules[0].includeSubdomains === false &&
    uiState.listText.includes('仅精确 origin（默认）'),
    'options=' + JSON.stringify(uiDefaults.authOptions) + ' subdomainsChecked=' + uiDefaults.subdomainsChecked);
  record('Site auth token is never rendered in the options list and is cleared from the input',
    !uiState.listText.includes(TOKEN) && uiState.tokenInput === '' && uiState.contains === true);

  // Put a browser cookie for 127.0.0.1 so tests can prove extension fetch and aria2 omit it.
  const cookiePage = await openPage(CDP_PORT, originA + '/set-cookie');
  targets.push(cookiePage.target.id);
  const cookieText = await cookiePage.client.eval('document.cookie');
  await closeTarget(CDP_PORT, cookiePage.target.id);
  record('Browser session cookie fixture is present', cookieText.includes(`site_session=${COOKIE_VALUE}`));
  resetLogs();

  // Popup manual public download.
  let popup = await openExtensionPage('popup.html');
  await waitText(popup.client, '#statusText', '在线', 15000);
  await removeFile(files.public.name);
  await purgeStopped();
  await setValue(popup.client, '#urlInput', `${originA}/public.bin`);
  await click(popup.client, '#addButton');
  await waitText(popup.client, '#message', '已添加 1 个', 15000);
  const publicTask = await waitTask('/public.bin', 'complete', 30000);
  await waitFor(async () => fs.existsSync(path.join(TEST_DIR, files.public.name)), { timeout: 15000, label: 'public file exists' });
  const publicPath = path.join(TEST_DIR, files.public.name);
  record('Popup manual public download completes with SHA-256 match',
    sha256(fs.readFileSync(publicPath)) === sha256(files.public.data) && publicTask.status === 'complete',
    `bytes=${fs.statSync(publicPath).size}`);

  // Manual authenticated download through cross-origin signed redirect (Civitai pattern).
  resetLogs();
  await removeFile(files.manual.name);
  await purgeStopped();
  await setValue(popup.client, '#urlInput', `${originA}/api/auth-manual.bin`);
  await click(popup.client, '#addButton');
  await waitText(popup.client, '#message', '已添加 1 个', 20000);
  const manualTask = await waitTask('/signed/fd-p1321-manual.bin', 'complete', 45000);
  await waitFor(async () => fs.existsSync(path.join(TEST_DIR, files.manual.name)), { timeout: 15000, label: 'manual auth file exists' });
  const manualPath = path.join(TEST_DIR, files.manual.name);
  const manualOptions = await rpc('aria2.getOption', [manualTask.gid]);
  const manualA = serverLog.A.filter((entry) => entry.path === '/api/auth-manual.bin');
  const manualB = serverLog.B.filter((entry) => entry.path === '/signed/fd-p1321-manual.bin');
  assertLogsNoCredentials();
  record('Manual authorized download resolves signed URL and aria2 downloads without token header',
    sha256(fs.readFileSync(manualPath)) === sha256(files.manual.data) &&
    manualA.length >= 2 &&
    manualA.every((entry) => entry.cookie === false) &&
    manualA.some((entry) => entry.auth === true) &&
    manualA.some((entry) => entry.auth === false) &&
    manualB.length >= 2 &&
    manualB.every((entry) => entry.auth === false && entry.cookie === false) &&
    !manualOptions.header &&
    !JSON.stringify(manualOptions).includes(TOKEN),
    `A=${manualA.length} B=${manualB.length} hashMatch=${sha256(fs.readFileSync(manualPath)) === sha256(files.manual.data)}`);

  // Popup 403 preflight failure and browser fallback UI.
  await purgeStopped();
  await setValue(popup.client, '#urlInput', `${originA}/api/forbidden.bin`);
  await click(popup.client, '#addButton');
  const forbiddenMessage = await waitText(popup.client, '#message', '403', 15000);
  const forbiddenShown = await popup.client.eval(`!document.querySelector('#browserFallbackRow').classList.contains('hidden')`);
  const forbiddenTasks = await findTasksByPath('/api/forbidden.bin');
  record('Popup 403 authorization failure shows clear reason and browser fallback, no aria2 task',
    forbiddenMessage.includes('拒绝访问') && forbiddenShown && forbiddenTasks.length === 0,
    'fallbackShown=' + forbiddenShown + ' tasks=' + forbiddenTasks.length);

  // Popup login HTML page must never be submitted as a file.
  await setValue(popup.client, '#urlInput', `${originA}/api/login-page.bin`);
  await click(popup.client, '#addButton');
  const loginMessage = await waitText(popup.client, '#message', '登录', 15000);
  const loginTasks = await findTasksByPath('/api/login-page.bin');
  const loginCdnTasks = await findTasksByPath('/login');
  record('Popup rejects login-page redirect instead of downloading HTML as a file',
    loginMessage.includes('未提交 aria2') && loginTasks.length === 0 && loginCdnTasks.length === 0);

  // Direct same-origin authenticated response is refused for aria2 safety.
  await setValue(popup.client, '#urlInput', `${originA}/api/direct-auth.bin`);
  await click(popup.client, '#addButton');
  const directMessage = await waitText(popup.client, '#message', '不会将令牌交给 aria2', 15000);
  const directTasks = await findTasksByPath('/api/direct-auth.bin');
  record('Same-origin direct token download is refused for aria2 with browser fallback guidance',
    directMessage.includes('浏览器原生下载') && directTasks.length === 0);

  // Expired signed link without site-auth rule: aria2 403 -> friendly task error + browser action.
  await purgeStopped();
  await setValue(popup.client, '#urlInput', `${originB}/signed/expired.bin?sig=expired`);
  await click(popup.client, '#addButton');
  await waitText(popup.client, '#message', '已添加 1 个', 15000);
  await waitTask('/signed/expired.bin', 'error', 30000);
  await popup.client.eval('location.reload(); true');
  await sleep(1000);
  await waitText(popup.client, '#statusText', '在线', 15000);
  const expiredUi = await waitFor(async () => {
    const text = await popup.client.eval('document.body.innerText');
    const hasFallback = await popup.client.eval(`Boolean(document.querySelector('.task [data-action="open-browser"]'))`);
    return text.includes('fd-p1321-expired') || text.includes('expired.bin') || (text.includes('403') && hasFallback) ? { text, hasFallback } : null;
  }, { timeout: 15000, label: 'expired task UI' }).catch(() => ({ text: '', hasFallback: false }));
  const expiredTask = (await findTasksByPath('/signed/expired.bin'))[0];
  record('Expired temporary link failure is explained and offers browser fallback action',
    expiredTask?.status === 'error' &&
    expiredUi.text.includes('403') &&
    expiredUi.text.includes('失效') &&
    expiredUi.hasFallback === true,
    'errorCode=' + expiredTask?.errorCode + ' fallback=' + expiredUi.hasFallback);

  // Auto-intercept success path with configured token and expected SHA-256.
  resetLogs();
  await purgeStopped();
  await removeFile(files.auto.name);
  await extensionPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    autoIntercept: true,
    autoInterceptThresholdBytes: 65536,
    autoInterceptExpectedSha256: sha256(files.auto.data)
  })})`);
  await sleep(500);
  const autoPage = await openPage(CDP_PORT, originA + '/page-auth');
  targets.push(autoPage.target.id);
  await waitFor(async () => autoPage.client.eval(`!!document.querySelector('#dl')`), { label: 'auto auth page' });
  await clickDownloadLink(autoPage);
  const autoTask = await waitTask('/signed/fd-p1321-auto.bin', 'complete', 50000);
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:recover' }).catch(() => null)`);
  await sleep(1800);
  await waitFor(async () => fs.existsSync(path.join(TEST_DIR, files.auto.name)), { timeout: 15000, label: 'auto intercepted file exists' });
  const autoPath = path.join(TEST_DIR, files.auto.name);
  const autoA = serverLog.A.filter((entry) => entry.path === '/api/auth-auto.bin');
  const autoB = serverLog.B.filter((entry) => entry.path === '/signed/fd-p1321-auto.bin');
  const autoAria2B = autoB.filter((entry) => /aria2/i.test(entry.userAgent));
  const autoStorage = await extensionPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
  const autoBrowserLeft = fs.readdirSync(BROWSER_DOWNLOADS).filter((name) => name.startsWith(files.auto.name));
  record('Auto-intercept with site token uses signed CDN URL, verifies SHA-256 and retires browser copy',
    sha256(fs.readFileSync(autoPath)) === sha256(files.auto.data) &&
    autoB.length >= 2 &&
    autoB.every((entry) => entry.auth === false) &&
    autoAria2B.length >= 1 &&
    autoAria2B.every((entry) => entry.cookie === false) &&
    autoA.some((entry) => entry.auth === true && entry.cookie === false) &&
    autoBrowserLeft.length === 0 &&
    autoStorage.lastAutoIntercept?.ok === true &&
    autoStorage.lastAutoIntercept?.verified === true,
    `A=${autoA.length} B=${autoB.length} aria2B=${autoAria2B.length} verified=${autoStorage.lastAutoIntercept?.verified} browserLeft=${autoBrowserLeft.length}`);

  // Auto-intercept fallback: no site-auth rule, aria2 lacks browser cookie -> 401 -> browser native download resumes.
  resetLogs();
  await purgeStopped();
  await removeFile(files.cookie.name);
  await extensionPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    autoIntercept: true,
    autoInterceptThresholdBytes: 65536,
    autoInterceptExpectedSha256: '',
    siteAuthRules: []
  })})`);
  await sleep(500);
  const cookieDownloadPage = await openPage(CDP_PORT, originA + '/page-cookie');
  targets.push(cookieDownloadPage.target.id);
  await waitFor(async () => cookieDownloadPage.client.eval(`!!document.querySelector('#dl')`), { label: 'auto cookie page' });
  await clickDownloadLink(cookieDownloadPage);
  await waitFor(async () => {
    const p = path.join(BROWSER_DOWNLOADS, files.cookie.name);
    return fs.existsSync(p) && fs.statSync(p).size === files.cookie.data.length;
  }, { timeout: 45000, interval: 300, label: 'browser fallback file completes' });
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:recover' }).catch(() => null)`);
  const fallbackStorage = await waitFor(async () => {
    const current = await extensionPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
    const last = current.lastAutoIntercept;
    return last?.reason === 'browser-recovered' && String(last?.warning || '').includes('401') ? last : null;
  }, { timeout: 15000, interval: 300, label: 'auth browser-recovery status' }).catch(async () => {
    const current = await extensionPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
    return current.lastAutoIntercept || null;
  });
  const browserCookiePath = path.join(BROWSER_DOWNLOADS, files.cookie.name);
  const fallbackLogsB = serverLog.B.filter((entry) => entry.path === '/signed/fd-p1321-cookie.bin');
  const fallbackLogsA = serverLog.A.filter((entry) => entry.path === '/api/cookie-only.bin');
  const popupFallback = await openExtensionPage('popup.html');
  await waitText(popupFallback.client, '#statusText', '在线', 15000);
  await waitFor(async () => {
    const hidden = await popupFallback.client.eval(`document.querySelector('#autoNotice').classList.contains('hidden')`);
    const text = await popupFallback.client.eval(`document.querySelector('#autoNoticeText').textContent || ''`);
    return !hidden && text.includes('401') && text.includes('已恢复浏览器原生下载') ? text : false;
  }, { timeout: 10000, label: 'popup auth fallback notice' }).catch(() => '');
  const noticeText = await popupFallback.client.eval(`document.querySelector('#autoNoticeText').textContent || ''`);
  record('Missing credentials in auto-intercept restores browser native download with clear 401 notice',
    sha256(fs.readFileSync(browserCookiePath)) === sha256(files.cookie.data) &&
    fallbackStorage?.reason === 'browser-recovered' &&
    String(fallbackStorage?.warning || '').includes('401') &&
    fallbackLogsA.length >= 2 &&
    fallbackLogsA.some((entry) => entry.cookie === true) &&
    fallbackLogsA.some((entry) => entry.cookie === false && entry.auth === false) &&
    fallbackLogsB.length >= 1 &&
    fallbackLogsB.every((entry) => entry.auth === false) &&
    !noticeText.includes(TOKEN) &&
    noticeText.includes('401') &&
    noticeText.includes('已恢复浏览器原生下载'),
    `reason=${fallbackStorage?.reason} A=${fallbackLogsA.length} B=${fallbackLogsB.length} notice=${noticeText.slice(0, 80)}`);

  // Persisted site-auth storage must never leak into history/status records.
  const privacy = await extensionPage.client.eval(`(async () => {
    const local = await chrome.storage.local.get(null);
    const history = local[Object.keys(local).find((k) => k.includes('history'))] || null;
    const scoped = JSON.stringify({ lastAction: local.lastAction, lastAutoIntercept: local.lastAutoIntercept, history });
    const all = JSON.stringify(local);
    const signedMarkers = ['SIGNED_MANUAL', 'SIGNED_AUTO', 'SIGNED_COOKIE', '?sig='];
    return {
      hasTokenInStatusOrHistory: scoped.includes(${JSON.stringify(TOKEN)}),
      hasCookieInStatusOrHistory: scoped.includes(${JSON.stringify(COOKIE_VALUE)}),
      hasSignedLinkInStatusOrHistory: signedMarkers.some((marker) => scoped.includes(marker)),
      hasTokenInLocalStorage: all.includes(${JSON.stringify(TOKEN)}),
      hasSignedLinkInLocalStorage: signedMarkers.some((marker) => all.includes(marker)),
      historyKeyPresent: Object.keys(local).some((k) => k.includes('history')),
      localKeys: Object.keys(local)
    };
  })()`);
  record('Token, browser cookie and signed-link signatures never appear in status, history or local storage',
    privacy.hasTokenInStatusOrHistory === false &&
    privacy.hasCookieInStatusOrHistory === false &&
    privacy.hasSignedLinkInStatusOrHistory === false &&
    privacy.hasTokenInLocalStorage === false &&
    privacy.hasSignedLinkInLocalStorage === false,
    'keys=' + privacy.localKeys.join(','));

  const popupLeaks = await popupFallback.client.eval(`(() => {
    const text = document.body.innerText + '\\n' + [...document.querySelectorAll('[title]')]
      .map((el) => el.getAttribute('title') || '')
      .join('\\n');
    return ['SIGNED_MANUAL', 'SIGNED_AUTO', 'SIGNED_COOKIE', '?sig='].filter((marker) => text.includes(marker));
  })()`);
  record('Popup task list, details and tooltips never expose signed-link signatures',
    popupLeaks.length === 0, 'leakedMarkers=' + popupLeaks.length);

  const pageExceptions = targets.map(() => []).flat();
  void pageExceptions;
}

try {
  await main();
} catch (error) {
  record('Auth compatibility E2E run', false, error?.message || String(error));
  console.log('DEBUG aria2Stderr=' + JSON.stringify(String(aria2Stderr).slice(-1000)));
  console.log('DEBUG serverA=' + JSON.stringify(serverLog.A.slice(-15).map((e) => ({ path: e.path, auth: e.auth, cookie: e.cookie, range: e.range }))));
  console.log('DEBUG serverB=' + JSON.stringify(serverLog.B.slice(-15).map((e) => ({ path: e.path, auth: e.auth, cookie: e.cookie, range: e.range }))));
  try {
    console.log('DEBUG browserDownloads=' + JSON.stringify(fs.existsSync(BROWSER_DOWNLOADS) ? fs.readdirSync(BROWSER_DOWNLOADS) : []));
    console.log('DEBUG testDownloads=' + JSON.stringify(fs.existsSync(TEST_DIR) ? fs.readdirSync(TEST_DIR) : []));
  } catch {}
} finally {
  for (const id of targets) await closeTarget(CDP_PORT, id).catch(() => {});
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
