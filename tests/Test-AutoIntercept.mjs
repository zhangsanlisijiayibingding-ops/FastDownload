import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { redactUrl } from '../extension/lib/privacy.js';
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

const ROOT = process.env.FD_ROOT || path.join(process.env.LOCALAPPDATA, 'FastDownload');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SOURCE_EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(process.env.TEMP, 'fd-auto-e2e-profile');
const AUTO_EXTENSION = path.join(process.env.TEMP, 'fd-auto-extension');
const BROWSER_DOWNLOADS = path.join(process.env.TEMP, 'fd-auto-browser-downloads');
const TEST_DIR = path.join(ROOT, 'tests', 'downloads');
const SECRET = fs.readFileSync(path.join(ROOT, 'config', 'secret.txt'), 'utf8').trim();
const PORT = 9335;
const SERVER_PORT = 8127;
const OK_URL = `http://127.0.0.1:${SERVER_PORT}/ok.bin?run=auto`;
const FAIL_URL = `http://127.0.0.1:${SERVER_PORT}/fail.bin?run=auto`;
const TRIGGER_OK = `http://127.0.0.1:${SERVER_PORT}/trigger?kind=ok`;
const TRIGGER_FAIL = `http://127.0.0.1:${SERVER_PORT}/trigger?kind=fail`;

const results = [];
let chrome = null;
let server = null;
let browserCdp = null;
let extensionPage = null;
const serverRequests = [];

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function rpc(method, params = []) {
  const response = await fetch('http://127.0.0.1:6800/jsonrpc', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'auto-e2e', method, params: [`token:${SECRET}`, ...params] })
  });
  let data = null;
  try {
    data = await response.json();
  } catch {}
  if (!response.ok || data?.error) throw new Error(data?.error?.message || `HTTP ${response.status}`);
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

async function setDownloadBehavior() {
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  browserCdp = await Cdp.connect(version.webSocketDebuggerUrl);
  try {
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: BROWSER_DOWNLOADS,
      eventsEnabled: true
    });
  } catch {
    // Older builds use Page.setDownloadBehavior on a page session.
  }
}

function serveFile(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${SERVER_PORT}`);
  const pathname = url.pathname;
  serverRequests.push(`${req.method} ${pathname}`);
  if (pathname === '/trigger') {
    const kind = url.searchParams.get('kind') === 'fail' ? 'fail' : 'ok';
    const href = kind === 'fail' ? '/fail.bin?run=auto' : '/ok.bin?run=auto';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>FastDownload auto test</title>
      <a id="dl" href="${href}" download>download ${kind}</a>`);
    return;
  }
  const name = pathname === '/ok.bin' ? 'fd-auto-ok.bin' : pathname === '/fail.bin' ? 'fd-auto-fail.bin' : null;
  if (!name) {
    res.writeHead(404).end();
    return;
  }
  const size = 512 * 1024;
  const body = Buffer.alloc(size, 0x41);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  let chunk = body;
  let status = 200;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      chunk = body.subarray(start, end + 1);
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
  }
  headers['Content-Length'] = chunk.length;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  let offset = 0;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset >= chunk.length) {
      res.end();
      return;
    }
    const part = chunk.subarray(offset, Math.min(offset + 16 * 1024, chunk.length));
    offset += part.length;
    if (res.write(part)) setTimeout(tick, 100);
    else res.once('drain', () => setTimeout(tick, 100));
  };
  tick();
}

function startServer() {
  server = http.createServer(serveFile);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SERVER_PORT, '127.0.0.1', resolve);
  });
}

