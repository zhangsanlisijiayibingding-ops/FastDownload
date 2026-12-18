import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
const SOURCE_EXTENSION = path.join(process.cwd(), 'extension');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-history-ui-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const PORT = 9461;
const SERVER = 'e'.repeat(64);
const now = Date.now();
const results = [];
let browser = null;
const pages = [];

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
function historyRecord(id, fileName) {
  return {
    id,
    gid: `gid-${id}`,
    serverFingerprint: SERVER,
    fileName,
    displayUrl: `https://example.com/…/${fileName}`,
    urlFingerprint: 'f'.repeat(64),
    totalLength: 2048,
    completedLength: 2048,
    status: 'complete',
    errorCode: null,
    errorMessage: null,
    startedAt: 0,
    finishedAt: now,
    observedAt: now
  };
}
async function openExtensionPage(extensionId, page) {
  const opened = await openPage(PORT, `chrome-extension://${extensionId}/${page}`);
  pages.push(opened.target.id);
  return opened;
}
async function waitForTaskCount(client, expected) {
  await waitFor(async () => Number(await client.eval(`document.querySelectorAll('.task').length`)) === expected, {
    timeout: 15000, label: `task count ${expected}`
  });
}
async function waitForText(client, selector, text) {
  await waitFor(async () => String(await client.eval(`document.querySelector(${JSON.stringify(selector)})?.textContent || ''`)).includes(text), {
    timeout: 15000, label: `${selector} contains ${text}`
  });
}

