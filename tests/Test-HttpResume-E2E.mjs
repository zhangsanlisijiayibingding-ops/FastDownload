import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { refreshPausedLink } from '../extension/lib/link-refresh.js';
import { probeHttpResource } from '../extension/lib/http-resume.js';
import { COMPLETION_STATES, verifyTaskFiles } from '../extension/lib/verification.js';

const source = process.env.FD_ARIA2_BIN || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
assert.ok(fs.existsSync(source), 'aria2 binary not found');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-http-resume-'));
const secret = crypto.randomBytes(32).toString('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const MiB = 1024 * 1024;
const SIZE = 4 * MiB;
const PARTIAL = 512 * 1024;
const fixture = (key) => crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, key), Buffer.alloc(16, 1)).update(Buffer.alloc(SIZE));
const A = fixture(17);
const B = fixture(29);
const SHA_A = sha(A);
const SHA_B = sha(B);
const BIG_SIZE = 4 * 1024 * MiB + 512 * 1024;
const BIG_FILE = path.join(root, 'sparse-4.5g.bin');
const bigFd = fs.openSync(BIG_FILE, 'w');
fs.ftruncateSync(bigFd, BIG_SIZE);
fs.closeSync(bigFd);

let child;
let server1;
let server2;
let rpcPort;
let state = {
  expired: true,
  mirrorMode: 'same',
  changedPhase: 'a',
  requestLog: []
};
const cases = new Map();

async function until(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) { lastErr = error; }
    await sleep(100);
  }
  throw new Error('Timed out: ' + label + (lastErr ? ' - ' + lastErr.message : ''));
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function freePort() {
  const s = net.createServer();
  const p = await listen(s);
  await new Promise((resolve) => s.close(resolve));
  return p;
}
async function rpc(method, params = []) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'http-resume', method, params: ['token:' + secret, ...params] });
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: rpcPort, path: '/jsonrpc', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 3000
    }, (res) => {
      let text = '';
      res.on('data', (data) => { text += data; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(text);
          if (parsed.error) reject(new Error(parsed.error.message));
          else resolve(parsed.result);
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('RPC timeout')));
    req.end(payload);
  });
}
function clientFacade() {
  return {
    tellStatus: (gid) => rpc('aria2.tellStatus', [gid]),
    getOption: (gid) => rpc('aria2.getOption', [gid]),
    getFiles: (gid) => rpc('aria2.getFiles', [gid]),
    changeUri: (...args) => rpc('aria2.changeUri', args)
  };
}
function rangeOf(req, total) {
  const raw = req.headers.range;
  if (!raw) return { status: 200, start: 0, end: total - 1 };
  const m = /^bytes=(\d+)-(\d*)$/.exec(raw);
  if (!m) return { status: 416 };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  if (!Number.isSafeInteger(start) || start >= total || end < start) return { status: 416 };
  return { status: 206, start, end };
}
function sendBuffer(req, res, buf, {
  ignoreRange = false,
  etag = '"A-v1"',
  lastModified = 'Mon, 01 Jan 2024 00:00:00 GMT',
  encoding = null,
  truncateAt = null,
  badRange = null,
  badLength = null,
  tag = 'normal'
} = {}) {
  let range = rangeOf(req, buf.length);
  if (ignoreRange) range = { status: 200, start: 0, end: buf.length - 1 };
  if (range.status === 416) {
    const headers416 = { 'Content-Range': `bytes */${buf.length}` };
    if (etag) headers416.ETag = etag;
    res.writeHead(416, headers416);
    res.end();
    return;
  }
  const length = range.end - range.start + 1;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Accept-Ranges': ignoreRange ? 'none' : 'bytes',
    'Content-Length': String(badLength ?? length)
  };
  if (etag) headers.ETag = etag;
  if (lastModified) headers['Last-Modified'] = lastModified;
  if (encoding) headers['Content-Encoding'] = encoding;
  if (range.status === 206) {
    headers['Content-Range'] = badRange || `bytes ${range.start}-${range.end}/${buf.length}`;
  }
  state.requestLog.push({ tag, ticket: new URL(req.url, 'http://x').searchParams.get('ticket'), method: req.method, range: req.headers.range || null, start: range.start, end: range.end, etag });
  res.writeHead(range.status, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  const body = buf.subarray(range.start, range.end + 1);
  if (truncateAt !== null) {
    res.write(body.subarray(0, Math.min(truncateAt, body.length)));
    setTimeout(() => res.destroy(), 20);
    return;
  }
  let offset = 0;
  const pump = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset >= body.length) { res.end(); return; }
    const next = Math.min(body.length, offset + 32 * 1024);
    const chunk = body.subarray(offset, next);
    offset = next;
    if (res.write(chunk)) setTimeout(pump, 8);
    else res.once('drain', () => setTimeout(pump, 8));
  };
  pump();
}

