// FastDownload 1.1.1 isolated Edge E2E:
// - fresh-profile options UI has "保留服务器文件修改时间" unchecked by default;
// - saving/toggling the option persists to chrome.storage.local;
// - popup manual download passes decoded `out` and remote-time=false even when
//   the existing aria2.conf has remote-time=true (1.1.0 upgrade scenario);
// - enabling the option preserves server Last-Modified on new downloads.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Aria2Client } from '../extension/lib/aria2.js';
import { decodedUrlFileName } from '../extension/lib/filename.js';
import {
  closeTarget,
  extensionIdFromTarget,
  launchChrome,
  openPage,
  sleep,
  waitFor,
  waitForExtensionWorker
} from './cdp.mjs';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-filename-time-e2e-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const DOWNLOADS = path.join(ROOT, 'downloads');
const SESSION = path.join(ROOT, 'session.txt');
const ARIA2_CONF = path.join(ROOT, 'aria2.conf');
const SECRET = crypto.randomBytes(24).toString('hex');
const SERVER_TIME = new Date('2024-05-06T07:08:09Z');
const results = [];
const targets = [];
let browser = null;
let aria2 = null;
let httpServer = null;
let rpcPort = 0;
let httpPort = 0;
let cdpPort = 0;
let extensionId = '';
let aria2Stderr = '';

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' — ' + detail : ''}`);
}
async function test(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error?.message || String(error));
  }
}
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
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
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

try {
  assert.ok(fs.existsSync(EDGE), `Edge not found: ${EDGE}`);
  assert.ok(fs.existsSync(ARIA2_SOURCE), `aria2 binary not found: ${ARIA2_SOURCE}`);
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  fs.writeFileSync(SESSION, '');
  rpcPort = await freePort();
  httpPort = await freePort();
  cdpPort = await freePort();

  const body = crypto.randomBytes(8192);
  httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': body.length,
      'Accept-Ranges': 'bytes',
      'Last-Modified': SERVER_TIME.toUTCString()
    };
    if (pathName.startsWith('/cd/')) {
      headers['Content-Disposition'] = "attachment; filename=\"server-fallback.txt\"; filename*=UTF-8''%E6%9C%8D%E5%8A%A1%E5%99%A8%E5%90%8D.txt";
    } else if (pathName.startsWith('/cdpct/')) {
      headers['Content-Disposition'] = 'attachment;filename=%E9%BA%A6%E6%A9%98V7%E4%B8%93%E7%94%A8%E5%B5%8C%E5%85%A5%E5%BC%8F_1.0.pt';
    } else if (!pathName.startsWith('/files/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise((resolve) => httpServer.listen(httpPort, '127.0.0.1', resolve));

  fs.writeFileSync(ARIA2_CONF, [
    'enable-rpc=true',
    'rpc-listen-all=false',
    `rpc-listen-port=${rpcPort}`,
    `rpc-secret=${SECRET}`,
    `dir=${DOWNLOADS}`,
    `save-session=${SESSION}`,
    `input-file=${SESSION}`,
    'save-session-interval=30',
    'force-save=false',
    'continue=true',
    'allow-overwrite=false',
    'auto-file-renaming=true',
    'max-concurrent-downloads=2',
    'file-allocation=none',
    'disable-ipv6=true',
    'quiet=true',
    'max-tries=1',
    'split=1',
    'max-connection-per-server=1',
    'min-split-size=1M',
    // Simulate an upgraded 1.1.0 config whose global default was true.
    'remote-time=true',
    'content-disposition-default-utf8=true'
  ].join('\n'));
  aria2 = spawn(ARIA2_SOURCE, [`--conf-path=${ARIA2_CONF}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
      http_proxy: '', https_proxy: '', all_proxy: ''
    }
  });
  aria2.stderr?.on('data', (chunk) => { aria2Stderr = (aria2Stderr + chunk.toString()).slice(-2000); });
  const rpc = new Aria2Client({ rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`, rpcSecret: SECRET });
  await waitFor(async () => { try { await rpc.getVersion(); return true; } catch { return false; } }, { timeout: 15000, label: 'temp aria2 RPC' });

  browser = await launchChrome({ chrome: EDGE, extension: EXTENSION, profile: PROFILE, port: cdpPort });
  const worker = await waitForExtensionWorker(cdpPort, 'FastDownload');
  extensionId = extensionIdFromTarget(worker);

  const openExtensionPage = async (page) => {
    const opened = await openPage(cdpPort, `chrome-extension://${extensionId}/${page}`);
    targets.push(opened.target.id);
    return opened;
  };
  const options = await openExtensionPage('options.html');
  await waitFor(async () => await options.client.eval(`(() => {
    const secret = document.querySelector('#rpcSecret');
    const url = document.querySelector('#rpcUrl');
    const status = document.querySelector('#heroStatusText');
    return Boolean(secret && url && status) && url.value === 'http://127.0.0.1:6800/jsonrpc' && status.textContent === '未配置 Secret';
  })()`), { timeout: 15000, label: 'options page initialized' });
  const saveAndWait = async () => {
    await click(options.client, '#saveButton');
    await waitFor(async () => await options.client.eval(`(() => {
      const btn = document.querySelector('#saveButton');
      const hint = document.querySelector('#saveHint')?.textContent || '';
      return Boolean(btn) && !btn.disabled && hint.startsWith('已保存');
    })()`), { timeout: 15000, label: 'options save completed' });
  };

  await test('fresh options page shows preserve-server-time option unchecked by default', async () => {
    const state = await options.client.eval(`(() => {
      const el = document.querySelector('#preserveRemoteTime');
      const label = el?.closest('label')?.innerText || '';
      return { exists: Boolean(el), checked: Boolean(el?.checked), label };
    })()`);
    assert.equal(state.exists, true);
    assert.equal(state.checked, false);
    assert.ok(state.label.includes('保留服务器文件修改时间'));
    assert.ok(state.label.includes('默认关闭'));
    const stored = await options.client.eval(`chrome.storage.local.get(['preserveRemoteTime']).then((v) => v.preserveRemoteTime)`);
    assert.equal(stored, undefined);
    return 'checkbox exists, label accurate, default unchecked (legacy storage key absent)';
  });

  await test('saving settings persists checkbox true and back to false', async () => {
    await setValue(options.client, '#rpcUrl', `http://127.0.0.1:${rpcPort}/jsonrpc`);
    await setValue(options.client, '#rpcSecret', SECRET);
    await setValue(options.client, '#downloadDir', DOWNLOADS);
    await saveAndWait();
    await waitFor(async () => await options.client.eval(`chrome.storage.local.get(['downloadDir','preserveRemoteTime','rpcUrl']).then((v) => v.downloadDir === ${JSON.stringify(DOWNLOADS)} && v.preserveRemoteTime === false && v.rpcUrl === ${JSON.stringify(`http://127.0.0.1:${rpcPort}/jsonrpc`)})`), { timeout: 15000, label: 'default settings saved' });

    await click(options.client, '#preserveRemoteTime');
    assert.equal(await options.client.eval(`document.querySelector('#preserveRemoteTime').checked`), true);
    await saveAndWait();
    await waitFor(async () => await options.client.eval(`chrome.storage.local.get(['rpcSecret','preserveRemoteTime']).then((v) => v.rpcSecret === ${JSON.stringify(SECRET)} && v.preserveRemoteTime === true)`), { timeout: 10000, label: 'preserveRemoteTime true saved' });

    await click(options.client, '#resetParams');
    assert.equal(await options.client.eval(`document.querySelector('#preserveRemoteTime').checked`), false);
    await saveAndWait();
    await waitFor(async () => await options.client.eval(`chrome.storage.local.get(['preserveRemoteTime']).then((v) => v.preserveRemoteTime === false)`), { timeout: 10000, label: 'preserveRemoteTime false saved' });
    return 'save true -> persisted; reset/save false -> unchecked and persisted';
  });

  let popup = await openExtensionPage('popup.html');
  await popup.client.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 600, deviceScaleFactor: 1, mobile: false });
  await waitFor(async () => await popup.client.eval(`document.querySelector('#statusText')?.textContent === '在线'`), { timeout: 15000, label: 'popup online' });

  const submitFromPopup = async (url, expectedName) => {
    await setValue(popup.client, '#urlInput', url);
    await click(popup.client, '#addButton');
    const target = path.join(DOWNLOADS, expectedName);
    await waitFor(() => fs.existsSync(target) && fs.statSync(target).size === body.length, { timeout: 15000, label: `downloaded ${expectedName}` });
    return target;
  };

  await test('popup download uses decoded filename and local mtime despite legacy aria2 remote-time=true', async () => {
    const before = Date.now();
    const url = `http://127.0.0.1:${httpPort}/files/%E6%B5%8B%E8%AF%95%20%E6%96%87%E4%BB%B6%20%231.bin`;
    const expectedName = '测试 文件 #1.bin';
    const file = await submitFromPopup(url, expectedName);
    const after = Date.now();
    assert.equal(sha256(fs.readFileSync(file)), sha256(body));
    const mtime = fs.statSync(file).mtimeMs;
    assert.ok(mtime >= before - 2000 && mtime <= after + 5000, `expected local mtime, got ${new Date(mtime).toISOString()}`);
    assert.ok(Math.abs(mtime - SERVER_TIME.getTime()) > 24 * 3600 * 1000, 'must not use server mtime by default');
    assert.equal(fs.readdirSync(DOWNLOADS).some((name) => name.includes('%E6') || name.includes('%20')), false);
    const stopped = await rpc.tellStopped(0, 20);
    const task = stopped.find((item) => (item.files || []).some((f) => String(f.path || '').endsWith(expectedName)));
    assert.ok(task, 'aria2 task stores decoded path');
    return `${expectedName}; mtime local=${new Date(mtime).toISOString()}`;
  });

  await test('server Content-Disposition filename takes priority over decoded URL filename', async () => {
    const url = `http://127.0.0.1:${httpPort}/cd/%E6%B5%8B%E8%AF%95.txt`;
    const expectedName = '服务器名.txt';
    const file = await submitFromPopup(url, expectedName);
    assert.equal(sha256(fs.readFileSync(file)), sha256(body));
    assert.equal(fs.existsSync(path.join(DOWNLOADS, '测试.txt')), false, 'URL-derived name must not override server filename');
    return `server filename used: ${expectedName}`;
  });

  await test('percent-encoded plain Content-Disposition filename is decoded for real downloads', async () => {
    const url = `http://127.0.0.1:${httpPort}/cdpct/plain.pt`;
    const expectedName = '麦橘V7专用嵌入式_1.0.pt';
    const file = await submitFromPopup(url, expectedName);
    assert.equal(sha256(fs.readFileSync(file)), sha256(body));
    assert.equal(fs.existsSync(path.join(DOWNLOADS, '%E9%BA%A6%E6%A9%98V7%E4%B8%93%E7%94%A8%E5%B5%8C%E5%85%A5%E5%BC%8F_1.0.pt')), false);
    return `decoded server filename: ${expectedName}`;
  });

  await test('long percent-encoded URL filename is truncated while preserving its extension', async () => {
    const url = `http://127.0.0.1:${httpPort}/files/${'a'.repeat(140)}%20.bin`;
    const expectedName = decodedUrlFileName(url);
    assert.ok(expectedName.length <= 120 && expectedName.endsWith('.bin'));
    const before = Date.now();
    const file = await submitFromPopup(url, expectedName);
    const after = Date.now();
    assert.equal(path.basename(file), expectedName);
    assert.equal(path.basename(file).endsWith('.bin'), true);
    assert.equal(path.basename(file).includes('%'), false);
    const mtime = fs.statSync(file).mtimeMs;
    assert.ok(mtime >= before - 2000 && mtime <= after + 5000, `expected local mtime for truncated file, got ${new Date(mtime).toISOString()}`);
    return `truncated to ${path.basename(file).length} chars with .bin extension preserved`;
  });

  await popup.client.eval(`chrome.storage.local.set({ preserveRemoteTime: true }).then(() => true)`);
  await closeTarget(cdpPort, popup.target.id).catch(() => {});
  popup = await openExtensionPage('popup.html');
  await waitFor(async () => await popup.client.eval(`document.querySelector('#statusText')?.textContent === '在线'`), { timeout: 15000, label: 'popup online after option' });

  await test('with preserve option enabled, popup download keeps server Last-Modified and decoded name', async () => {
    const url = `http://127.0.0.1:${httpPort}/files/caf%C3%A9%20%E2%9C%93.txt`;
    const expectedName = 'café ✓.txt';
    const file = await submitFromPopup(url, expectedName);
    assert.equal(sha256(fs.readFileSync(file)), sha256(body));
    const mtime = fs.statSync(file).mtimeMs;
    assert.ok(Math.abs(mtime - SERVER_TIME.getTime()) < 2000, `expected server mtime, got ${new Date(mtime).toISOString()}`);
    return `${expectedName}; server mtime=${new Date(mtime).toISOString()}`;
  });
} catch (error) {
  record('Filename/time E2E run', false, error?.message || String(error));
} finally {
  for (const id of targets) await closeTarget(cdpPort, id).catch(() => {});
  if (browser?.pid) {
    spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  }
  if (aria2?.pid) {
    try { await rpc?.call('aria2.forceShutdown', [], { timeoutMs: 2000 }); } catch {}
    await sleep(300);
    try { if (aria2.exitCode === null) aria2.kill(); } catch {}
  }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  await sleep(500);
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length && aria2Stderr.trim()) console.log('aria2 stderr tail:', aria2Stderr.trim().slice(-800));
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
