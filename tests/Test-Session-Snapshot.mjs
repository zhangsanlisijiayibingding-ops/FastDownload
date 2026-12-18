// Phase 13.2.2 final wrap-up: session snapshot refresh safety regression.
//
// Verifies that aria2.saveSession is only used to clear a stale snapshot when
// there are no active, waiting, or paused downloads. It also exercises a real
// aria2 instance with a tiny local file: active/waiting/paused tasks must keep
// their resumable session state, a paused task must resume after restart, and
// only after the queue is idle may a stale signed-URL snapshot be refreshed to
// empty without deleting stopped-task history.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Aria2Client } from '../extension/lib/aria2.js';
import { refreshSessionSnapshotIfIdle } from '../extension/lib/history-sync.js';

const ARIA2_SOURCE = process.env.FD_ARIA2_BIN
  || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-session-snapshot-'));
const ARIA2_BIN = path.join(ROOT, 'aria2c.exe');
const SESSION = path.join(ROOT, 'session.txt');
const DOWNLOADS = path.join(ROOT, 'downloads');
const SECRET = crypto.randomBytes(24).toString('hex');
const SIGNED_MARKER = 'X-Amz-Signature=SYNTHETIC-EXPIRED-SNAPSHOT';
const results = [];
let aria2 = null;
let httpServer = null;
let rpcPort = 0;
let httpPort = 0;
let stderr = '';
const serverRequests = [];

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
async function waitFor(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}
function makeMockClient({ stat = {}, active = [], waiting = [], saveResult = 'OK', failSave = false } = {}) {
  const calls = [];
  return {
    calls,
    async getGlobalStat() {
      calls.push('getGlobalStat');
      return { numActive: '0', numWaiting: '0', numStopped: '0', ...stat };
    },
    async tellActive() {
      calls.push('tellActive');
      return active;
    },
    async tellWaiting(offset, num) {
      calls.push(['tellWaiting', offset, num]);
      return waiting;
    },
    async saveSession() {
      calls.push('saveSession');
      if (failSave) throw new Error('saveSession RPC failed');
      return saveResult;
    }
  };
}

await test('session refresh is skipped for active/waiting/paused global stats', async () => {
  for (const stat of [
    { numActive: '1', numWaiting: '0' },
    { numActive: '0', numWaiting: '1' },
    { numActive: '0', numWaiting: '0', numPaused: '1' }
  ]) {
    const client = makeMockClient({ stat });
    const outcome = await refreshSessionSnapshotIfIdle({ client });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.refreshed, false);
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.reason, 'queue-not-empty');
    assert.ok(!client.calls.includes('saveSession'), 'saveSession must not be called while queue is non-empty');
  }
  return 'global stat guard blocks saveSession for active, waiting and paused counts';
});

await test('session refresh is skipped when queue lists still contain unpaused or paused tasks', async () => {
  const activeClient = makeMockClient({ active: [{ gid: 'a', status: 'active' }] });
  const activeOutcome = await refreshSessionSnapshotIfIdle({ client: activeClient });
  assert.equal(activeOutcome.skipped, true);
  assert.ok(!activeClient.calls.includes('saveSession'));

  const pausedClient = makeMockClient({ waiting: [{ gid: 'p', status: 'paused' }] });
  const pausedOutcome = await refreshSessionSnapshotIfIdle({ client: pausedClient });
  assert.equal(pausedOutcome.skipped, true);
  assert.ok(!pausedClient.calls.includes('saveSession'));
  return 'tellActive/tellWaiting confirmation also blocks saveSession';
});

await test('session refresh calls aria2.saveSession only when queue is empty', async () => {
  const client = makeMockClient({ saveResult: 'OK' });
  const outcome = await refreshSessionSnapshotIfIdle({ client });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.refreshed, true);
  assert.equal(outcome.skipped, false);
  assert.deepEqual(client.calls, ['getGlobalStat', 'tellActive', ['tellWaiting', 0, 1], 'saveSession']);

  const rejected = makeMockClient({ saveResult: 'ERR' });
  const rejectedOutcome = await refreshSessionSnapshotIfIdle({ client: rejected });
  assert.equal(rejectedOutcome.ok, false);
  assert.equal(rejectedOutcome.refreshed, false);
  assert.equal(rejectedOutcome.reason, 'rpc-rejected');

  const failed = makeMockClient({ failSave: true });
  await assert.rejects(() => refreshSessionSnapshotIfIdle({ client: failed }), /saveSession RPC failed/);
  return 'idle-only RPC call verified';
});

