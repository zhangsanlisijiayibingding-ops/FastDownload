import assert from 'node:assert/strict';
import {
  HistoryRepository,
  HISTORY_KEY,
  historyRecordFromTask,
  serverFingerprintForRpcUrl
} from '../extension/lib/history.js';
import {
  HISTORY_ALARM_NAME,
  HISTORY_SYNC_PERIOD_MINUTES,
  closeHistorySocket,
  ensureHistorySocket,
  parseAria2HistoryNotification,
  syncStoppedHistory,
  syncTaskHistory
} from '../extension/lib/history-sync.js';

const results = [];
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
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
function makeStorage(initial = {}) {
  const data = clone(initial);
  return {
    data,
    async get(key) {
      if (key === undefined || key === null) return clone(data);
      if (typeof key === 'string') return { [key]: clone(data[key]) };
      return { ...clone(key), ...clone(Object.fromEntries(Object.entries(data).filter(([name]) => key.includes(name)))) };
    },
    async set(values) {
      Object.assign(data, clone(values));
    }
  };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const SERVER = 'c'.repeat(64);
const SYNC_SERVER = await serverFingerprintForRpcUrl('http://127.0.0.1:6800/jsonrpc');
function task(gid, status = 'complete', extra = {}) {
  return {
    gid,
    status,
    totalLength: '4096',
    completedLength: status === 'error' ? '1024' : '4096',
    errorCode: status === 'error' ? '22' : null,
    errorMessage: status === 'error' ? 'HTTP 403 https://example.com/file?token=SECRET' : null,
    files: [{ index: '1', path: `C:\\tmp\\${gid}.bin`, length: '4096', completedLength: '4096', uris: [{ uri: `https://example.com/files/${gid}.bin?token=SECRET` }] }],
    ...extra
  };
}
function makeClient(statuses = {}, stopped = []) {
  return {
    url: 'http://127.0.0.1:6800/jsonrpc',
    stat: { numActive: '0', numWaiting: '0', numStopped: String(stopped.length) },
    stopped,
    pages: [],
    statuses,
    calls: [],
    async getGlobalStat() { this.calls.push('getGlobalStat'); return clone(this.stat); },
    async tellStopped(offset, num) {
      this.calls.push(['tellStopped', offset, num]);
      this.pages.push([offset, num]);
      return clone(this.stopped.slice(offset, offset + num));
    },
    async tellStatus(gid) {
      this.calls.push(['tellStatus', gid]);
      const value = this.statuses[gid];
      if (value instanceof Error) throw value;
      return clone(value);
    }
  };
}

await test('stopped pagination captures all terminal tasks and excludes active tasks', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const stopped = [
    task('gid-stop-0'),
    task('gid-stop-1', 'error'),
    task('gid-stop-2', 'removed'),
    task('gid-stop-3', 'complete'),
    task('gid-active-should-not-be-history', 'active')
  ];
  const client = makeClient({}, stopped);
  const outcome = await syncStoppedHistory({ client, repository: repo, now: 1000 });
  assert.equal(outcome.fetched, 5);
  assert.equal(outcome.synced, 4);
  const state = await repo.read();
  assert.equal(state.records.length, 4);
  assert.ok(!state.records.some((item) => item.gid === 'gid-active-should-not-be-history'));
  assert.deepEqual(client.pages, [[0, 5]]);
  return 'one page of 5; 4 terminal records';
});

await test('stopped sync paginates with a small page size and backfills after restart', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage, maxRecords: 1000 });
  const stopped = Array.from({ length: 7 }, (_, index) => task(`gid-page-${index}`));
  const client = makeClient({}, stopped);
  const outcome = await syncStoppedHistory({ client, repository: repo, now: 2000, pageSize: 3 });
  assert.equal(outcome.synced, 7);
  assert.deepEqual(client.pages, [[0, 3], [3, 3], [6, 1]]);
  // A second repository instance simulates a Service Worker / browser restart.
  const restartedRepo = new HistoryRepository({ storage });
  const afterRestart = await restartedRepo.read();
  assert.equal(afterRestart.records.length, 7);
  assert.ok(afterRestart.records.every((item) => item.status === 'complete'));
  return 'three pages collected; history remains readable by a new repository instance';
});

await test('multi-page stopped sync uses offset pagination and tolerates a short page', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const stopped = Array.from({ length: 5 }, (_, index) => task(`gid-paged-${index}`));
  const client = makeClient({}, stopped);
  client.tellStopped = async (offset, num) => {
    client.pages.push([offset, num]);
    return clone(stopped.slice(offset, offset + Math.min(num, 2)));
  };
  const outcome = await syncStoppedHistory({ client, repository: repo, now: 3000 });
  assert.equal(outcome.fetched, 2);
  assert.equal(client.pages[0][0], 0);
  assert.equal(client.pages[0][1], 5);
  assert.equal((await repo.read()).records.length, 2);
  return 'offset starts at zero; short mock page handled safely without looping';
});

