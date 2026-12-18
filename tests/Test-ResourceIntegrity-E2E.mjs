import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { COMPLETION_STATES, verifyTaskFiles } from '../extension/lib/verification.js';

const source = process.env.FD_ARIA2_BIN || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
assert.ok(fs.existsSync(source), 'aria2 binary not found');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-resource-integrity-'));
const secret = crypto.randomBytes(32).toString('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = body => crypto.createHash('sha256').update(body).digest('hex');
const MiB = 1024 * 1024;
const fixture = key => crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, key), Buffer.alloc(16, 1)).update(Buffer.alloc(8 * MiB));
const A = fixture(17), B = fixture(29);
const cases = new Map();
let child, server, rpcPort;
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function rpc(method, params = []) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'integrity-test', method, params: ['token:' + secret, ...params] });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: rpcPort, path: '/jsonrpc', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 2000 }, res => {
      let text = '';
      res.on('data', data => text += data);
      res.on('end', () => { try { const parsed = JSON.parse(text); if (parsed.error) reject(Error(parsed.error.message)); else resolve(parsed.result); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(Error('RPC timeout'))); req.end(payload);
  });
}
function serve(req, res) {
  const name = new URL(req.url, 'http://127.0.0.1').pathname.slice(1);
  const scenario = cases.get(name);
  if (!scenario) { res.writeHead(404).end(); return; }
  let start = 0, end = A.length - 1, status = 200;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) { res.writeHead(416, { 'Content-Range': 'bytes */' + A.length }).end(); return; }
    start = Number(match[1]); end = match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + A.length }).end(); return; }
    status = 206;
  }
  const changed = scenario.mutate && start > 0;
  const body = changed ? B : A;
  const etag = changed ? '"version-b"' : '"version-a"';
  scenario.requests.push({ method: req.method, start, end, etag, ifRange: req.headers['if-range'] || null, ifMatch: req.headers['if-match'] || null });
  // Honor strong conditions if supplied: never silently ignore them.
  if (req.headers['if-match'] && req.headers['if-match'] !== etag) { res.writeHead(412).end(); return; }
  if (range && req.headers['if-range'] && req.headers['if-range'] !== etag) { start = 0; end = body.length - 1; status = 200; }
  const headers = { 'Content-Type': 'application/octet-stream', 'ETag': etag,
    'Last-Modified': changed ? 'Tue, 02 Jan 2024 00:00:00 GMT' : 'Mon, 01 Jan 2024 00:00:00 GMT',
    'Cache-Control': 'no-store', 'Accept-Ranges': scenario.chunked ? 'none' : 'bytes' };
  if (!scenario.chunked) headers['Content-Length'] = end - start + 1;
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + body.length;
  res.writeHead(status, headers); res.flushHeaders();
  if (req.method === 'HEAD') { res.end(); return; }
  let offset = start;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset > end) { res.end(); return; }
    const next = Math.min(end + 1, offset + 32768);
    const ok = res.write(body.subarray(offset, next)); offset = next;
    if (ok) setTimeout(tick, 15); else res.once('drain', () => setTimeout(tick, 15));
  };
  tick();
}
async function run(name, extra = {}, config = {}) {
  const scenario = { requests: [], ...config };
  cases.set(name, scenario);
  const url = 'http://127.0.0.1:' + server.address().port + '/' + name;
  const gid = await rpc('aria2.addUri', [[url], { out: name + '.bin', split: '2', 'max-connection-per-server': '2', ...extra }]);
  const result = await until(async () => {
    const task = await rpc('aria2.tellStatus', [gid, ['status','totalLength','completedLength','errorCode','connections']]);
    return ['complete', 'error', 'removed'].includes(task.status) ? task : null;
  }, name);
  const file = path.join(root, name + '.bin');
  const data = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  const digest = sha(data);
  const versions = [...new Set(scenario.requests.filter(r => r.method === 'GET').map(r => r.etag))];
  const conditions = scenario.requests.filter(r => r.ifRange || r.ifMatch).length;
  console.log(JSON.stringify({ name, status: result.status, errorCode: result.errorCode || null,
    total: result.totalLength, completed: result.completedLength, bytes: data.length,
    versions, conditionalRequests: conditions, shaA: digest === sha(A), shaB: digest === sha(B) }));
  return { result, data, digest, versions, conditions, gid };
}
try {
  server = http.createServer(serve); await listen(server);
  const probe = net.createServer(); rpcPort = await listen(probe); await new Promise(resolve => probe.close(resolve));
  const bin = path.join(root, 'aria2c.exe'); fs.copyFileSync(source, bin);
  child = spawn(bin, ['--no-conf','--enable-rpc=true','--rpc-listen-all=false','--rpc-listen-port='+rpcPort,'--rpc-secret='+secret,
    '--dir='+root,'--file-allocation=none','--allow-overwrite=false','--auto-file-renaming=false','--max-tries=2',
    '--min-split-size=1M','--piece-length=1M','--disable-ipv6=true','--enable-dht=false','--enable-dht6=false',
    '--summary-interval=0','--console-log-level=warn','--no-proxy=127.0.0.1,localhost'], { stdio: 'ignore', windowsHide: true });
  await until(async () => { try { return await rpc('aria2.getVersion'); } catch { return false; } }, 'RPC startup');
  const unknown = await run('unknown-chunked', {}, { chunked: true });
  assert.equal(unknown.result.status, 'complete');
  assert.equal(unknown.digest, sha(A));
  assert.equal(unknown.data.length, A.length);
  console.log('PASS unknown length: exact bytes and SHA256');
  const changed = await run('changed-unprotected', {}, { mutate: true });
  assert.equal(changed.versions.length, 2, 'fixture must expose both versions');
  const mixed = changed.result.status === 'complete' && changed.digest !== sha(A) && changed.digest !== sha(B);
  const changedFiles = await rpc('aria2.getFiles', [changed.gid]);
  const metadata = await verifyTaskFiles({
    task: changed.result,
    files: changedFiles,
    expectedLength: A.length,
    targetDir: root
  });
  assert.equal(metadata.status, COMPLETION_STATES.METADATA_VERIFIED, 'length-only check must not be SHA verification');
  const shaCheck = await verifyTaskFiles({
    task: changed.result,
    files: changedFiles,
    expectedLength: A.length,
    targetDir: root,
    expectedSha256: sha(A),
    hashFile: async () => changed.digest
  });
  assert.equal(shaCheck.status, COMPLETION_STATES.FAILED);
  assert.equal(shaCheck.reason, 'sha256-mismatch');
  console.log(mixed
    ? 'PASS mixed-version engine output rejected by SHA check; length-only remains metadata-verified'
    : 'PASS engine did not report mixed versions complete; SHA check still rejected');
  const guarded = await run('changed-checksum', { checksum: 'sha-256=' + sha(A) }, { mutate: true });
  assert.equal(guarded.versions.length, 2);
  assert.notEqual(guarded.result.status, 'complete', 'checksum must reject mixed content');
  console.log('PASS checksum rejects changed content');
  const valid = await run('stable-checksum', { checksum: 'sha-256=' + sha(A) });
  assert.equal(valid.result.status, 'complete'); assert.equal(valid.digest, sha(A));
  console.log('PASS valid checksum accepts stable content');
  console.log('Summary: 3 verified cases; 1 mixed-version SHA rejection regression');
} finally {
  if (child) {
    try { await rpc('aria2.shutdown'); } catch {}
    await sleep(300);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, 'isolated aria2 exit', 5000);
  }
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('CLEANUP=' + !fs.existsSync(root));
}