function makeServer(label) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const name = url.pathname.slice(1);
    const ticket = url.searchParams.get('ticket');
    if (name === 'normal') {
      sendBuffer(req, res, A, { tag: label + ':normal' });
      return;
    }
    if (name === 'norange') {
      sendBuffer(req, res, A, { ignoreRange: true, etag: '"A-norange"', tag: label + ':norange' });
      return;
    }
    if (name === 'full200') {
      sendBuffer(req, res, A, { ignoreRange: true, etag: '"A-v1"', tag: label + ':full200' });
      return;
    }
    if (name === 'expired') {
      if (ticket === 'old' && state.expired) {
        state.requestLog.push({ tag: label + ':expired', ticket, method: req.method, range: req.headers.range || null, denied: true });
        res.writeHead(403).end();
        return;
      }
      sendBuffer(req, res, A, { tag: label + ':expired' });
      return;
    }
    if (name === 'multi') {
      sendBuffer(req, res, A, { tag: label + ':multi' });
      return;
    }
    if (name === 'badrange') {
      sendBuffer(req, res, A, { badRange: 'bytes 1-1/100', tag: label + ':badrange' });
      return;
    }
    if (name === 'badlength') {
      sendBuffer(req, res, A, { badLength: 2, tag: label + ':badlength' });
      return;
    }
    if (name === 'truncated') {
      sendBuffer(req, res, A, { truncateAt: 1024, tag: label + ':truncated' });
      return;
    }
    if (name === 'unsatisfied') {
      res.writeHead(416, { 'Content-Range': 'bytes */50', ETag: '"U-v1"' });
      res.end();
      return;
    }
    if (name === 'changed') {
      const useB = state.changedPhase === 'b';
      sendBuffer(req, res, useB ? B : A, {
        etag: useB ? '"B-v1"' : '"A-v1"',
        lastModified: useB ? 'Tue, 02 Jan 2024 00:00:00 GMT' : 'Mon, 01 Jan 2024 00:00:00 GMT',
        tag: label + ':changed'
      });
      return;
    }
    if (name === 'mutate') {
      const useB = state.changedPhase === 'b';
      const buf = useB && req.headers.range && !/^bytes=0-/.test(req.headers.range) ? B : A;
      sendBuffer(req, res, buf, {
        etag: useB ? '"B-v1"' : '"A-v1"',
        lastModified: useB ? 'Tue, 02 Jan 2024 00:00:00 GMT' : 'Mon, 01 Jan 2024 00:00:00 GMT',
        tag: label + ':mutate'
      });
      return;
    }
    if (name === 'mirror') {
      if (label === 'mirror') {
        if (state.mirrorMode === 'same') {
          sendBuffer(req, res, A, { tag: label + ':mirror' });
        } else if (state.mirrorMode === 'changed') {
          sendBuffer(req, res, B, { etag: '"B-v2"', lastModified: 'Tue, 02 Jan 2024 00:00:00 GMT', tag: label + ':mirror' });
        } else if (state.mirrorMode === 'weak') {
          sendBuffer(req, res, A, { etag: 'W/"A-weak"', tag: label + ':mirror' });
        } else if (state.mirrorMode === 'novalidator') {
          sendBuffer(req, res, A, { etag: null, lastModified: null, tag: label + ':mirror' });
        } else if (state.mirrorMode === 'gzip') {
          const gz = zlib.gzipSync(A);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'gzip',
            'Content-Range': `bytes 0-0/${gz.length}`,
            'Content-Length': '1',
            ETag: '"A-gzip"'
          });
          res.end(Buffer.from([0x1f]));
        }
      } else {
        sendBuffer(req, res, A, { tag: label + ':mirror' });
      }
      return;
    }
    if (name === 'sparsebig') {
      const range = rangeOf(req, BIG_SIZE);
      if (range.status === 416) { res.writeHead(416, { 'Content-Range': `bytes */${BIG_SIZE}` }).end(); return; }
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(range.end - range.start + 1),
        'Accept-Ranges': 'bytes'
      };
      if (range.status === 206) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${BIG_SIZE}`;
      res.writeHead(range.status, headers);
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(BIG_FILE, { start: range.start, end: Math.min(range.end, range.start + 4095) });
      stream.pipe(res);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      return;
    }
    res.writeHead(404).end();
  });
}

async function addPausedPartial(name, url, options = {}) {
  const out = name + '.bin';
  const gid = await rpc('aria2.addUri', [[url], {
    out, split: '1', 'max-connection-per-server': '1', 'min-split-size': '1M',
    'allow-overwrite': 'true', 'auto-file-renaming': 'false', ...options
  }]);
  await until(async () => {
    const task = await rpc('aria2.tellStatus', [gid]);
    return task.status === 'active' && Number(task.completedLength) >= PARTIAL ? task : null;
  }, name + ' partial', 30000);
  await rpc('aria2.pause', [gid]);
  const paused = await until(async () => {
    const task = await rpc('aria2.tellStatus', [gid]);
    return task.status === 'paused' ? task : null;
  }, name + ' paused', 20000);
  return { gid, paused, file: path.join(root, out) };
}

async function runToTerminal(gid, label, timeout = 45000) {
  return until(async () => {
    const task = await rpc('aria2.tellStatus', [gid]);
    return ['complete', 'error', 'removed'].includes(task.status) ? task : null;
  }, label, timeout);
}

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
}
async function scenario(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error.message);
  }
}

try {
  server1 = makeServer('origin');
  server2 = makeServer('mirror');
  const port1 = await listen(server1);
  const port2 = await listen(server2);
  const base1 = `http://127.0.0.1:${port1}`;
  const base2 = `http://127.0.0.1:${port2}`;
  rpcPort = await freePort();
  const bin = path.join(root, 'aria2c.exe');
  fs.copyFileSync(source, bin);
  child = spawn(bin, [
    '--no-conf', '--enable-rpc=true', '--rpc-listen-all=false', `--rpc-listen-port=${rpcPort}`,
    `--rpc-secret=${secret}`, `--dir=${root}`, '--file-allocation=none', '--allow-overwrite=false',
    '--auto-file-renaming=false', '--max-tries=1', '--min-split-size=1M', '--piece-length=1M',
    '--disable-ipv6=true', '--enable-dht=false', '--enable-dht6=false',
    '--summary-interval=0', '--console-log-level=warn', '--no-proxy=127.0.0.1,localhost'
  ], { stdio: 'ignore', windowsHide: true });
  await until(() => rpc('aria2.getVersion'), 'isolated aria2 RPC', 15000);
  const client = clientFacade();

  await scenario('normal multi-range download completes with exact SHA-256', async () => {
    state.requestLog = [];
    const gid = await rpc('aria2.addUri', [[base1 + '/normal'], {
      out: 'normal.bin', split: '2', 'max-connection-per-server': '2', 'min-split-size': '1M'
    }]);
    const task = await runToTerminal(gid, 'normal download');
    assert.equal(task.status, 'complete');
    assert.equal(task.totalLength, String(SIZE));
    const data = fs.readFileSync(path.join(root, 'normal.bin'));
    assert.equal(sha(data), SHA_A);
    const ranges = state.requestLog.filter((r) => r.tag === 'origin:normal');
    assert.ok(ranges.some((r) => r.start > 0), 'multi-range request observed');
    for (const r of ranges) assert.ok(r.start >= 0 && r.end < SIZE && r.end >= r.start);
    const ordered = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    for (const r of ordered) {
      if (merged.length === 0 || r.start > merged[merged.length - 1].end + 1) {
        merged.push({ start: r.start, end: r.end });
      } else {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, r.end);
      }
    }
    assert.equal(merged.length, 1, 'segments must cover the complete resource without gaps');
    assert.equal(merged[0].start, 0);
    assert.equal(merged[0].end, SIZE - 1);
    assert.equal(new Set(ranges.map((r) => r.etag)).size, 1, 'all range responses must be the same resource');
    const explicitRanges = ranges.filter((r) => r.range);
    assert.ok(explicitRanges.length >= 1, 'explicit Range request observed');
    return `${ranges.length} requests (${explicitRanges.length} explicit Range); coverage [0,${SIZE - 1}]; SHA matched`;
  });

  await scenario('server without Range support downloads exact bytes and probe reports not-resumable', async () => {
    const probe = await probeHttpResource(base1 + '/norange');
    assert.equal(probe.ok, true);
    assert.equal(probe.kind, 'full-content');
    assert.equal(probe.rangeIgnored, true);
    assert.equal(probe.resumable, false);
    const gid = await rpc('aria2.addUri', [[base1 + '/norange'], {
      out: 'norange.bin', split: '2', 'max-connection-per-server': '2', 'min-split-size': '1M'
    }]);
    const task = await runToTerminal(gid, 'norange download');
    assert.equal(task.status, 'complete');
    assert.equal(sha(fs.readFileSync(path.join(root, 'norange.bin'))), SHA_A);
    return '200 fallback complete; SHA matched';
  });

  await scenario('probe rejects 200 replacement, wrong Content-Range/Length, truncation and 416', async () => {
    const full = await probeHttpResource(base1 + '/full200');
    assert.equal(full.kind, 'full-content');
    assert.equal(full.safeToAppend, false);
    const badRange = await probeHttpResource(base1 + '/badrange');
    assert.equal(badRange.ok, false);
    assert.equal(badRange.reason, 'range-start-mismatch');
    const badLen = await probeHttpResource(base1 + '/badlength');
    assert.equal(badLen.ok, false);
    assert.equal(badLen.reason, 'content-length-mismatch');
    const truncated = await probeHttpResource(base1 + '/truncated', { rangeStart: 0, rangeEnd: 2047 });
    assert.equal(truncated.ok, false);
    const unsat = await probeHttpResource(base1 + '/unsatisfied');
    assert.equal(unsat.ok, false);
    assert.equal(unsat.kind, 'range-not-satisfiable');
    assert.equal(unsat.totalLength, 50);
    return 'all malformed/abnormal responses rejected';
  });

  await scenario('rejected 200/bad-header link refresh keeps paused task and partial bytes intact', async () => {
    const partial = await addPausedPartial('rejectfull', base1 + '/normal');
    const before = fs.readFileSync(partial.file);
    const beforeHash = sha(before);
    const task = await rpc('aria2.tellStatus', [partial.gid]);
    for (const [newUrl, pattern] of [
      [base1 + '/full200?ticket=new', /200|Range/],
      [base1 + '/badrange?ticket=new', /响应头/],
      [base1 + '/unsatisfied?ticket=new', /416|Range/]
    ]) {
      await assert.rejects(
        () => refreshPausedLink(client, partial.gid, newUrl, { probe: probeHttpResource }),
        pattern
      );
      const after = fs.readFileSync(partial.file);
      assert.equal(sha(after), beforeHash, 'partial bytes unchanged after rejected refresh');
      const status = await rpc('aria2.tellStatus', [partial.gid]);
      assert.equal(status.status, 'paused');
      assert.equal(status.completedLength, task.completedLength);
    }
    const files = await rpc('aria2.getFiles', [partial.gid]);
    assert.ok(files[0].uris.every((u) => u.uri === base1 + '/normal'), 'original URL retained');
    return `paused at ${task.completedLength} bytes; untouched`;
  });

  await scenario('truncated response with trusted checksum is not marked complete/verified', async () => {
    const gid = await rpc('aria2.addUri', [[base1 + '/truncated'], {
      out: 'truncated.bin', split: '1', 'max-connection-per-server': '1',
      checksum: 'sha-256=' + SHA_A
    }]);
    const task = await runToTerminal(gid, 'truncated task');
    assert.notEqual(task.status, 'complete');
    const files = await rpc('aria2.getFiles', [gid]).catch(() => []);
    const verification = await verifyTaskFiles({
      task, files, expectedLength: SIZE, expectedSha256: SHA_A,
      targetDir: root,
      statFile: async (filePath) => {
        try { return { exists: true, size: fs.statSync(filePath).size }; } catch { return { exists: false }; }
      }
    });
    assert.notEqual(verification.status, COMPLETION_STATES.SHA256_VERIFIED);
    assert.equal(verification.verified, false);
    return `status=${task.status}; verification=${verification.status}`;
  });

  await scenario('same-length different content cannot silently pass verification', async () => {
    // Existing ResourceIntegrity-E2E covers engine mixed-content behavior;
    // here we assert our verifier rejects equal-length different bytes.
    const file = path.join(root, 'same-length.bin');
    fs.writeFileSync(file, B);
    const verification = await verifyTaskFiles({
      task: { status: 'complete', completedLength: String(SIZE), totalLength: String(SIZE) },
      files: [{ index: '1', path: file, length: SIZE, completedLength: SIZE, selected: 'true' }],
      expectedLength: SIZE,
      expectedSha256: SHA_A,
      targetDir: root,
      statFile: async () => ({ exists: true, size: SIZE }),
      hashFile: async () => SHA_B
    });
    assert.equal(verification.status, COMPLETION_STATES.FAILED);
    assert.equal(verification.reason, 'sha256-mismatch');
    return 'equal-length B rejected against SHA(A)';
  });

  await scenario('same-URL content change with stored old identity is rejected before changeUri', async () => {
    state.changedPhase = 'a';
    const partial = await addPausedPartial('changed', base1 + '/changed?ticket=old', { checksum: 'sha-256=' + SHA_A });
    const oldProbe = await probeHttpResource(base1 + '/changed?ticket=old');
    assert.equal(oldProbe.ok, true);
    state.changedPhase = 'b';
    const beforeHash = sha(fs.readFileSync(partial.file));
    await assert.rejects(
      () => refreshPausedLink(client, partial.gid, base1 + '/changed?ticket=new', {
        probe: probeHttpResource,
        oldIdentity: oldProbe.identity
      }),
      /ETag|标识/
    );
    assert.equal(sha(fs.readFileSync(partial.file)), beforeHash);
    const task = await rpc('aria2.tellStatus', [partial.gid]);
    assert.equal(task.status, 'paused');
    const files = await rpc('aria2.getFiles', [partial.gid]);
    assert.ok(files[0].uris.every((u) => u.uri === base1 + '/changed?ticket=old'));
    state.changedPhase = 'a';
    return 'partial retained; old task paused';
  });

  await scenario('expired signed link renewal resumes nonzero Range and completes with SHA(A)', async () => {
    state.expired = false;
    state.requestLog = [];
    const partial = await addPausedPartial('expired', base1 + '/expired?ticket=old', { checksum: 'sha-256=' + SHA_A });
    state.expired = true;
    const before = await rpc('aria2.tellStatus', [partial.gid]);
    await refreshPausedLink(client, partial.gid, base1 + '/expired?ticket=new', { probe: probeHttpResource });
    const afterRefreshLogIndex = state.requestLog.length;
    const after = await rpc('aria2.tellStatus', [partial.gid]);
    assert.equal(after.status, 'paused');
    assert.ok(Number(after.completedLength) >= Number(before.completedLength));
    const files = await rpc('aria2.getFiles', [partial.gid]);
    assert.ok(files[0].uris.every((u) => u.uri === base1 + '/expired?ticket=new'));
    await rpc('aria2.unpause', [partial.gid]);
    const done = await runToTerminal(partial.gid, 'expired renewal');
    assert.equal(done.status, 'complete');
    assert.equal(sha(fs.readFileSync(partial.file)), SHA_A);
    const deniedAfterRenewal = state.requestLog.slice(afterRefreshLogIndex)
      .filter((r) => r.tag === 'origin:expired' && r.denied).length;
    assert.equal(deniedAfterRenewal, 0, 'expired URL must not be retried after renewal');
    const resumed = state.requestLog.filter((r) => r.tag === 'origin:expired' && r.ticket === 'new' && r.start > 0);
    assert.ok(resumed.length > 0, 'new ticket resumed at nonzero offset');
    return `resumed at ${resumed[0].start}; SHA matched`;
  });

  await scenario('cross-mirror strong ETag/length match preserves progress and resumes on mirror', async () => {
    state.mirrorMode = 'same';
    state.requestLog = [];
    const oldUrl = base1 + '/mirror?ticket=old';
    const mirrorUrl = base2 + '/mirror?ticket=new';
    const partial = await addPausedPartial('mirror-same', oldUrl, { checksum: 'sha-256=' + SHA_A });
    const before = await rpc('aria2.tellStatus', [partial.gid]);
    await refreshPausedLink(client, partial.gid, mirrorUrl, { probe: probeHttpResource });
    const after = await rpc('aria2.tellStatus', [partial.gid]);
    assert.equal(after.status, 'paused');
    assert.ok(Number(after.completedLength) >= Number(before.completedLength));
    await rpc('aria2.unpause', [partial.gid]);
    const done = await runToTerminal(partial.gid, 'mirror renewal');
    assert.equal(done.status, 'complete');
    assert.equal(sha(fs.readFileSync(partial.file)), SHA_A);
    const mirrorResume = state.requestLog.filter((r) => r.tag === 'mirror:mirror' && r.ticket === 'new' && r.start > 0);
    assert.ok(mirrorResume.length > 0, 'mirror resumed at nonzero offset');
    return `mirror resumed at ${mirrorResume[0].start}; SHA matched`;
  });

  await scenario('cross-mirror without trusted SHA-256 is rejected despite matching ETag/length', async () => {
    state.mirrorMode = 'same';
    const oldUrl = base1 + '/mirror?ticket=old';
    const partial = await addPausedPartial('mirror-nosha', oldUrl);
    const beforeHash = sha(fs.readFileSync(partial.file));
    await assert.rejects(
      () => refreshPausedLink(client, partial.gid, base2 + '/mirror?ticket=new', { probe: probeHttpResource }),
      /跨源|SHA-256|cross-locator/
    );
    assert.equal(sha(fs.readFileSync(partial.file)), beforeHash);
    const task = await rpc('aria2.tellStatus', [partial.gid]);
    assert.equal(task.status, 'paused');
    const files = await rpc('aria2.getFiles', [partial.gid]);
    assert.ok(files[0].uris.every((u) => u.uri === oldUrl));
    return 'no-SHA cross-origin mirror rejected; partial retained';
  });

  await scenario('cross-mirror changed/weak/no-validator/gzip mirrors are rejected safely', async () => {
    state.mirrorMode = 'same';
    const partial = await addPausedPartial('mirror-reject', base1 + '/mirror?ticket=old', { checksum: 'sha-256=' + SHA_A });
    const beforeHash = sha(fs.readFileSync(partial.file));
    for (const [mode, pattern] of [
      ['changed', /ETag|不一致/],
      ['weak', /弱校验|ETag/],
      ['novalidator', /缺少|校验/],
      ['gzip', /Content-Encoding|压缩/]
    ]) {
      state.mirrorMode = mode;
      await assert.rejects(
        () => refreshPausedLink(client, partial.gid, base2 + '/mirror?ticket=' + mode, { probe: probeHttpResource }),
        pattern
      );
      assert.equal(sha(fs.readFileSync(partial.file)), beforeHash);
      const task = await rpc('aria2.tellStatus', [partial.gid]);
      assert.equal(task.status, 'paused');
      const files = await rpc('aria2.getFiles', [partial.gid]);
      assert.ok(files[0].uris.every((u) => u.uri === base1 + '/mirror?ticket=old'));
    }
    state.mirrorMode = 'same';
    return 'changed/weak/no-validator/gzip all rejected without touching partial';
  });

  await scenario('multiple pause/resume/link updates keep nonzero offsets and SHA(A)', async () => {
    state.requestLog = [];
    const url = (ticket) => base1 + '/multi?ticket=' + ticket;
    const gid = await rpc('aria2.addUri', [[url('t1')], {
      out: 'multi.bin', split: '1', 'max-connection-per-server': '1', 'min-split-size': '1M',
      checksum: 'sha-256=' + SHA_A
    }]);
    await until(async () => {
      const t = await rpc('aria2.tellStatus', [gid]);
      return t.status === 'active' && Number(t.completedLength) >= Math.floor(PARTIAL / 2) ? t : null;
    }, 'multi partial1');
    await rpc('aria2.pause', [gid]);
    await until(async () => (await rpc('aria2.tellStatus', [gid])).status === 'paused', 'multi paused1');
    await refreshPausedLink(client, gid, url('t2'), { probe: probeHttpResource });
    const pausedCount = state.requestLog.length;
    await sleep(500);
    assert.equal(state.requestLog.length, pausedCount, 'no request while paused after first refresh');
    await rpc('aria2.unpause', [gid]);
    await until(async () => {
      const t = await rpc('aria2.tellStatus', [gid]);
      return t.status === 'active' && Number(t.completedLength) > Number(pausedCount) ? t : null;
    }, 'multi resumed progress').catch(() => null);
    await sleep(200);
    await rpc('aria2.pause', [gid]);
    await until(async () => (await rpc('aria2.tellStatus', [gid])).status === 'paused', 'multi paused2');
    await refreshPausedLink(client, gid, url('t3'), { probe: probeHttpResource });
    const paused2 = state.requestLog.length;
    await sleep(500);
    assert.equal(state.requestLog.length, paused2, 'no request while paused after second refresh');
    await rpc('aria2.unpause', [gid]);
    const done = await runToTerminal(gid, 'multi final');
    assert.equal(done.status, 'complete');
    assert.equal(sha(fs.readFileSync(path.join(root, 'multi.bin'))), SHA_A);
    const resumed = state.requestLog.filter((r) => r.tag === 'origin:multi' && r.start > 0);
    assert.ok(resumed.length > 0);
    return `ranges=${resumed.length}; SHA matched`;
  });

  await scenario('paused same-URL content mutation is caught by checksum or verifier', async () => {
    state.changedPhase = 'a';
    const partial = await addPausedPartial('mutate', base1 + '/mutate?ticket=old', { checksum: 'sha-256=' + SHA_A });
    state.changedPhase = 'b';
    await rpc('aria2.unpause', [partial.gid]);
    const done = await runToTerminal(partial.gid, 'mutate final');
    assert.notEqual(done.status, 'complete');
    const files = await rpc('aria2.getFiles', [partial.gid]).catch(() => []);
    const verification = await verifyTaskFiles({
      task: done, files, expectedLength: SIZE, expectedSha256: SHA_A, targetDir: root,
      statFile: async (filePath) => {
        try { return { exists: true, size: fs.statSync(filePath).size }; } catch { return { exists: false }; }
      },
      hashFile: async (filePath) => sha(fs.readFileSync(filePath))
    });
    assert.equal(verification.verified, false);
    state.changedPhase = 'a';
    return `status=${done.status}; errorCode=${done.errorCode}; verification=${verification.status}`;
  });

  await scenario('>4 GiB sparse Range probe preserves 64-bit offsets', async () => {
    const probe = await probeHttpResource(base1 + '/sparsebig', { rangeStart: 4294967296, rangeEnd: 4294967300 });
    assert.equal(probe.ok, true);
    assert.equal(probe.range.start, 4294967296);
    assert.equal(probe.range.end, 4294967300);
    assert.equal(probe.totalLength, BIG_SIZE);
    assert.equal(probe.receivedBytes, 5);
    assert.equal(probe.identity.totalLength, BIG_SIZE);
    return `start=${probe.range.start} total=${probe.totalLength}`;
  });

  await scenario('aria2 truncated task with checksum fails and is not verified', async () => {
    // regression guard: never report complete/verified for short response
    const gid = await rpc('aria2.addUri', [[base1 + '/truncated?again=1'], {
      out: 'truncated2.bin', checksum: 'sha-256=' + SHA_A, split: '1', 'max-connection-per-server': '1'
    }]);
    const task = await runToTerminal(gid, 'truncated2');
    assert.notEqual(task.status, 'complete');
    return `status=${task.status}`;
  });

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
} finally {
  if (child) {
    try { await rpc('aria2.shutdown'); } catch {}
    await sleep(300);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, 'aria2 exit', 5000).catch(() => {});
  }
  for (const s of [server1, server2]) {
    if (s) {
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    }
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  console.log('CLEANUP=' + !fs.existsSync(root));
}