try {
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });
  browser = await launchChrome({ chrome: EDGE, extension: EXTENSION, profile: PROFILE, port: PORT });
  const worker = await waitForExtensionWorker(PORT, 'FastDownload');
  const extensionId = extensionIdFromTarget(worker);

  const options = await openExtensionPage(extensionId, 'options.html');
  // Let background initializeHistory() finish before seeding the test fixture,
  // otherwise its initial empty write could race with the fixture.
  await waitFor(async () => {
    const value = await options.client.eval(`chrome.storage.local.get('fastDownloadHistory').then((result) => result.fastDownloadHistory)`);
    return value?.schemaVersion === 2 && Array.isArray(value.records);
  }, { timeout: 15000, label: 'background history initialization' });
  await options.client.eval(`chrome.storage.local.set({
    rpcUrl: 'http://127.0.0.1:19998/jsonrpc',
    rpcSecret: 'ui-test-secret',
    autoIntercept: false,
    fastDownloadHistory: {
      schemaVersion: 1,
      records: [
        ${JSON.stringify(historyRecord('ui-history-record-1', 'history-demo.zip'))},
        ${JSON.stringify({ ...historyRecord('ui-history-record-2', 'second-demo.bin'), status: 'error', errorMessage: 'HTTP 403 Authorization: [已隐藏]' })}
      ],
      tombstones: []
    }
  })`);
  await closeTarget(PORT, options.target.id);
  await sleep(150);

  let popup = await openExtensionPage(extensionId, 'popup.html');
  await popup.client.send('Emulation.setDeviceMetricsOverride', {
    width: 420, height: 600, deviceScaleFactor: 1, mobile: false
  });

  await test('offline popup renders persisted history before/without aria2 RPC', async () => {
    await waitForTaskCount(popup.client, 2);
    const body = await popup.client.eval('document.body.innerText');
    assert.match(body, /history-demo\.zip/);
    assert.match(body, /second-demo\.bin/);
    assert.match(body, /已完成/);
    assert.match(body, /失败/);
    const offline = await popup.client.eval(`!document.querySelector('#offlineBanner').classList.contains('hidden') || document.querySelector('#statusText').textContent !== '在线'`);
    assert.equal(offline, true);
    return '2 local history rows visible while RPC is unreachable';
  });

  await test('history-only rows expose only safe actions and no pause/resume', async () => {
    const actions = await popup.client.eval(`[...document.querySelectorAll('.task [data-action]')].map((button) => button.dataset.action)`);
    assert.ok(actions.includes('details'));
    assert.ok(actions.includes('copy'));
    assert.ok(actions.includes('delete-history'));
    assert.ok(!actions.includes('pause'));
    assert.ok(!actions.includes('unpause'));
    assert.ok(!actions.includes('cancel'));
    const historyFlags = await popup.client.eval(`[...document.querySelectorAll('.task')].map((node) => node.dataset.history)`);
    assert.ok(historyFlags.every((flag) => flag === 'true'));
    return 'details/copy/delete-history only';
  });

  await test('filename search filters history without touching storage', async () => {
    await popup.client.eval(`(() => {
      const input = document.querySelector('#historySearch');
      input.value = 'not-present';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitForTaskCount(popup.client, 0);
    const empty = await popup.client.eval('document.body.innerText');
    assert.match(empty, /没有匹配的记录/);
    await popup.client.eval(`(() => {
      const input = document.querySelector('#historySearch');
      input.value = 'history';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitForTaskCount(popup.client, 1);
    const body = await popup.client.eval('document.body.innerText');
    assert.match(body, /history-demo\.zip/);
    assert.doesNotMatch(body, /second-demo\.bin/);
    return 'search matches filename only';
  });

  await test('closing and reopening the popup restores persisted history', async () => {
    const closedId = popup.target.id;
    await closeTarget(PORT, closedId);
    popup = await openExtensionPage(extensionId, 'popup.html');
    await waitForTaskCount(popup.client, 2);
    const body = await popup.client.eval('document.body.innerText');
    assert.match(body, /history-demo\.zip/);
    assert.match(body, /second-demo\.bin/);
    return 'new popup instance reads the same local history';
  });

  await test('single history deletion removes the record and keeps its tombstone', async () => {
    await popup.client.eval('window.confirm = () => true');
    await popup.client.eval(`document.querySelector('.task [data-action="delete-history"]').click()`);
    await waitFor(async () => {
      const stored = await popup.client.eval(`chrome.storage.local.get('fastDownloadHistory').then((value) => value.fastDownloadHistory)`);
      return stored?.records?.length === 1;
    }, { timeout: 15000, label: 'single history delete' });
    const stored = await popup.client.eval(`chrome.storage.local.get('fastDownloadHistory').then((value) => value.fastDownloadHistory)`);
    assert.equal(stored.records.length, 1);
    assert.equal(stored.tombstones.length, 1);
    await waitForTaskCount(popup.client, 1);
    return 'one record removed, one tombstone retained';
  });

  await test('clear-all removes local history via background without touching active tasks/files APIs', async () => {
    await popup.client.eval('window.confirm = () => true');
    await popup.client.eval(`document.querySelector('#clearHistory').click()`);
    await waitFor(async () => {
      const stored = await popup.client.eval(`chrome.storage.local.get('fastDownloadHistory').then((value) => value.fastDownloadHistory)`);
      return stored?.records?.length === 0;
    }, { timeout: 15000, label: 'clear all history' });
    const stored = await popup.client.eval(`chrome.storage.local.get('fastDownloadHistory').then((value) => value.fastDownloadHistory)`);
    assert.equal(stored.records.length, 0);
    assert.equal(stored.pendingClear, true);
    assert.ok(stored.tombstones.length >= 2);
    const settings = await popup.client.eval(`chrome.storage.local.get(['rpcSecret']).then((value) => value)`);
    assert.equal(settings.rpcSecret, 'ui-test-secret');
    const notice = await popup.client.eval(`document.querySelector('#historyNotice')?.textContent || ''`);
    assert.match(notice, /历史已清空/);
    assert.match(notice, /旧的已停止记录/);
    assert.match(notice, /离线或清理期间完成/);
    await waitForTaskCount(popup.client, 0);
    return 'history cleared with offline-degradation notice; settings preserved';
  });

  const failed = results.filter((result) => !result.ok);
  console.log('');
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
} finally {
  for (const id of pages) await closeTarget(PORT, id).catch(() => {});
  if (browser?.pid) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try { browser.kill('SIGKILL'); } catch {}
    }
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
}
