// Phase 13.3.1 / FastDownload 1.1.1 regression:
// Generic percent-encoded URL filename decoding and local-vs-server mtime default.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Aria2Client } from '../extension/lib/aria2.js';
import { DEFAULT_SETTINGS, autoInterceptDownloadOptions, downloadOptions, loadSettings, saveSettings } from '../extension/lib/settings.js';
import { contentDispositionFileName, decodedUrlFileName, withDecodedUrlFileName } from '../extension/lib/filename.js';

const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-filename-time-'));
const ARIA2_BIN = path.join(ROOT, 'aria2c.exe');
const DOWNLOADS = path.join(ROOT, 'downloads');
const SESSION = path.join(ROOT, 'session.txt');
const SECRET = crypto.randomBytes(24).toString('hex');
const SERVER_TIME = new Date('2025-01-01T00:00:00Z');
const results = [];
let aria2 = null;
let httpServer = null;
let rpcPort = 0;
let httpPort = 0;
let stderr = '';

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
async function waitFor(fn, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}

await test('generic percent-decoded filename helper (no site/language hardcoding)', () => {
  assert.equal(decodedUrlFileName('https://example.com/files/%E4%B8%AD%E6%96%87%20file.safetensors?token=x'), '中文 file.safetensors');
  assert.equal(decodedUrlFileName('https://example.com/files/plain%20file%20%231.bin'), 'plain file #1.bin');
  assert.equal(decodedUrlFileName('https://example.com/a/caf%C3%A9%20%E2%9C%93.txt'), 'café ✓.txt');
  assert.equal(decodedUrlFileName('https://example.com/中文.safetensors'), '中文.safetensors');
  assert.equal(decodedUrlFileName('https://example.com/files/a%26b%20%2B%20%281%29.zip'), 'a&b + (1).zip');
  assert.equal(decodedUrlFileName('https://example.com/files/bad%2Fname%00.bin'), 'bad_name_.bin');
  assert.equal(decodedUrlFileName('https://example.com/files/%3C%3E%3A%22%7C%3F%2A.txt'), '_______.txt');
  assert.equal(decodedUrlFileName('https://example.com/files/..%2E%2E'), '');
  assert.equal(decodedUrlFileName('https://example.com/files/CON.txt'), '');
  assert.equal(decodedUrlFileName('https://example.com/files/%43ON.txt'), '_CON.txt');
  assert.equal(decodedUrlFileName('https://example.com/files/CON%20.txt'), '_CON .txt');
  assert.equal(decodedUrlFileName('https://example.com/files/CONOUT%24'), '_CONOUT$');
  assert.equal(decodedUrlFileName('https://example.com/files/a%01b%7Fc.txt'), 'a_b_c.txt');
  assert.equal(decodedUrlFileName('https://example.com/files/a%0Db.txt'), 'a_b.txt');
  const longAscii = decodedUrlFileName(`https://example.com/files/${'a'.repeat(300)}%20.bin`);
  assert.ok(longAscii.length <= 120 && longAscii.endsWith('.bin'), 'long ASCII name truncated with extension preserved');
  const longEmoji = decodedUrlFileName(`https://example.com/files/${'%F0%9F%98%80'.repeat(200)}.safetensors`);
  assert.ok(longEmoji.length <= 240 && Array.from(longEmoji).length <= 120 && longEmoji.endsWith('.safetensors'), 'long emoji name stays under Windows UTF-16 limit');
  assert.ok(decodedUrlFileName('https://example.com/files/%E6%B5%8B%E8%AF%95%F0%9F%98%80.bin').includes('😀'));
  assert.equal(decodedUrlFileName('https://example.com/files/bad%E0%A4%A.txt'), '');
  assert.equal(decodedUrlFileName('https://example.com/files/normal-name.bin'), '');
  assert.equal(decodedUrlFileName('https://example.com/api/download?id=1'), '');
  assert.equal(decodedUrlFileName('https://example.com/files/name/'), '');
  assert.equal(decodedUrlFileName('ftp://example.com/files/a%20b.bin'), '');
  assert.equal(decodedUrlFileName('not a url'), '');
  const options = withDecodedUrlFileName('https://example.com/files/%E4%B8%AD%E6%96%87.bin', { dir: 'C:\\tmp' });
  assert.deepEqual(options, { dir: 'C:\\tmp', out: '中文.bin' });
  const explicit = withDecodedUrlFileName('https://example.com/files/a%20b.bin', { out: 'custom.bin' });
  assert.deepEqual(explicit, { out: 'custom.bin' });
  assert.deepEqual(withDecodedUrlFileName('https://example.com/files/normal.bin', { split: '8' }), { split: '8' });
  assert.equal(contentDispositionFileName('attachment; filename="server.txt"'), 'server.txt');
  assert.equal(contentDispositionFileName("attachment; filename*=UTF-8''%E6%9C%8D%E5%8A%A1%E5%99%A8.txt"), '服务器.txt');
  assert.equal(contentDispositionFileName('attachment; filename=""; filename*=UTF-8\'\''), '');
  assert.equal(contentDispositionFileName('inline'), '');
  const serverWins = withDecodedUrlFileName(
    'https://example.com/files/%E6%B5%8B%E8%AF%95.txt',
    { split: '8' },
    { contentDisposition: 'attachment; filename="server.txt"' }
  );
  assert.deepEqual(serverWins, { split: '8' }, 'server Content-Disposition filename must suppress URL out override');
  const explicitWins = withDecodedUrlFileName(
    'https://example.com/files/%E6%B5%8B%E8%AF%95.txt',
    { out: 'explicit.txt' },
    { contentDisposition: 'attachment; filename="server.txt"' }
  );
  assert.deepEqual(explicitWins, { out: 'explicit.txt' });
  return 'UTF-8/space/symbol/percent, invalid chars, traversal, malformed, missing-encoding, Content-Disposition priority cases passed';
});