await test('duplicate stopped sync is idempotent and preserves one record per task', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const stopped = [task('gid-same'), task('gid-same-2')];
  const client = makeClient({}, stopped);
  await syncStoppedHistory({ client, repository: repo, now: 4000 });
  await syncStoppedHistory({ client, repository: repo, now: 4001 });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.equal(state.tombstones.length, 0);
  return 'two syncs still contain two records';
});

await test('notification stop/complete/error uses tellStatus and never records paused state', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const client = makeClient({
    'gid-paused': task('gid-paused', 'paused'),
    'gid-complete': task('gid-complete', 'complete'),
    'gid-error': task('gid-error', 'error')
  });
  assert.equal(await syncTaskHistory({ client, repository: repo, gid: 'gid-paused', now: 5000 }), null);
  assert.equal((await repo.read()).records.length, 0);
  await syncTaskHistory({ client, repository: repo, gid: 'gid-complete', now: 5001 });
  await syncTaskHistory({ client, repository: repo, gid: 'gid-error', now: 5002 });
  await syncTaskHistory({ client, repository: repo, gid: 'gid-complete', now: 5003 });
  const state = await repo.read();
  assert.deepEqual(state.records.map((item) => item.gid).sort(), ['gid-complete', 'gid-error']);
  assert.equal(state.records.find((item) => item.gid === 'gid-error').status, 'error');
  assert.ok(client.calls.filter((call) => call[0] === 'tellStatus').length >= 4);
  return 'paused ignored; terminal notifications persisted once';
});

await test('real notification path observes active/paused instances and later maps one terminal record', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const statuses = {
    'gid-lifecycle': task('gid-lifecycle', 'active'),
    'gid-stop-paused': task('gid-stop-paused', 'paused'),
    'gid-stop-removed': task('gid-stop-removed', 'removed')
  };
  const client = makeClient(statuses);
  assert.equal(await syncTaskHistory({ client, repository: repo, gid: 'gid-lifecycle', now: 5500 }), null);
  let state = await repo.read();
  assert.equal(state.records.length, 0);
  const instance = Object.values(state.instances).find((item) => item.instanceId) || null;
  assert.ok(instance?.instanceId);
  statuses['gid-lifecycle'] = task('gid-lifecycle', 'complete');
  await syncTaskHistory({ client, repository: repo, gid: 'gid-lifecycle', now: 5501 });
  await syncTaskHistory({ client, repository: repo, gid: 'gid-lifecycle', now: 5502 });
  state = await repo.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].instanceId, instance.instanceId);
  // paused and removed are not terminal-for-history in the wrong state.
  assert.equal(await syncTaskHistory({ client, repository: repo, gid: 'gid-stop-paused', now: 5503 }), null);
  await syncTaskHistory({ client, repository: repo, gid: 'gid-stop-removed', now: 5504 });
  state = await repo.read();
  assert.ok(!state.records.some((item) => item.gid === 'gid-stop-paused'));
  return 'active instance persisted; terminal event reuses it; paused excluded';
});

await test('notification for a disappeared GID does not create history or throw', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const client = makeClient({ 'gid-gone': new Error('GID gid-gone is not found') });
  const result = await syncTaskHistory({ client, repository: repo, gid: 'gid-gone', now: 6000 });
  assert.equal(result, null);
  assert.equal((await repo.read()).records.length, 0);
  return 'missing task ignored';
});

await test('aria2 restart and offline RPC: previously saved history is still readable', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.upsertTask(task('gid-before-restart'), { serverFingerprint: SERVER, now: 7000 });
  // aria2 is now offline: no client methods are needed to read persisted history.
  const afterRestartRepo = new HistoryRepository({ storage });
  const state = await afterRestartRepo.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].gid, 'gid-before-restart');
  const offlineClient = makeClient({}, []);
  offlineClient.getGlobalStat = async () => { throw new Error('RPC offline'); };
  await assert.rejects(() => syncStoppedHistory({ client: offlineClient, repository: afterRestartRepo }), /RPC offline/);
  assert.equal((await afterRestartRepo.read()).records.length, 1);
  return 'saved record survives aria2 restart and RPC outage';
});

await test('WebSocket notification parsing recognizes all required aria2 methods', async () => {
  for (const method of [
    'aria2.onDownloadStart',
    'aria2.onDownloadPause',
    'aria2.onDownloadStop',
    'aria2.onDownloadComplete',
    'aria2.onDownloadError'
  ]) {
    const parsed = parseAria2HistoryNotification(JSON.stringify({ jsonrpc: '2.0', method, params: [{ gid: 'gid-ws' }] }));
    assert.deepEqual(parsed, { method, gids: ['gid-ws'] });
  }
  assert.equal(parseAria2HistoryNotification('not json'), null);
  assert.equal(parseAria2HistoryNotification({ method: 'aria2.onBtDownloadComplete', params: [{ gid: 'x' }] }), null);
  return 'all required + pause methods parsed; malformed input ignored';
});

