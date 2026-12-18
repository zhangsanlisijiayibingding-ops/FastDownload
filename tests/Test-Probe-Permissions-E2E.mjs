import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  closeTarget,
  extensionIdFromTarget,
  launchChrome,
  openPage,
  waitForExtensionWorker
} from './cdp.mjs';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SOURCE_EXTENSION = process.env.FD_EXTENSION
  ? path.resolve(process.env.FD_EXTENSION)
  : path.join(process.cwd(), 'extension');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-probe-perm-e2e-'));
const EXTENSION = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, 'profile');
const PORT = 9473;
const results = [];
const targets = [];
let browser = null;
let permitted = null;
let other = null;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' - ' + detail : ''}`);
}

function makeServer(host, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, host, () => resolve(server));
  });
}

async function probeFromPage(client, url) {
  const script = '(async () => { const mod = await import(chrome.runtime.getURL("lib/http-resume.js")); return await mod.probeHttpResource(' + JSON.stringify(url) + '); })()';
  return await client.eval(script);
}

try {
  fs.cpSync(SOURCE_EXTENSION, EXTENSION, { recursive: true });

  const permittedRequests = [];
  const otherRequests = [];
  let sameTargetCount = 0;
  permitted = await makeServer('127.0.0.1', (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    permittedRequests.push({ path: pathname, method: req.method, headers: { ...req.headers } });
    if (pathname === '/set-cookie') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'probe_cookie=secret-cookie-value; Path=/; SameSite=Lax',
        'Cache-Control': 'no-store'
      });
      res.end('<!doctype html><title>cookie</title>ok');
      return;
    }
    if (pathname === '/redirect-same') {
      res.writeHead(302, { Location: '/same-target', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (pathname === '/redirect-cross') {
      const target = 'http://127.0.0.2:' + other.address().port + '/other-target';
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (pathname === '/same-target') sameTargetCount += 1;
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes 0-0/16',
      'Content-Length': '1',
      ETag: '"probe-v1"',
      'Cache-Control': 'no-store'
    });
    res.end(Buffer.from([0x42]));
  });
  other = await makeServer('127.0.0.2', (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.2').pathname;
    otherRequests.push({ path: pathname, method: req.method, headers: { ...req.headers } });
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes 0-0/16',
      'Content-Length': '1',
      ETag: '"other-v1"',
      'Cache-Control': 'no-store'
    });
    res.end(Buffer.from([0x43]));
  });

  const permittedBase = 'http://127.0.0.1:' + permitted.address().port;
  const otherBase = 'http://127.0.0.2:' + other.address().port;

  browser = await launchChrome({ chrome: EDGE, extension: EXTENSION, profile: PROFILE, port: PORT });
  const worker = await waitForExtensionWorker(PORT, 'FastDownload');
  const extensionId = extensionIdFromTarget(worker);

  const cookiePage = await openPage(PORT, permittedBase + '/set-cookie');
  targets.push(cookiePage.target.id);
  const cookieText = await cookiePage.client.eval('document.cookie');
  assert.ok(cookieText.includes('probe_cookie=secret-cookie-value'), 'cookie fixture must be set in browser profile');
  await closeTarget(PORT, cookiePage.target.id);

  const options = await openPage(PORT, 'chrome-extension://' + extensionId + '/options.html');
  targets.push(options.target.id);

  const permissions = await options.client.eval('(async () => { const all = await chrome.permissions.getAll(); return { all, hasOther: await chrome.permissions.contains({ origins: ["http://127.0.0.2/*"] }), hasLocal: await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] }), manifest: chrome.runtime.getManifest() }; })()');
  record('isolated Edge static permissions and ungranted origin',
    JSON.stringify(permissions.manifest.host_permissions) === JSON.stringify(['http://127.0.0.1/*', 'http://localhost/*']) &&
    permissions.hasLocal === true && permissions.hasOther === false,
    'grantedOrigins=' + JSON.stringify(permissions.all.origins) + ' hasOther=' + permissions.hasOther);

  const rangeUrl = permittedBase + '/range';
  const probeRange = await probeFromPage(options.client, rangeUrl);
  const rangeRequest = permittedRequests.find((item) => item.path === '/range');
  assert.ok(rangeRequest, 'range request must reach the permitted server');
  record('probe Range request succeeds in real Edge',
    probeRange.ok === true && probeRange.kind === 'partial-content' && probeRange.resumable === true &&
    probeRange.identity?.etag === '"probe-v1"',
    'kind=' + probeRange.kind + ' resumable=' + probeRange.resumable);
  record('probe sends Range/cache headers without Cookie/Authorization',
    rangeRequest.headers.range === 'bytes=0-0' &&
    String(rangeRequest.headers['cache-control'] || '').includes('no-cache') &&
    !('cookie' in rangeRequest.headers) &&
    !('authorization' in rangeRequest.headers),
    'headers=' + JSON.stringify(rangeRequest.headers));

  const denied = await probeFromPage(options.client, otherBase + '/denied');
  const deniedAny = otherRequests.filter((item) => item.path === '/denied');
  record('ungranted origin permission denial blocks probe before any network request',
    denied.ok === false && denied.kind === 'probe-failed' && denied.reason === 'probe-permission-denied' &&
    deniedAny.length === 0,
    'reason=' + (denied.reason || denied.error || 'unknown') + ' serverMethods=' + JSON.stringify(deniedAny.map((x) => x.method)));

  const beforeOtherTargets = otherRequests.filter((item) => item.path === '/other-target').length;
  const crossRedirect = await probeFromPage(options.client, permittedBase + '/redirect-cross');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const afterOtherTargets = otherRequests.filter((item) => item.path === '/other-target').length;
  record('cross-origin redirect is rejected before any request reaches other origin',
    crossRedirect.ok === false && crossRedirect.reason === 'probe-redirect-blocked' &&
    afterOtherTargets === beforeOtherTargets,
    'reason=' + crossRedirect.reason + ' otherTargetRequests=' + (afterOtherTargets - beforeOtherTargets));

  const beforeSameTarget = sameTargetCount;
  const sameRedirect = await probeFromPage(options.client, permittedBase + '/redirect-same');
  await new Promise((resolve) => setTimeout(resolve, 300));
  record('same-origin redirect is also blocked without following',
    sameRedirect.ok === false && sameRedirect.reason === 'probe-redirect-blocked' &&
    sameTargetCount === beforeSameTarget,
    'reason=' + sameRedirect.reason + ' sameTargetRequests=' + (sameTargetCount - beforeSameTarget));

  const noGesture = await options.client.eval('(async () => { const outcome = await Promise.race([ chrome.permissions.request({ origins: ["http://127.0.0.2/*"] }).then((value) => "resolved:" + value).catch((error) => "rejected:" + String(error && error.message || error)), new Promise((resolve) => setTimeout(() => resolve("timeout"), 4000)) ]); return { outcome, hasOther: await chrome.permissions.contains({ origins: ["http://127.0.0.2/*"] }) }; })()');
  record('permission request without user gesture is rejected and not granted',
    noGesture.outcome.startsWith('rejected:') && noGesture.hasOther === false,
    'outcome=' + noGesture.outcome + ' hasOther=' + noGesture.hasOther);

  console.log('');
  const passed = results.filter((item) => item.ok).length;
  const failed = results.length - passed;
  console.log('Summary: ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error('FATAL:', error?.stack || error);
  process.exitCode = 1;
} finally {
  for (const id of targets) await closeTarget(PORT, id);
  for (const server of [permitted, other]) {
    if (!server) continue;
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
  }
  if (browser) {
    try {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 10000
      });
    } catch {}
  }
  await new Promise((resolve) => setTimeout(resolve, 600));
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
}
