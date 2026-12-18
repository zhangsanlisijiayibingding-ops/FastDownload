import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg.startsWith('--')) {
    const [key, ...rest] = arg.slice(2).split('=');
    args.set(key, rest.join('=') || process.argv[++i]);
  }
}

const ROOT = args.get('root') || path.join(process.env.LOCALAPPDATA, 'FastDownload');
const CHROME = args.get('chrome') || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(process.env.TEMP, 'fd-extension-e2e-profile-' + process.pid);
const PORT = Number(args.get('port') || 19333);
const SECRET = fs.readFileSync(path.join(ROOT, 'config', 'secret.txt'), 'utf8').trim();
const TEST_DIR = path.join(ROOT, 'tests', 'downloads');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
// Deterministic local Range server for UI tests. Core aria2 acceptance tests
// separately cover public HTTPS/HTTP files, including pause/resume.
const LOCAL = 'http://127.0.0.1:8125';
const BATCH = `${LOCAL}/batch.bin?run=1`;
const TINY = `${LOCAL}/tiny.bin?run=1`;
const ACTIVE = `${LOCAL}/active.bin?run=1`;
const RELOAD = `${LOCAL}/reload.bin?run=1`;
const LOCAL_FILES = {
  '/batch.bin': { name: 'fd-e2e-batch.bin', size: 1024 * 1024 },
  '/tiny.bin': { name: 'fd-e2e-tiny.bin', size: 4096 },
  '/active.bin': { name: 'fd-e2e-active.bin', size: 2 * 1024 * 1024 },
  '/reload.bin': { name: 'fd-e2e-reload.bin', size: 1024 * 1024 }
};
const SLOW_FILES = new Set(['fd-e2e-active.bin', 'fd-e2e-reload.bin']);

let chromeProcess = null;
let workerClient = null;
let localServer = null;
const pages = new Set();
const results = [];
let originalGlobalLimit = null;

function streamSlow(res, chunk) {
  let offset = 0;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset >= chunk.length) {
      res.end();
      return;
    }
    const part = chunk.subarray(offset, Math.min(offset + 16 * 1024, chunk.length));
    offset += part.length;
    if (res.write(part)) setTimeout(tick, 500);
    else res.once('drain', () => setTimeout(tick, 500));
  };
  tick();
}

function startLocalServer() {
  localServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, LOCAL).pathname;
    const info = LOCAL_FILES[pathname];
    if (!info) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    const body = Buffer.alloc(info.size, 0x46);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${info.name}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    const slow = SLOW_FILES.has(info.name) && req.method !== 'HEAD';
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` });
        res.end();
        return;
      }
      const chunk = body.subarray(start, end + 1);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${info.size}`,
        'Content-Length': chunk.length
      });
      if (slow) streamSlow(res, chunk);
      else res.end(req.method === 'HEAD' ? undefined : chunk);
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length });
    if (slow) streamSlow(res, body);
    else res.end(req.method === 'HEAD' ? undefined : body);
  });
  return new Promise((resolve, reject) => {
    localServer.once('error', reject);
    localServer.listen(8125, '127.0.0.1', () => resolve());
  });
}

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function rpc(method, params = []) {
  const response = await fetch('http://127.0.0.1:6800/jsonrpc', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'e2e',
      method,
      params: [`token:${SECRET}`, ...params]
    })
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // fall through
  }
  if (!response.ok || data?.error) {
    throw new Error(`RPC ${method} failed: ${data?.error?.message || `HTTP ${response.status}`}`);
  }
  return data.result;
}

async function purgeStopped() {
  try {
    const stopped = await rpc('aria2.tellStopped', [0, 200]);
    for (const task of stopped) {
      const uris = (task.files || []).flatMap((file) => (file.uris || []).map((item) => item.uri));
      if (uris.some((uri) => uri.startsWith(LOCAL + '/'))) {
        await rpc('aria2.removeDownloadResult', [task.gid]).catch(() => {});
      }
    }
  } catch {
    // preserve unrelated aria2 history
  }
}

async function setGlobalLimit(value) {
  await rpc('aria2.changeGlobalOption', [{ 'max-overall-download-limit': value }]);
}

