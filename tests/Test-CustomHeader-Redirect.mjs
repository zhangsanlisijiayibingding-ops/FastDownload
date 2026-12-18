// Phase 13.2.1 credential security audit:
// Prove (1) Edge/Chromium forwards custom credential headers (X-API-Key, etc.)
// across a cross-origin redirect while stripping Authorization, and
// (2) FastDownload disables custom-header site-auth rules and requires HTTPS.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Cdp, launchChrome, waitForExtensionWorker } from './cdp.mjs';
import {
  SITE_AUTH_KEY,
  loadSiteAuthRules,
  normalizeSiteOrigin,
  resolveAuthorizedDownload,
  validateSiteAuthRule
} from '../extension/lib/site-auth.js';

const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-custom-header-e2e-'));
const extension = path.join(root, 'extension');
fs.mkdirSync(extension, { recursive: true });
const TOKEN = 'simulated-x-api-key-DO-NOT-LEAK';

let passed = 0;
let failed = 0;
function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' - ' + detail : ''}`);
}
async function check(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error?.message || String(error));
  }
}

function makeTlsFixture() {
  const openssl = fs.existsSync('D:\\Git\\usr\\bin\\openssl.exe') ? 'D:\\Git\\usr\\bin\\openssl.exe' : 'openssl';
  const keyPath = path.join(root, 'key.pem');
  const certPath = path.join(root, 'cert.pem');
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

function readServerBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const tls = makeTlsFixture();
const log = [];
let originA = '';
let originB = '';
let serverA = null;
let serverB = null;
let chrome = null;
let workerClient = null;

try {
  serverB = https.createServer(tls, (req, res) => {
    log.push({
      server: 'B',
      path: req.url,
      authorization: Boolean(req.headers.authorization),
      xApiKey: Boolean(req.headers['x-api-key']),
      xCustomToken: Boolean(req.headers['x-custom-token'])
    });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4', 'Cache-Control': 'no-store' });
    res.end('BODY');
  });
  serverA = https.createServer(tls, (req, res) => {
    log.push({
      server: 'A',
      path: req.url,
      authorization: Boolean(req.headers.authorization),
      xApiKey: Boolean(req.headers['x-api-key']),
      xCustomToken: Boolean(req.headers['x-custom-token'])
    });
    res.writeHead(307, { Location: `${originB}/final?sig=simulated`, 'Cache-Control': 'no-store' });
    res.end();
  });
  await new Promise((resolve, reject) => {
    serverA.once('error', reject);
    serverA.listen(0, '127.0.0.1', () => {
      originA = `https://127.0.0.1:${serverA.address().port}`;
      serverB.once('error', reject);
      serverB.listen(0, '127.0.0.1', () => {
        originB = `https://127.0.0.1:${serverB.address().port}`;
        resolve();
      });
    });
  });

  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'CustomHeaderAuditProbe',
    version: '1.0',
    permissions: ['storage'],
    host_permissions: ['https://127.0.0.1/*'],
    background: { service_worker: 'bg.js' }
  }, null, 2));
  fs.writeFileSync(path.join(extension, 'bg.js'), `
self.__probe = async () => {
  const response = await fetch(${JSON.stringify(originA + '/start')}, {
    method: 'GET',
    headers: {
      'Authorization': 'Bearer simulated-bearer-DO-NOT-LEAK',
      'X-API-Key': ${JSON.stringify(TOKEN)},
      'X-Custom-Token': 'simulated-custom-token'
    },
    redirect: 'follow',
    credentials: 'omit',
    cache: 'no-store'
  });
  await response.body?.cancel();
  return { type: response.type, status: response.status, url: response.url };
};
`);

  const cdpPort = 9542;
  chrome = await launchChrome({
    chrome: EDGE,
    extension,
    profile: path.join(root, 'profile'),
    port: cdpPort,
    extraArgs: ['--ignore-certificate-errors']
  });
  const worker = await waitForExtensionWorker(cdpPort, 'CustomHeaderAuditProbe');
  workerClient = await Cdp.connect(worker.webSocketDebuggerUrl);
  const probe = await workerClient.eval('self.__probe()', { awaitPromise: true });

  const aEntry = log.find((entry) => entry.server === 'A');
  const bEntry = log.find((entry) => entry.server === 'B');
  await check('Dual-origin Edge fetch follows HTTPS redirect and reaches B', async () => {
    assert.equal(probe.type, 'basic');
    assert.equal(probe.status, 200);
    assert.ok(probe.url.startsWith(originB + '/final'));
    assert.ok(aEntry && bEntry);
    return `A=${aEntry.path} B=${bEntry.path}`;
  });
  await check('Authorization is stripped on cross-origin redirect', async () => {
    assert.equal(aEntry.authorization, true);
    assert.equal(bEntry.authorization, false);
  });
  await check('Custom credential headers X-API-Key and X-Custom-Token are forwarded cross-origin', async () => {
    assert.equal(aEntry.xApiKey, true);
    assert.equal(bEntry.xApiKey, true);
    assert.equal(aEntry.xCustomToken, true);
    assert.equal(bEntry.xCustomToken, true);
    return 'both custom headers reached B';
  });

  await check('Custom-header auth mode is rejected by site-auth validation', async () => {
    assert.throws(
      () => validateSiteAuthRule({ origin: 'https://civitai.com', authType: 'header', headerName: 'X-API-Key', token: 'simulated' }),
      /暂时禁用|禁用/
    );
  });
  await check('Plaintext HTTP origins are rejected for site auth', async () => {
    assert.throws(() => normalizeSiteOrigin('http://127.0.0.1:18992'), /HTTPS/);
    assert.throws(() => normalizeSiteOrigin('http://civitai.com'), /HTTPS/);
  });
  await check('Site auth rule defaults to exact origin (subdomains off)', async () => {
    const rule = validateSiteAuthRule({ origin: 'https://civitai.com', authType: 'bearer', token: 'simulated-token' });
    assert.equal(rule.includeSubdomains, false);
    assert.equal(rule.authType, 'bearer');
  });
  await check('Legacy custom-header rules are dropped on load and fail closed without any fetch', async () => {
    const legacy = { origin: 'https://civitai.com', authType: 'header', headerName: 'X-API-Key', token: TOKEN, includeSubdomains: true };
    const data = { [SITE_AUTH_KEY]: [legacy] };
    const storage = {
      async get(defaults) { return { ...defaults, ...data }; },
      async set() {}
    };
    const loaded = await loadSiteAuthRules(storage);
    assert.equal(loaded.length, 0);
    let fetchCalls = 0;
    const fetchImpl = async () => { fetchCalls += 1; throw new Error('must not fetch'); };
    const permissions = { async contains() { return true; } };
    const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
      rules: [legacy], fetchImpl, permissions
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'auth-invalid-rule');
    assert.equal(result.browserFallback, true);
    assert.equal(fetchCalls, 0);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });
} catch (error) {
  record('Custom header audit E2E run', false, error?.message || String(error));
} finally {
  if (workerClient) workerClient.close();
  if (chrome?.pid) {
    spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  }
  for (const server of [serverA, serverB]) {
    if (!server) continue;
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}

console.log('');
console.log(`Summary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