await test('settings default disables remote-time and upgrades old 1.1.0 settings safely', async () => {
  assert.equal(DEFAULT_SETTINGS.preserveRemoteTime, false);
  assert.equal(downloadOptions(DEFAULT_SETTINGS)['remote-time'], 'false');
  assert.equal(autoInterceptDownloadOptions(DEFAULT_SETTINGS)['remote-time'], 'false', 'auto-intercept inherits local-time default');
  assert.equal(autoInterceptDownloadOptions({ ...DEFAULT_SETTINGS, preserveRemoteTime: true })['remote-time'], 'true', 'auto-intercept honors preserve setting');
  let local = { rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'test-secret', split: 8, maxConnectionPerServer: 8, minSplitSize: '10M' };
  globalThis.chrome = {
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...local }),
        set: async (value) => { local = { ...local, ...value }; }
      }
    }
  };
  try {
    const upgraded = await loadSettings();
    assert.equal(upgraded.preserveRemoteTime, false);
    assert.equal(downloadOptions(upgraded)['remote-time'], 'false');
    const saved = await saveSettings({ preserveRemoteTime: true });
    assert.equal(saved.preserveRemoteTime, true);
    assert.equal(downloadOptions(saved)['remote-time'], 'true');
    assert.equal(local.preserveRemoteTime, true);
    const savedOff = await saveSettings({ preserveRemoteTime: false });
    assert.equal(savedOff.preserveRemoteTime, false);
    assert.equal(downloadOptions(savedOff)['remote-time'], 'false');
  } finally {
    delete globalThis.chrome;
  }
  return 'old storage without key defaults to false; true/false save and per-task option verified';
});