async function tasksByUrl(url) {
  const [active, waiting] = await Promise.all([
    rpc('aria2.tellActive'),
    rpc('aria2.tellWaiting', [0, 200])
  ]);
  return [...active, ...waiting].filter((task) =>
    (task.files || []).some((file) => (file.uris || []).some((item) => item.uri === url))
  );
}

async function cancelTask(gid) {
  try {
    await rpc('aria2.forceRemove', [gid]);
  } catch {
    // already stopped
  }
  await sleep(250);
  try {
    await rpc('aria2.removeDownloadResult', [gid]);
  } catch {
    // already gone
  }
}

function isTestUri(uri) {
  return uri.startsWith(LOCAL + '/');
}

async function cleanupTasks() {
  try {
    const [active, waiting] = await Promise.all([
      rpc('aria2.tellActive'),
      rpc('aria2.tellWaiting', [0, 200])
    ]);
    for (const task of [...active, ...waiting]) {
      const uris = (task.files || []).flatMap((file) => (file.uris || []).map((item) => item.uri));
      if (uris.some(isTestUri)) {
        await cancelTask(task.gid);
      }
    }
  } catch {
    // ignore
  }

  await purgeStopped();
}

async function waitForTaskStatus(url, expectedStatuses, timeout = 45000) {
  const wanted = new Set(Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses]);
  return waitFor(async () => {
    const [active, waiting, stopped] = await Promise.all([
      rpc('aria2.tellActive'),
      rpc('aria2.tellWaiting', [0, 200]),
      rpc('aria2.tellStopped', [0, 100])
    ]);
    return [...active, ...waiting, ...stopped].find((task) =>
      wanted.has(task.status) &&
      (task.files || []).some((file) => (file.uris || []).some((item) => item.uri === url))
    ) || null;
  }, { timeout, label: `task ${url.slice(-30)} status ${[...wanted].join('/')}` });
}

async function waitText(client, selector, expected, timeout = 15000) {
  const sel = JSON.stringify(selector);
  return waitFor(async () => {
    const text = await client.eval(`document.querySelector(${sel})?.textContent || ''`);
    return String(text).includes(expected) ? text : false;
  }, { timeout, label: `${selector} contains "${expected}"` });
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

async function click(client, selector) {
  const sel = JSON.stringify(selector);
  await client.eval(`(() => {
    const el = document.querySelector(${sel});
    if (!el) throw new Error('missing ${selector}');
    el.click();
    return true;
  })()`);
}

async function openExtensionPage(id, page) {
  const opened = await openPage(PORT, `chrome-extension://${id}/${page}`);
  pages.add(opened);
  return opened;
}

async function screenshot(client, name, { width, height, dark = false, fullPage = false } = {}) {
  if (width && height) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false
    });
  }
  await client.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]
  });
  await sleep(250);
  let clip = null;
  if (fullPage) {
    const metrics = await client.send('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    clip = { x: 0, y: 0, width: size.width, height: size.height };
  }
  const file = path.join(SHOTS, name);
  await client.screenshot(file, clip);
  console.log(`Screenshot: ${file}`);
}