try {
  assert.ok(fs.existsSync(ARIA2_SOURCE), `aria2 binary not found: ${ARIA2_SOURCE}`);
  fs.copyFileSync(ARIA2_SOURCE, ARIA2_BIN);
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.writeFileSync(SESSION, '');
  rpcPort = await freePort();
  httpPort = await freePort();

  const slowData = crypto.randomBytes(1024 * 1024);
  const slowHash = crypto.createHash('sha256').update(slowData).digest('hex');
  const queuedData = crypto.randomBytes(64 * 1024);
  httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const requestEntry = {
      path: url.pathname,
      hasRange: Boolean(req.headers.range),
      auth: Boolean(req.headers.authorization),
      cookie: Boolean(req.headers.cookie)
    };
    serverRequests.push(requestEntry);
    if (url.pathname === '/queued.bin') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': queuedData.length,
        'Content-Disposition': 'attachment; filename="queued.bin"'
      });
      res.end(queuedData);
      return;
    }
    if (url.pathname !== '/slow.bin') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    let start = 0;
    let end = slowData.length - 1;
    let status = 200;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="slow.bin"',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), slowData.length - 1) : slowData.length - 1;
      if (start > end || start >= slowData.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${slowData.length}` });
        res.end();
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${slowData.length}`;
    }
    const slice = slowData.subarray(start, end + 1);
    headers['Content-Length'] = slice.length;
    res.writeHead(status, headers);
    let offset = 0;
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
      if (offset >= slice.length) { res.end(); clearInterval(timer); return; }
      // 8 KiB every 20 ms keeps the tiny fixture active long enough to pause
      // and restart without touching any large model or external network.
      const chunk = slice.subarray(offset, Math.min(offset + 8192, slice.length));
      offset += chunk.length;
      res.write(chunk);
    }, 20);
    req.on('close', () => clearInterval(timer));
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
    // Long interval: test explicitly seeds snapshots with aria2.saveSession so
    // the pre/post-refresh state is deterministic.
    'save-session-interval=30',
    'force-save=false',
    'max-concurrent-downloads=1',
    'continue=true',
    'allow-overwrite=true',
    'auto-file-renaming=false',
    'file-allocation=none',
    'disable-ipv6=true',
    'quiet=true',
    'max-tries=1',
    'split=1',
    'max-connection-per-server=1',
    'min-split-size=1M'
  ].join('\n'));

  const spawnAria2 = () => spawn(ARIA2_BIN, [`--conf-path=${conf}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
      http_proxy: '', https_proxy: '', all_proxy: ''
    }
  });
  aria2 = spawnAria2();
  aria2.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });

  const client = new Aria2Client({
    rpcUrl: `http://127.0.0.1:${rpcPort}/jsonrpc`,
    rpcSecret: SECRET
  });
  await waitFor(async () => {
    try { await client.getVersion(); return true; } catch { return false; }
  }, 'real aria2 RPC ready');
  record('Real aria2 starts in an isolated temp profile', true, `rpc=${rpcPort} http=${httpPort}`);

  let helperSaveCalls = 0;
  const directSaveSession = client.saveSession.bind(client);
  client.saveSession = async () => {
    helperSaveCalls += 1;
    return directSaveSession();
  };

  const stopAria2 = async () => {
    if (!aria2) return;
    try {
      await Promise.race([
        directSaveSession().catch(() => null),
        Promise.resolve()
      ]);
    } catch {}
    // Force shutdown after the explicit snapshot has already been saved.
    await client.call('aria2.forceShutdown', [], { timeoutMs: 3000 }).catch(() => {});
    await waitFor(() => aria2.exitCode !== null, 'aria2 exit', 8000).catch(() => {});
    if (aria2.exitCode === null) {
      try { aria2.kill(); } catch {}
    }
  };
  const startAndWait = async () => {
    aria2 = spawnAria2();
    aria2.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    await waitFor(async () => {
      try { await client.getVersion(); return true; } catch { return false; }
    }, 'aria2 RPC after restart');
  };

  await test('active and waiting tasks block refresh and keep a signed snapshot untouched', async () => {
    const slowGid = await client.addUri([
      `http://127.0.0.1:${httpPort}/slow.bin?${SIGNED_MARKER}&X-Amz-Credential=SYNTHETIC`
    ]);
    await waitFor(async () => {
      const task = await client.tellStatus(slowGid);
      return task.status === 'active' && Number(task.completedLength) > 0;
    }, 'slow task active with bytes');
    const queuedGid = await client.addUri([`http://127.0.0.1:${httpPort}/queued.bin?token=SYNTHETIC-QUEUED`]);
    await waitFor(async () => (await client.tellStatus(queuedGid)).status === 'waiting', 'queued task waiting');
    assert.equal(await directSaveSession(), 'OK');
    const before = fs.readFileSync(SESSION, 'utf8');
    assert.ok(before.includes('slow.bin'));
    assert.ok(before.includes(SIGNED_MARKER));
    const outcome = await refreshSessionSnapshotIfIdle({ client });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.refreshed, false);
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.reason, 'queue-not-empty');
    assert.equal(helperSaveCalls, 0, 'helper must not call saveSession while active/waiting');
    assert.ok(!fs.readFileSync(SESSION, 'utf8').includes('__SHOULD_NOT_HAPPEN__'));
    assert.equal(fs.readFileSync(SESSION, 'utf8'), before, 'snapshot is unchanged while tasks are unfinished');
    assert.equal((await client.tellStatus(slowGid)).status, 'active');
    assert.equal((await client.tellStatus(queuedGid)).status, 'waiting');
    await client.forceRemove(queuedGid);
    await waitFor(async () => {
      try { return (await client.tellStatus(queuedGid)).status === 'removed'; } catch { return true; }
    }, 'queued task removed');
    await client.removeDownloadResult(queuedGid).catch(() => {});
    await waitFor(async () => (await client.tellStatus(slowGid)).status === 'active', 'slow task still active');
    return `gid=${slowGid}; active+waiting guard held; signed snapshot untouched`;
  });

  let resumedGid = null;
  await test('paused task blocks refresh, keeps control file, and resumes after restart with identical bytes', async () => {
    const [active] = await client.tellActive();
    assert.ok(active);
    const slowGid = active.gid;
    await client.pause(slowGid);
    await waitFor(async () => (await client.tellStatus(slowGid)).status === 'paused', 'slow task paused');
    await waitFor(() => fs.existsSync(path.join(DOWNLOADS, 'slow.bin.aria2')), 'aria2 control file exists');
    const pausedTask = await client.tellStatus(slowGid);
    const partialBytes = Number(pausedTask.completedLength) || 0;
    assert.ok(partialBytes > 0 && partialBytes < slowData.length, `expected partial bytes, got ${partialBytes}`);
    const pausedOutcome = await refreshSessionSnapshotIfIdle({ client });
    assert.equal(pausedOutcome.ok, true);
    assert.equal(pausedOutcome.refreshed, false);
    assert.equal(pausedOutcome.skipped, true);
    assert.equal(pausedOutcome.reason, 'queue-not-empty');
    assert.equal(helperSaveCalls, 0, 'helper must not call saveSession while paused');
    assert.equal((await client.tellStatus(slowGid)).status, 'paused');
    assert.ok(fs.existsSync(path.join(DOWNLOADS, 'slow.bin.aria2')), 'control file must remain');
    assert.equal(await directSaveSession(), 'OK');
    const pausedSnapshot = fs.readFileSync(SESSION, 'utf8');
    assert.ok(pausedSnapshot.includes('slow.bin'));
    assert.ok(pausedSnapshot.includes(SIGNED_MARKER));

    await stopAria2();
    assert.ok(fs.readFileSync(SESSION, 'utf8').includes(SIGNED_MARKER), 'paused snapshot must survive shutdown');
    await startAndWait();

    const matchesSlow = (task) => (task?.files || []).some((file) => {
      if (String(file.path || '').endsWith('slow.bin')) return true;
      return (file.uris || []).some((entry) => {
        try { return new URL(entry.uri).pathname === '/slow.bin'; } catch { return false; }
      });
    });
    let loaded = null;
    const reloadDeadline = Date.now() + 15000;
    let reloadDiag = '';
    while (Date.now() < reloadDeadline) {
      const [activeAfter, waitingAfter, stoppedAfter] = await Promise.all([
        client.tellActive(),
        client.tellWaiting(0, 20),
        client.tellStopped(0, 20)
      ]);
      loaded = [...activeAfter, ...waitingAfter, ...stoppedAfter].find(matchesSlow) || null;
      if (loaded) break;
      reloadDiag = JSON.stringify({
        active: activeAfter.length,
        waiting: waitingAfter.length,
        stopped: stoppedAfter.map((task) => ({ status: task.status, errorCode: task.errorCode }))
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(loaded, `paused task reloaded from session diagnostics=${reloadDiag}`);
    assert.notEqual(loaded.status, 'error', `reloaded task errored with code ${loaded.errorCode}`);
    resumedGid = loaded.gid;
    await client.unpauseAll();
    await waitFor(async () => {
      try {
        const stopped = await client.tellStopped(0, 20);
        const task = stopped.find((item) => item.gid === resumedGid);
        return task?.status === 'complete';
      } catch { return false; }
    }, 'resumed task complete');
    const downloadedPath = path.join(DOWNLOADS, 'slow.bin');
    await waitFor(() => fs.existsSync(downloadedPath) && fs.statSync(downloadedPath).size === slowData.length, 'resumed file complete');
    const downloadedHash = crypto.createHash('sha256').update(fs.readFileSync(downloadedPath)).digest('hex');
    assert.equal(downloadedHash, slowHash);
    assert.ok(!fs.existsSync(downloadedPath + '.aria2'), 'control file removed only after completion');
    assert.ok(serverRequests.some((entry) => entry.path === '/slow.bin' && entry.hasRange), 'resume must issue a Range request');
    return `gid=${resumedGid}; paused at ${partialBytes} bytes; resumed with Range and SHA-256 match`;
  });

  await test('idle refresh clears stale signed snapshot while preserving stopped history', async () => {
    const beforeRefresh = fs.readFileSync(SESSION, 'utf8');
    assert.ok(beforeRefresh.includes(SIGNED_MARKER), 'stale signed snapshot must exist before refresh');
    const stoppedBefore = await client.tellStopped(0, 20);
    assert.ok(stoppedBefore.some((item) => item.gid === resumedGid && item.status === 'complete'));
    const outcome = await refreshSessionSnapshotIfIdle({ client });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.refreshed, true);
    assert.equal(outcome.skipped, false);
    assert.equal(helperSaveCalls, 1, 'idle refresh must call aria2.saveSession exactly once');
    const afterRefresh = fs.readFileSync(SESSION);
    assert.equal(afterRefresh.length, 0, 'idle saveSession must write an empty snapshot');
    assert.ok(!afterRefresh.toString('utf8').includes(SIGNED_MARKER));
    const stoppedAfter = await client.tellStopped(0, 20);
    assert.ok(stoppedAfter.some((item) => item.gid === resumedGid && item.status === 'complete'),
      'aria2 stopped results/history must remain');
    assert.equal(stoppedAfter.length, stoppedBefore.length);
    return `gid=${resumedGid}; session ${beforeRefresh.length} -> 0 bytes; stopped=${stoppedAfter.length}`;
  });

  await test('terminal notification handler invokes snapshot refresh after history sync', async () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'extension', 'background.js'), 'utf8');
    assert.match(source, /TERMINAL_NOTIFICATION_METHODS[\s\S]*aria2\.onDownloadComplete/);
    assert.match(source, /TERMINAL_NOTIFICATION_METHODS[\s\S]*aria2\.onDownloadError/);
    assert.match(source, /TERMINAL_NOTIFICATION_METHODS[\s\S]*aria2\.onDownloadStop/);
    assert.match(source, /syncTaskHistory\(\{ client, repository: historyRepository, gid \}\);\s*if \(TERMINAL_NOTIFICATION_METHODS\.has\(method\)\) \{\s*await refreshSessionSnapshot\(client\)/);
    return 'terminal notification path calls refreshSessionSnapshot after syncTaskHistory';
  });
} finally {
  try { if (aria2) { aria2.kill(); } } catch {}
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  const failed = results.filter((item) => !item.ok);
  console.log('');
  if (failed.length && stderr.trim()) console.log('aria2 stderr tail:', stderr.trim().slice(-800));
  console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
  if (failed.length) process.exitCode = 1;
}