try {
  assert.ok(fs.existsSync(ARIA2_SOURCE), `aria2 binary not found: ${ARIA2_SOURCE}`);
  fs.copyFileSync(ARIA2_SOURCE, ARIA2_BIN);
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.writeFileSync(SESSION, '');
  rpcPort = await freePort();
  httpPort = await freePort();
  const body = crypto.randomBytes(4096);
  const servedPaths = [];
  httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://x').pathname;
    servedPaths.push(pathName);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': body.length,
      'Accept-Ranges': 'bytes',
      'Last-Modified': SERVER_TIME.toUTCString()
    };
    if (pathName === '/files/cd-pct/plain.pt') {
      headers['Content-Disposition'] = 'attachment;filename=%E6%B5%8B%E8%AF%95%20%E6%96%87%E4%BB%B6.pt';
    } else if (pathName === '/files/cd-trav/plain.txt') {
      headers['Content-Disposition'] = 'attachment; filename="%2E%2E%2Fescape.txt"';
    }
    res.writeHead(200, headers);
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
    'save-session-interval=30',
    'force-save=false',
    'max-concurrent-downloads=2',
    'continue=true',
    'allow-overwrite=false',
    'auto-file-renaming=true',
    'file-allocation=none',
    'disable-ipv6=true',
    'quiet=true',
    'max-tries=1',
    'split=1',
    'max-connection-per-server=1',
    'min-split-size=1M',
    // Simulate an existing 1.1.0 installation whose aria2.conf/default remains true.
    'remote-time=true',
    'content-disposition-default-utf8=true'
  ].join('\n'));
  aria2 = spawn(ARIA2_BIN, [`--conf-path=${conf}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
      http_proxy: '', https_proxy: '', all_proxy: ''
    }
  });
  aria2.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  const client = new Aria2Client({ rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`, rpcSecret: SECRET });
  await waitFor(async () => { try { await client.getVersion(); return true; } catch { return false; } }, 'real aria2 RPC ready');

  const download = async (url, settings) => {
    const options = withDecodedUrlFileName(url, downloadOptions({ ...DEFAULT_SETTINGS, downloadDir: DOWNLOADS, ...settings }));
    const gid = await client.addUri([url], options);
    await waitFor(async () => {
      try { return (await client.tellStatus(gid)).status === 'complete'; } catch { return false; }
    }, `complete ${url}`);
    return { gid, options };
  };

  await test('real aria2 writes decoded UTF-8 and percent-encoded filenames with local mtime by default', async () => {
    const before = Date.now();
    const url1 = `http://127.0.0.1:${httpPort}/files/plain%20file%20%231.bin`;
    const url2 = `http://127.0.0.1:${httpPort}/files/%E6%B5%8B%E8%AF%95%20%E6%96%87%E4%BB%B6.safetensors`;
    const r1 = await download(url1, {});
    const r2 = await download(url2, {});
    assert.equal(r1.options.out, 'plain file #1.bin');
    assert.equal(r2.options.out, '测试 文件.safetensors');
    assert.equal(r1.options['remote-time'], 'false');
    const p1 = path.join(DOWNLOADS, 'plain file #1.bin');
    const p2 = path.join(DOWNLOADS, '测试 文件.safetensors');
    assert.ok(fs.existsSync(p1), 'decoded ASCII filename exists');
    assert.ok(fs.existsSync(p2), 'decoded Unicode filename exists');
    assert.equal(fs.readFileSync(p1).equals(body), true);
    assert.equal(fs.readFileSync(p2).equals(body), true);
    const after = Date.now();
    for (const p of [p1, p2]) {
      const mtime = fs.statSync(p).mtimeMs;
      assert.ok(mtime >= before - 2000 && mtime <= after + 5000, `expected local mtime for ${path.basename(p)}, got ${new Date(mtime).toISOString()}`);
      assert.ok(Math.abs(mtime - SERVER_TIME.getTime()) > 24 * 3600 * 1000, 'must not inherit server Last-Modified');
    }
    assert.ok(!fs.readdirSync(DOWNLOADS).some((name) => name.includes('%E6') || name.includes('%20')), 'no percent-encoded leftovers');
    return 'decoded names saved; local mtime used even though global aria2.conf has remote-time=true';
  });

  await test('explicit preserve setting uses server Last-Modified and still decodes filename', async () => {
    const url = `http://127.0.0.1:${httpPort}/files/caf%C3%A9%20%E2%9C%93.txt`;
    const r = await download(url, { preserveRemoteTime: true });
    assert.equal(r.options.out, 'café ✓.txt');
    assert.equal(r.options['remote-time'], 'true');
    const p = path.join(DOWNLOADS, 'café ✓.txt');
    assert.ok(fs.existsSync(p));
    const mtime = fs.statSync(p).mtimeMs;
    assert.ok(Math.abs(mtime - SERVER_TIME.getTime()) < 2000, `expected server mtime, got ${new Date(mtime).toISOString()}`);
    return `mtime preserved as ${new Date(mtime).toISOString()}`;
  });

  await test('real aria2 decodes percent-encoded plain Content-Disposition filename and blocks traversal', async () => {
    const url = `http://127.0.0.1:${httpPort}/files/cd-pct/plain.pt`;
    const r = await download(url, {});
    assert.equal(r.options.out, undefined, 'header-only filename must not be overridden by URL basename');
    const expected = path.join(DOWNLOADS, '测试 文件.pt');
    assert.ok(fs.existsSync(expected), 'percent-decoded Content-Disposition filename exists');
    assert.equal(fs.readFileSync(expected).equals(body), true);
    assert.ok(!fs.readdirSync(DOWNLOADS).some((name) => name.includes('%E6') || name.includes('%20')), 'no percent-encoded server filename leftover');

    const travUrl = `http://127.0.0.1:${httpPort}/files/cd-trav/plain.txt`;
    await download(travUrl, {});
    assert.ok(!fs.existsSync(path.join(DOWNLOADS, 'escape.txt')), 'header filename traversal must not escape');
    assert.ok(!fs.existsSync(path.join(path.dirname(DOWNLOADS), 'escape.txt')), 'header filename traversal must not create sibling file');
    assert.ok(fs.existsSync(path.join(DOWNLOADS, 'plain.txt')), 'unsafe header filename falls back to safe URL basename');
    return 'percent-encoded plain filename decoded; traversal header rejected safely';
  });

  await test('real aria2 accepts generated out option on all tested generic URLs', () => {
    assert.ok(servedPaths.includes('/files/plain%20file%20%231.bin'));
    assert.ok(servedPaths.some((p) => p.includes('%E6%B5%8B%E8%AF%95')));
    assert.ok(servedPaths.some((p) => p.includes('caf%C3%A9')));
    return `served=${servedPaths.length}`;
  });
} finally {
  if (aria2) { try { aria2.kill(); } catch {} }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length && stderr.trim()) console.log('aria2 stderr tail:', stderr.trim().slice(-800));
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