async function main() {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const info of Object.values(LOCAL_FILES)) {
    for (const suffix of ['', '.aria2']) {
      fs.rmSync(path.join(TEST_DIR, info.name + suffix), { force: true });
    }
  }
  const globalOptions = await rpc('aria2.getGlobalOption');
  originalGlobalLimit = String(globalOptions['max-overall-download-limit'] || '0');
  await startLocalServer();
  await cleanupTasks();
  await setGlobalLimit('0');

  chromeProcess = await launchChrome({ chrome: CHROME, extension: EXTENSION, profile: PROFILE, port: PORT });
  const worker = await waitForExtensionWorker(PORT);
  const extensionId = extensionIdFromTarget(worker);
  record('Unpacked MV3 extension loads', true, `id ${extensionId}`);

  workerClient = await Cdp.connect(worker.webSocketDebuggerUrl);
  await workerClient.send('Runtime.enable');

  // ---- Options page: save settings and test connection ----
  const options = await openExtensionPage(extensionId, 'options.html');
  await waitFor(async () => options.client.eval(`!!document.querySelector('#rpcUrl')`), { label: 'options form' });
  await waitFor(async () => {
    const text = await options.client.eval(`document.querySelector('#heroStatusText')?.textContent || ''`);
    return text.includes('未配置') || text.includes('在线');
  }, { timeout: 10000, label: 'options initialization' });
  await setValue(options.client, '#rpcUrl', 'http://127.0.0.1:6800/jsonrpc');
  await setValue(options.client, '#rpcSecret', SECRET);
  const secretLength = Number(await options.client.eval(`document.querySelector('#rpcSecret').value.length`));
  if (secretLength !== SECRET.length) throw new Error('Secret field was overwritten by page initialization');
  await setValue(options.client, '#downloadDir', TEST_DIR);
  await setValue(options.client, '#split', '8');
  await setValue(options.client, '#maxConnection', '8');
  await setValue(options.client, '#minSplitSize', '10M');
  const storedBefore = await options.client.eval(`chrome.storage.local.get(['rpcSecret','downloadDir'])`);
  record('Secret is not hardcoded before save', !storedBefore.rpcSecret);
  await click(options.client, '#saveButton');
  await waitText(options.client, '#saveHint', '已保存', 15000);
  const storedAfter = await options.client.eval(`chrome.storage.local.get(['rpcSecret','downloadDir','split'])`);
  record('Settings saved to chrome.storage.local', Boolean(storedAfter.rpcSecret) && storedAfter.downloadDir === TEST_DIR && Number(storedAfter.split) === 8);
  await waitText(options.client, '#heroStatus', '在线', 15000);
  record('Options page connection test', true, await options.client.eval(`document.querySelector('#heroStatusText').textContent`));
  await screenshot(options.client, 'options-light.png', { width: 1000, height: 900 });
  await screenshot(options.client, 'options-dark.png', { width: 1000, height: 900, dark: true });
  await options.client.eval(`document.querySelector('#autoTitle').scrollIntoView({ block: 'start' })`);
  await sleep(300);
  await screenshot(options.client, 'options-auto-light.png', { width: 1000, height: 900 });

  // ---- Popup: batch add, duplicate detection, task table ----
  const popup = await openExtensionPage(extensionId, 'popup.html');
  await popup.client.send('Emulation.setDeviceMetricsOverride', {
    width: 420, height: 600, deviceScaleFactor: 1, mobile: false
  });
  await waitText(popup.client, '#statusText', '在线', 15000);
  record('Popup shows aria2 online', true);
  await setValue(popup.client, '#urlInput', `${BATCH}\n${TINY}`);
  await click(popup.client, '#addButton');
  await waitText(popup.client, '#message', '已添加 2 个', 30000);
  await waitFor(async () => Number(await popup.client.eval(`document.querySelectorAll('.task').length`)) >= 2, {
    timeout: 20000, label: 'two task cards'
  });
  const taskCount = Number(await popup.client.eval(`document.querySelectorAll('.task').length`));
  record('Batch add two links', taskCount >= 2, `${taskCount} task card(s)`);
  await waitForTaskStatus(BATCH, 'complete');
  await waitForTaskStatus(TINY, 'complete');
  await waitFor(async () => {
    // Pre-existing failed tasks from the user's real aria2 history may be
    // visible in the popup; assert only the two test tasks and their badges.
    return await popup.client.eval(`(() => {
      const names = ['fd-e2e-batch.bin', 'fd-e2e-tiny.bin'];
      return names.every((name) => {
        const card = [...document.querySelectorAll('.task')].find((item) =>
          item.querySelector('.task-name')?.textContent.includes(name)
        );
        return card && card.querySelector('.badge')?.textContent === '已完成';
      });
    })()`);
  }, { timeout: 45000, label: 'batch downloads complete without failure' });
  record('Progress/status rendering', true, 'both batch tasks completed');

  await purgeStopped();
  // Durable history intentionally keeps completed records after aria2's stopped
  // result is removed. Delete only these two test records through per-record
  // UI; never click the global clear-history action against production RPC.
  await waitFor(async () => {
    const text = await popup.client.eval(`document.body.innerText`);
    return text.includes('fd-e2e-batch.bin') && text.includes('已完成');
  }, { timeout: 15000, label: 'durable history retained after aria2 purge' });
  record('Durable history retains completed rows after aria2 stop-result purge', true);
  await popup.client.eval(`window.confirm = () => true; true`);
  for (const testName of ['fd-e2e-batch.bin', 'fd-e2e-tiny.bin']) {
    await popup.client.eval(`(() => {
      const card = [...document.querySelectorAll('.task')].find((item) =>
        item.querySelector('.task-name')?.textContent.includes(${JSON.stringify(testName)})
      );
      if (!card) throw new Error('missing test card ${testName}');
      const button = card.querySelector('[data-action="delete-history"], [data-action="clear"]');
      if (!button) throw new Error('missing per-record delete action for ${testName}');
      button.click();
      return true;
    })()`);
    await waitFor(async () => await popup.client.eval(`![...document.querySelectorAll('.task')].some((item) =>
      item.querySelector('.task-name')?.textContent.includes(${JSON.stringify(testName)})
    )`), { timeout: 15000, label: `${testName} removed by per-record delete` });
  }
  record('Per-record delete removes only this test run records without global clear', true);

  await setGlobalLimit('200K');
  await setValue(popup.client, '#urlInput', ACTIVE);
  await click(popup.client, '#addButton');
  await waitFor(async () => {
    const text = await popup.client.eval(`document.body.innerText`);
    return text.includes('fd-e2e-active.bin') && text.includes('下载中');
  }, { timeout: 30000, label: 'throttled task active' });

  await setValue(popup.client, '#urlInput', ACTIVE);
  await click(popup.client, '#addButton');
  await waitText(popup.client, '#message', '跳过 1 个重复任务', 20000);
  record('Duplicate active task is skipped', true);
  await waitFor(async () => {
    return await popup.client.eval(`(() => {
      const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
      if (!card) return false;
      const side = card.querySelector('.meta-side').textContent;
      const width = parseFloat(card.querySelector('.progress-fill').style.width) || 0;
      return card.querySelector('.badge').textContent === '下载中' && side.includes('剩余') && width > 0;
    })()`);
  }, { timeout: 45000, label: 'live progress and ETA' });
  const meta = await popup.client.eval(`(() => {
    const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
    if (!card) return null;
    return {
      name: card.querySelector('.task-name').textContent,
      badge: card.querySelector('.badge').textContent,
      meta: card.querySelector('.meta-main').textContent,
      side: card.querySelector('.meta-side').textContent,
      width: card.querySelector('.progress-fill').style.width
    };
  })()`);
  const hasLiveFields = meta && meta.badge === '下载中' && /%/.test(meta.meta) && /剩余/.test(meta.side) && parseFloat(meta.width) > 0;
  record('Live percentage, speed and ETA', Boolean(hasLiveFields), meta ? `${meta.meta} | ${meta.side}` : 'card missing');

  await popup.client.eval(`(() => {
    const input = document.querySelector('#urlInput');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#message').classList.add('hidden');
    return true;
  })()`);
  await screenshot(popup.client, 'popup-light.png', { width: 420, height: 600 });
  await screenshot(popup.client, 'popup-dark.png', { width: 420, height: 600, dark: true });

  await popup.client.eval(`(() => {
    const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
    card.querySelector('[data-action="pause"]').click();
    return true;
  })()`);
  await waitFor(async () => {
    return await popup.client.eval(`(() => {
      const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
      return card?.querySelector('.badge')?.textContent === '已暂停';
    })()`);
  }, { timeout: 20000, label: 'UI pause' });
  record('UI pause works', true);

  await popup.client.eval(`(() => {
    const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
    card.querySelector('[data-action="unpause"]').click();
    return true;
  })()`);
  await waitFor(async () => {
    return await popup.client.eval(`(() => {
      const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
      return card?.querySelector('.badge')?.textContent === '下载中';
    })()`);
  }, { timeout: 25000, label: 'UI resume' });
  record('UI resume works', true);

  // Cancel the active card through the popup (confirm is auto-accepted for the test).
  await popup.client.eval(`window.confirm = () => true`);
  await popup.client.eval(`(() => {
    const card = [...document.querySelectorAll('.task')].find((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'));
    card.querySelector('[data-action="cancel"]').click();
    return true;
  })()`);
  await waitFor(async () => {
    return await popup.client.eval(`![...document.querySelectorAll('.task')].some((c) => c.querySelector('.task-name')?.textContent.includes('fd-e2e-active.bin'))`);
  }, { timeout: 25000, label: 'UI cancel' });
  record('UI cancel works', true);
  await setGlobalLimit('0');

  // ---- Extension reload: tasks are re-read from aria2 ----
  await setGlobalLimit('200K');
  await setValue(popup.client, '#urlInput', RELOAD);
  await click(popup.client, '#addButton');
  await waitFor(async () => (await popup.client.eval(`document.body.innerText`)).includes('fd-e2e-reload.bin'), {
    timeout: 30000, label: 'reload test task'
  });
  try {
    await popup.client.eval('chrome.runtime.reload(); true', { awaitPromise: false });
  } catch {
    // The page context is expected to disappear.
  }
  await sleep(1200);
  const workerAfterReload = await waitForExtensionWorker(PORT);
  const idAfterReload = extensionIdFromTarget(workerAfterReload);
  record('Extension reload keeps same id', idAfterReload === extensionId, idAfterReload);
  const popup2 = await openExtensionPage(extensionId, 'popup.html');
  await waitText(popup2.client, '#statusText', '在线', 15000);
  await waitFor(async () => (await popup2.client.eval(`document.body.innerText`)).includes('fd-e2e-reload.bin'), {
    timeout: 30000, label: 'task restored after extension reload'
  });
  record('Task state survives extension reload', true);
  await setGlobalLimit('0');

  await cleanupTasks();
  await popup2.client.eval(`chrome.storage.local.get(['autoIntercept'])`).then((s) => {
    record('Auto-intercept remains default off', s.autoIntercept !== true);
  });

  const pageExceptions = [];
  for (const page of pages) pageExceptions.push(...page.client.exceptions);
  if (workerClient) pageExceptions.push(...workerClient.exceptions);
  record('No extension runtime exceptions', pageExceptions.length === 0, pageExceptions.slice(0, 2).join('; '));
}