function buildTestExtension() {
  fs.rmSync(AUTO_EXTENSION, { recursive: true, force: true });
  fs.cpSync(SOURCE_EXTENSION, AUTO_EXTENSION, { recursive: true });
  const manifestPath = path.join(AUTO_EXTENSION, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.name = 'FastDownloadAutoTest';
  manifest.version = '1.0.0.1';
  manifest.permissions = [...new Set([...(manifest.permissions || []), 'downloads'])];
  delete manifest.optional_permissions;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

async function waitBrowserFile(name, exists, timeout = 30000) {
  const file = path.join(BROWSER_DOWNLOADS, name);
  return waitFor(async () => fs.existsSync(file) === exists, { timeout, label: `${name} exists=${exists}` });
}

async function main() {
  const productionManifest = JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION, 'manifest.json'), 'utf8'));
  record('Production keeps downloads optional',
    (productionManifest.optional_permissions || []).includes('downloads') &&
    !(productionManifest.permissions || []).includes('downloads'));

  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.rmSync(BROWSER_DOWNLOADS, { recursive: true, force: true });
  fs.mkdirSync(BROWSER_DOWNLOADS, { recursive: true });
  for (const name of ['fd-auto-ok.bin', 'fd-auto-fail.bin']) {
    for (const suffix of ['', '.aria2']) fs.rmSync(path.join(TEST_DIR, `${name}${suffix}`), { force: true });
  }
  for (const name of ['fd-auto-ok.bin', 'fd-auto-fail.bin', 'fd-auto-ok.bin.crdownload', 'fd-auto-fail.bin.crdownload']) {
    fs.rmSync(path.join(BROWSER_DOWNLOADS, name), { force: true });
  }

  buildTestExtension();
  await startServer();
  chrome = await launchChrome({ chrome: EDGE, extension: AUTO_EXTENSION, profile: PROFILE, port: PORT });
  await setDownloadBehavior();
  const worker = await waitForExtensionWorker(PORT, 'FastDownloadAutoTest');
  const extensionId = extensionIdFromTarget(worker);
  record('Auto-intercept test build loads', true, `id ${extensionId}`);

  extensionPage = await openPage(PORT, `chrome-extension://${extensionId}/popup.html`);
  await waitFor(async () => extensionPage.client.eval('typeof chrome.storage?.local?.set === "function"'), { label: 'extension storage' });
  await extensionPage.client.eval(`chrome.storage.local.set(${JSON.stringify({
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    rpcSecret: SECRET,
    downloadDir: TEST_DIR,
    split: 8,
    maxConnectionPerServer: 8,
    minSplitSize: '10M',
    autoIntercept: true,
    autoInterceptThresholdBytes: 65536,
    autoInterceptExpectedSha256: '5f7a26e1d78cd171b1aab0208da133e996c75285b94aa8ef06c6578ea0b26903'
  })})`);
  await extensionPage.client.eval(`chrome.runtime.sendMessage({type: 'fastdownload:refresh-permissions'})`);
  await sleep(800);

  const downloadPage = await openPage(PORT, 'about:blank');
  await downloadPage.client.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: BROWSER_DOWNLOADS
  }).catch(() => {});

  async function triggerDownload(triggerUrl) {
    await downloadPage.client.send('Page.navigate', { url: triggerUrl });
    await waitFor(async () => downloadPage.client.eval(`!!document.querySelector('#dl')`), { label: 'download trigger link' });
    const box = await downloadPage.client.eval(`(() => {
      const r = document.querySelector('#dl').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await downloadPage.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await downloadPage.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await downloadPage.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  // ---- Success path ----
  await triggerDownload(TRIGGER_OK);
  const okTask = await waitFor(async () => {
    const tasks = await findTask(OK_URL);
    return tasks.length === 1 ? tasks[0] : null;
  }, { timeout: 20000, label: 'aria2 task created for browser download' });
  await waitFor(async () => {
    const [task] = await findTask(OK_URL);
    return task?.status === 'complete' ? task : null;
  }, { timeout: 30000, label: 'auto-intercepted download complete' });
  // The browser fallback stays paused until the completion watcher runs.
  await extensionPage.client.eval(`chrome.runtime.sendMessage({ type: 'fastdownload:recover' })`);
  await sleep(1500);
  const okFile = path.join(TEST_DIR, 'fd-auto-ok.bin');
  const browserOk = path.join(BROWSER_DOWNLOADS, 'fd-auto-ok.bin');
  const okStorage = await extensionPage.client.eval(`chrome.storage.local.get(['lastAutoIntercept'])`);
  const browserHistoryOk = await extensionPage.client.eval(`chrome.downloads.search({}).then(items => items.filter(i => i.url.includes('/ok.bin')).length)`);
  const okTasks = await findTask(OK_URL);
  record('Browser download auto-intercepted', fs.existsSync(okFile) && !fs.existsSync(browserOk) && okTasks.length === 1,
    `aria2 file=${fs.existsSync(okFile)}, browser file=${fs.existsSync(browserOk)}, tasks=${okTasks.length}`);
  record('Auto-intercept records success and cancels browser copy',
    Boolean(okStorage.lastAutoIntercept?.ok) && Number(browserHistoryOk) === 0,
    `history entries=${browserHistoryOk}`);

  // ---- Failure path: aria2 is down, native download must survive ----
  const stop = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(ROOT, 'scripts', 'Stop-FastDownload.ps1'), '-Quiet'], { stdio: 'ignore' });
  await waitFor(async () => !(await rpcReady()), { timeout: 15000, label: 'aria2 stopped' });
  record('aria2 stopped for failure-path test', stop.status === 0);

  await triggerDownload(TRIGGER_FAIL);
  await waitFor(async () => {
    const items = await extensionPage.client.eval(`chrome.downloads.search({}).then(items => items.filter(i => i.url.includes('/fail.bin')))`);
    return items.length > 0 ? items[0] : null;
  }, { timeout: 20000, label: 'browser download created' });
  await waitBrowserFile('fd-auto-fail.bin', true, 40000);
  const failItem = await waitFor(async () => {
    const items = await extensionPage.client.eval(`chrome.downloads.search({}).then(items => items.filter(i => i.url.includes('/fail.bin')))`);
    return items.find((item) => item.state === 'complete') || null;
  }, { timeout: 30000, label: 'native download completes' }).catch(() => null);
  const failPath = path.join(BROWSER_DOWNLOADS, 'fd-auto-fail.bin');
  const failSize = fs.existsSync(failPath) ? fs.statSync(failPath).size : 0;
  const failStorage = await waitFor(async () => {
    const current = await extensionPage.client.eval('chrome.storage.local.get(["lastAutoIntercept"])');
    return current.lastAutoIntercept?.reason === 'browser-recovered' ? current : null;
  }, { timeout: 10000, label: 'browser fallback recovery status' }).catch(async () =>
    await extensionPage.client.eval('chrome.storage.local.get(["lastAutoIntercept"])'));
  record('aria2 offline leaves browser download intact',
    Boolean(failItem) && failSize === 512 * 1024,
    `state=${failItem?.state || 'unknown'}, size=${failSize}`);
  record('Browser fallback recovery is recorded',
    failStorage.lastAutoIntercept?.ok === true && failStorage.lastAutoIntercept?.reason === 'browser-recovered',
    'reason=' + (failStorage.lastAutoIntercept?.reason || 'missing'));

  const start = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(ROOT, 'scripts', 'Start-FastDownload.ps1'), '-Quiet'], { stdio: 'ignore' });
  await waitFor(rpcReady, { timeout: 25000, label: 'aria2 restarted' });
  record('aria2 restarted after failure test', start.status === 0);
}

try {
  await main();
} catch (error) {
  record('Auto-intercept E2E run', false, error.message);
  try {
    if (extensionPage) {
      const diag = await extensionPage.client.eval(`(async () => {
        const s = await chrome.storage.local.get(['autoIntercept','downloadDir','lastAutoIntercept']);
        const dl = await chrome.downloads.search({});
        return {
          storage: s,
          permission: await chrome.permissions.contains({permissions:['downloads']}),
          manifestPermissions: chrome.runtime.getManifest().permissions,
          downloads: dl.map(d => ({displayUrl: (new URL(d.url).origin + new URL(d.url).pathname), state:d.state, filename:d.filename, paused:d.paused, error:d.error})),
          href: location.href
        };
      })()`);
      console.log(`DEBUG extension=${JSON.stringify(diag)}`);
    }
  } catch (diagnosticError) {
    console.log(`DEBUG extension unavailable: ${diagnosticError.message}`);
  }
  console.log(`DEBUG requests=${JSON.stringify(serverRequests.slice(-20))}`);
  console.log(`DEBUG browserDir=${JSON.stringify(fs.existsSync(BROWSER_DOWNLOADS) ? fs.readdirSync(BROWSER_DOWNLOADS) : [])}`);
  try {
    const [active, waiting] = await Promise.all([rpc('aria2.tellActive'), rpc('aria2.tellWaiting', [0, 20])]);
    console.log(`DEBUG aria2=${JSON.stringify([...active, ...waiting].map(t => ({status:t.status, uris:(t.files||[]).flatMap(f=>(f.uris||[]).map(u=>redactUrl(u.uri)))})))}`);
  } catch {}
} finally {
  try {
    if (await rpcReady()) {
      for (const task of [...await rpc('aria2.tellActive'), ...await rpc('aria2.tellWaiting', [0, 100])]) {
        const uris = (task.files || []).flatMap((file) => (file.uris || []).map((item) => item.uri));
        if (uris.some((uri) => uri.startsWith(`http://127.0.0.1:${SERVER_PORT}/`))) {
          try { await rpc('aria2.forceRemove', [task.gid]); } catch {}
          await sleep(200);
          try { await rpc('aria2.removeDownloadResult', [task.gid]); } catch {}
        }
      }
      const stopped = await rpc('aria2.tellStopped', [0, 100]).catch(() => []);
      for (const task of stopped) {
        const uris = (task.files || []).flatMap((file) => (file.uris || []).map((item) => item.uri));
        if (uris.some((uri) => uri.startsWith('http://127.0.0.1:' + SERVER_PORT + '/'))) {
          await rpc('aria2.removeDownloadResult', [task.gid]).catch(() => {});
        }
      }
    }
  } catch {}
  if (!(await rpcReady().catch(() => false))) {
    spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(ROOT, 'scripts', 'Start-FastDownload.ps1'), '-Quiet'], { stdio: 'ignore' });
    await sleep(1500);
  }
  for (const name of ['fd-auto-ok.bin', 'fd-auto-fail.bin']) {
    for (const suffix of ['', '.aria2']) fs.rmSync(path.join(TEST_DIR, `${name}${suffix}`), { force: true });
  }
  if (extensionPage) extensionPage.client.close();
  if (browserCdp) browserCdp.close();
  if (chrome) {
    try { spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(AUTO_EXTENSION, { recursive: true, force: true });
  const failed = results.filter((result) => !result.ok);
  console.log('');
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
