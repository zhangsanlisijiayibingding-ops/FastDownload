import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { COMPLETION_STATES, verifyTaskFiles } from '../extension/lib/verification.js';

const ARIA2 = process.env.FD_ARIA2_BIN || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
assert.ok(fs.existsSync(ARIA2), 'aria2 binary not found');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-verification-e2e-'));
const secret = crypto.randomBytes(24).toString('hex');
const body = crypto.createHash('sha256').update('fd-verification').digest();
const payload = Buffer.concat(Array.from({ length: 65536 }, () => body)); // 2 MiB
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let child;
let server;
let rpcPort;
let rpcId = 0;

async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await Promise.resolve(fn()).catch(() => null);
    if (result) return result;
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}

async function listen(s) {
  await new Promise((resolve, reject) => {
    s.once('error', reject);
    s.listen(0, '127.0.0.1', resolve);
  });
  return s.address().port;
}

async function rpc(method, params = []) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: String(++rpcId), method, params: ['token:' + secret, ...params] });
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: rpcPort,
      path: '/jsonrpc',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 3000
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        try {
          const data = JSON.parse(text);
          if (data.error) reject(new Error(data.error.message));
          else resolve(data.result);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('RPC timeout')));
    request.end(payload);
  });
}

function serve(req, res) {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  let start = 0;
  let end = payload.length - 1;
  let status = 200;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) { res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end(); return; }
    start = Number(match[1]);
    end = match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end || start >= payload.length) { res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end(); return; }
    status = 206;
  }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment; filename="verified.bin"',
    'ETag': '"verification-v1"',
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes'
  };
  if (pathname === '/chunked') {
    // A valid chunked response has no Content-Length.
    res.writeHead(status === 206 ? 206 : 200, { ...headers, ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${payload.length}` } : {}) });
    res.write(payload.subarray(start, end + 1));
    res.end();
    return;
  }
  if (pathname === '/short') {
    // Declare the full length but close after a prefix. aria2 must not turn this
    // into a successful file; if it does, verification catches the short file.
    headers['Content-Length'] = payload.length;
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
    res.writeHead(status, headers);
    res.write(payload.subarray(start, Math.min(end + 1, start + 512 * 1024)));
    setTimeout(() => res.destroy(), 50);
    return;
  }
  headers['Content-Length'] = end - start + 1;
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
  res.writeHead(status, headers);
  res.end(payload.subarray(start, end + 1));
}

async function run(name, expectedLength = payload.length) {
  const url = `http://127.0.0.1:${server.address().port}/${name}`;
  const gid = await rpc('aria2.addUri', [[url], {
    out: name + '.bin',
    split: '2',
    'max-connection-per-server': '2',
    'min-split-size': '1M',
    'allow-overwrite': 'false',
    'auto-file-renaming': 'false'
  }]);
  const task = await until(async () => {
    const current = await rpc('aria2.tellStatus', [gid]);
    return ['complete', 'error', 'removed'].includes(current.status) ? current : null;
  }, name);
  const files = await rpc('aria2.getFiles', [gid]).catch(() => []);
  const file = path.join(root, name + '.bin');
  const result = await verifyTaskFiles({
    task,
    files,
    expectedLength,
    targetDir: root,
    statFile: async (filePath) => {
      try {
        const stat = fs.statSync(filePath);
        return { exists: true, size: stat.size };
      } catch {
        return { exists: false };
      }
    }
  });
  const actual = fs.existsSync(file) ? fs.statSync(file).size : 0;
  console.log(JSON.stringify({ name, task: task.status, total: task.totalLength, files: files.length, actual, verification: result.status, reason: result.reason }));
  return { task, files, file, result, actual };
}

try {
  server = http.createServer(serve);
  await listen(server);
  const probe = net.createServer();
  rpcPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  child = spawn(ARIA2, [
    '--no-conf', '--enable-rpc=true', '--rpc-listen-all=false', `--rpc-listen-port=${rpcPort}`,
    `--rpc-secret=${secret}`, `--dir=${root}`, '--file-allocation=none', '--allow-overwrite=false',
    '--auto-file-renaming=false', '--max-tries=1', '--disable-ipv6=true', '--enable-dht=false',
    '--summary-interval=0', '--console-log-level=warn', '--no-proxy=127.0.0.1,localhost'
  ], { stdio: 'ignore', windowsHide: true });
  await until(() => rpc('aria2.getVersion'), 'isolated aria2 RPC', 15000);

  const known = await run('known');
  assert.equal(known.result.status, COMPLETION_STATES.FILE_LENGTH_VERIFIED, 'known file should pass file-length verification');
  assert.equal(known.actual, payload.length);
  const knownSha = await verifyTaskFiles({
    task: known.task,
    files: known.files,
    expectedLength: payload.length,
    targetDir: root,
    expectedSha256: sha(payload),
    hashFile: async (filePath) => sha(fs.readFileSync(filePath))
  });
  assert.equal(knownSha.status, COMPLETION_STATES.SHA256_VERIFIED);

  const chunked = await run('chunked');
  assert.notEqual(chunked.result.status, COMPLETION_STATES.FAILED, 'chunked normal end should not be a failure');
  assert.ok([COMPLETION_STATES.FILE_LENGTH_VERIFIED, COMPLETION_STATES.METADATA_VERIFIED, COMPLETION_STATES.COMPLETE_UNVERIFIED].includes(chunked.result.status));

  const short = await run('short');
  assert.notEqual(short.result.status, COMPLETION_STATES.SHA256_VERIFIED, 'short file must not verify');

  // Same length, different content must fail a trusted SHA.
  const altered = Buffer.from(fs.readFileSync(known.file));
  altered[0] ^= 0xff;
  fs.writeFileSync(known.file, altered);
  const alteredSha = await verifyTaskFiles({
    task: known.task,
    files: known.files,
    expectedLength: payload.length,
    targetDir: root,
    expectedSha256: sha(payload),
    hashFile: async (filePath) => sha(fs.readFileSync(filePath))
  });
  assert.equal(alteredSha.status, COMPLETION_STATES.FAILED);
  assert.equal(alteredSha.reason, 'sha256-mismatch');

  fs.rmSync(known.file, { force: true });
  const missingResult = await verifyTaskFiles({
    task: known.task,
    files: known.files,
    expectedLength: payload.length,
    targetDir: root,
    statFile: async (filePath) => {
      try { return { exists: true, size: fs.statSync(filePath).size }; } catch { return { exists: false }; }
    }
  });
  assert.equal(missingResult.status, COMPLETION_STATES.FAILED);
  assert.equal(missingResult.reason, 'file-missing');
  console.log('Summary: known, chunked, short, missing, altered-content = 5 cases passed');
} finally {
  if (child) {
    try { await rpc('aria2.shutdown'); } catch {}
    await sleep(300);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, 'aria2 exit', 5000);
  }
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('CLEANUP=' + !fs.existsSync(root));
}