try {
  await main();
} catch (error) {
  record('E2E test run', false, error.message);
  for (const page of pages) {
    try {
      const href = await page.client.eval('location.href');
      const text = await page.client.eval('document.body?.innerText?.slice(0, 300) || ""');
      const hint = await page.client.eval(`document.querySelector('#saveHint')?.textContent || ''`);
      const result = await page.client.eval(`document.querySelector('#testResult')?.textContent || ''`);
      console.log(`DEBUG page ${page.target.id} href=${href} text=${JSON.stringify(text)}`);
      console.log(`DEBUG saveHint=${JSON.stringify(hint)} testResult=${JSON.stringify(result)}`);
      console.log(`DEBUG console=${JSON.stringify(page.client.console.slice(-8))}`);
      console.log(`DEBUG exceptions=${JSON.stringify(page.client.exceptions.slice(-5))}`);
    } catch (diagnosticError) {
      console.log(`DEBUG page ${page.target.id} unavailable: ${diagnosticError.message}`);
    }
  }
  if (workerClient) {
    console.log(`DEBUG worker exceptions=${JSON.stringify(workerClient.exceptions.slice(-5))}`);
    try {
      const info = await workerClient.eval(`(async () => {
        const manifest = chrome.runtime.getManifest();
        const url = chrome.runtime.getURL('options.html');
        let fetched = null;
        try { const r = await fetch(url); fetched = r.status + ':' + (await r.text()).length; } catch (e) { fetched = 'ERR ' + e.message; }
        return { id: chrome.runtime.id, name: manifest.name, version: manifest.version, url, fetched };
      })()`);
      console.log(`DEBUG worker info=${JSON.stringify(info)}`);
    } catch (error) {
      console.log(`DEBUG worker eval failed: ${error.message}`);
    }
  }
} finally {
  await cleanupTasks().catch(() => {});
  if (originalGlobalLimit !== null) await setGlobalLimit(originalGlobalLimit).catch(() => {});
  for (const page of pages) {
    page.client.close();
    await closeTarget(PORT, page.target.id).catch(() => {});
  }
  if (workerClient) workerClient.close();
  if (chromeProcess) {
    try {
      spawnSync('taskkill', ['/PID', String(chromeProcess.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  }
  for (const info of Object.values(LOCAL_FILES)) {
    for (const suffix of ['', '.aria2']) {
      fs.rmSync(path.join(TEST_DIR, `${info.name}${suffix}`), { force: true });
    }
  }
  if (localServer) {
    await new Promise((resolve) => localServer.close(resolve));
  }
  await sleep(500);
  const failed = results.filter((result) => !result.ok);
  console.log('');
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