await test('single notification WebSocket reconnects after disconnect and allows resync', async () => {
  closeHistorySocket();
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      instances.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    message(data) {
      this.onmessage?.({ data });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    fail() {
      this.readyState = 3;
      this.onerror?.();
    }
  }

  const received = [];
  const first = ensureHistorySocket({
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    WebSocketImpl: FakeWebSocket,
    onNotification: (item) => received.push(item)
  });
  assert.equal(instances.length, 1);
  instances[0].open();
  assert.equal(await first, true);

  const second = ensureHistorySocket({
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    WebSocketImpl: FakeWebSocket,
    onNotification: (item) => received.push(item)
  });
  assert.equal(await second, true);
  assert.equal(instances.length, 1);
  instances[0].message(JSON.stringify({ method: 'aria2.onDownloadComplete', params: [{ gid: 'gid-ws-1' }] }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(received, [{ method: 'aria2.onDownloadComplete', gid: 'gid-ws-1' }]);

  instances[0].close();
  assert.equal(instances[0].readyState, 3);
  const third = ensureHistorySocket({
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    WebSocketImpl: FakeWebSocket,
    onNotification: (item) => received.push(item)
  });
  assert.equal(instances.length, 2);
  instances[1].open();
  assert.equal(await third, true);
  assert.equal(instances[1].url, 'ws://127.0.0.1:6800/jsonrpc');
  closeHistorySocket();
  return 'one socket at a time; reconnect creates a new socket';
});

await test('pendingClear blocks stopped sync and terminal notifications but keeps active observation', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.clearRecords({ serverFingerprint: SYNC_SERVER, pendingClear: true, now: 8100 });
  const active = task('gid-pending-active', 'active');
  const complete = task('gid-pending-complete');
  const failed = task('gid-pending-error', 'error');
  const client = makeClient({
    'gid-pending-active': active,
    'gid-pending-complete': complete,
    'gid-pending-error': failed
  }, [complete, failed]);
  await syncTaskHistory({ client, repository: repo, gid: 'gid-pending-complete', now: 8101 });
  await syncTaskHistory({ client, repository: repo, gid: 'gid-pending-error', now: 8102 });
  await syncStoppedHistory({ client, repository: repo, now: 8103 });
  await syncTaskHistory({ client, repository: repo, gid: 'gid-pending-active', now: 8104 });
  const state = await repo.read();
  assert.equal(state.records.length, 0);
  assert.equal(state.pendingClear, true);
  const activeInstance = Object.values(state.instances).find((item) => item.instanceId);
  assert.equal(activeInstance?.status, 'active');
  return 'terminal writes blocked; active instance tracking preserved';
});

await test('WebSocket complete and error notifications racing clear cannot re-add history', async () => {
  for (const [gid, status] of [['gid-ws-race-complete', 'complete'], ['gid-ws-race-error', 'error']]) {
    const storage = makeStorage();
    const repo = new HistoryRepository({ storage });
    const gate = deferred();
    const reached = deferred();
    const item = task(gid, status);
    const client = makeClient({ [gid]: item });
    const originalTellStatus = client.tellStatus.bind(client);
    client.tellStatus = async (value) => {
      reached.resolve();
      await gate.promise;
      return originalTellStatus(value);
    };
    const notification = syncTaskHistory({ client, repository: repo, gid, now: 8200 });
    await reached.promise;
    await repo.clearRecords({ serverFingerprint: SYNC_SERVER, pendingClear: true, now: 8201 });
    gate.resolve();
    await notification;
    const state = await repo.read();
    assert.equal(state.records.length, 0);
    assert.equal(state.pendingClear, true);
  }
  return 'deterministic barrier: both notification states suppressed after clear';
});

await test('stopped snapshot sync racing clear cannot write old records', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const gate = deferred();
  const reached = deferred();
  const item = task('gid-stopped-race');
  const client = makeClient({}, [item]);
  const originalTellStopped = client.tellStopped.bind(client);
  client.tellStopped = async (offset, num) => {
    reached.resolve();
    await gate.promise;
    return originalTellStopped(offset, num);
  };
  const sync = syncStoppedHistory({ client, repository: repo, now: 8300 });
  await reached.promise;
  await repo.clearRecords({ serverFingerprint: SYNC_SERVER, pendingClear: true, now: 8301 });
  gate.resolve();
  await sync;
  const state = await repo.read();
  assert.equal(state.records.length, 0);
  assert.equal(state.pendingClear, true);
  return 'deterministic barrier: stopped snapshot suppressed after clear';
});

await test('alarm period meets Chrome 120 minimum and alarm name is stable', async () => {
  assert.ok(HISTORY_SYNC_PERIOD_MINUTES >= 0.5);
  assert.equal(HISTORY_ALARM_NAME, 'fastdownload-history');
  return `${HISTORY_SYNC_PERIOD_MINUTES} minute period`;
});

await test('large stopped history is pruned by repository limits after sync', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage, maxRecords: 5 });
  const stopped = Array.from({ length: 12 }, (_, index) => task(`gid-big-${index}`));
  const client = makeClient({}, stopped);
  await syncStoppedHistory({ client, repository: repo, now: 8000 });
  const state = await repo.read();
  assert.equal(state.records.length, 5);
  assert.ok(state.records.every((item) => item.gid.startsWith('gid-big-')));
  return 'repository record cap enforced after sync';
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
