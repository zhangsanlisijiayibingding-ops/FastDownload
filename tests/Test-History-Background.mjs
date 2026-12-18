import assert from 'node:assert/strict';
import { historyIdFor, serverFingerprintForRpcUrl } from '../extension/lib/history.js';
import { urlFingerprint } from '../extension/lib/privacy.js';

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
async function waitFor(predicate, { timeout = 3000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const SERVER = 'd'.repeat(64);
function makeTask(gid, status = 'complete') {
  return {
    gid,
    status,
    totalLength: '4096',
    completedLength: status === 'error' ? '1024' : '4096',
    errorCode: status === 'error' ? '22' : null,
    errorMessage: status === 'error' ? 'HTTP 403 https://example.com/file?token=SECRET' : null,
    files: [{
      index: '1',
      path: `C:\\tmp\\${gid}.bin`,
      length: '4096',
      completedLength: '4096',
      selected: 'true',
      uris: [{ uri: `https://example.com/files/${gid}.bin?token=SECRET` }]
    }]
  };
}

function makeChrome({ local = {} } = {}) {
  const state = { local: { rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'TEST-SECRET', ...clone(local) }, downloads: [], calls: [], alarms: [] };
  const listeners = {};
  const storage = {
    async get(keys) {
      if (keys === undefined || keys === null) return clone(state.local);
      if (typeof keys === 'string') return { [keys]: clone(state.local[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = clone(state.local[key]);
        return out;
      }
      return { ...clone(keys), ...clone(state.local) };
    },
    async set(values) { Object.assign(state.local, clone(values)); }
  };
  const chrome = {
    runtime: {
      id: 'mock-history-extension',
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      onStartup: { addListener: (fn) => { listeners.startup = fn; } },
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      getManifest: () => ({ name: 'FastDownloadTest', version: '1.0.0' })
    },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
    contextMenus: { onClicked: { addListener: (fn) => { listeners.menu = fn; } }, removeAll: (cb) => cb(), create: () => {} },
    storage: { local: storage, session: { async get() { return {}; }, async set() {} } },
    permissions: { contains: async () => false, onAdded: { addListener: (fn) => { listeners.permissionAdded = fn; } } },
    alarms: {
      active: new Map(),
      async get(name) { return clone(this.active.get(name)); },
      onAlarm: { addListener: (fn) => { listeners.alarm = fn; } },
      create(name, info) {
        state.alarms.push(['create', name, clone(info)]);
        this.active.set(name, { name, ...clone(info) });
        return Promise.resolve();
      },
      clear(name) {
        state.alarms.push(['clear', name]);
        this.active.delete(name);
        return Promise.resolve(true);
      }
    },
    downloads: {
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
      async search() { return []; },
      async pause() {},
      async resume() {},
      async cancel() {},
      async erase() {}
    }
  };
  return { chrome, state, listeners };
}

function makeRpc(stopped = []) {
  const rpc = { stopped: clone(stopped), calls: [], removeResult: [], saveSessionCalls: 0 };
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    rpc.calls.push(body.method);
    const write = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
    const failure = (message) => new Response(JSON.stringify({
      jsonrpc: '2.0', id: body.id, error: { code: 1, message }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    if (body.method === 'aria2.getGlobalStat') {
      return write({ numActive: '0', numWaiting: '0', numStopped: String(rpc.stopped.length) });
    }
    if (body.method === 'aria2.tellStopped') {
      const [offset, num] = body.params.slice(1);
      return write(clone(rpc.stopped.slice(offset, offset + num)));
    }
    if (body.method === 'aria2.tellActive') return write([]);
    if (body.method === 'aria2.tellWaiting') return write([]);
    if (body.method === 'aria2.tellStatus') {
      const gid = body.params[1];
      const task = rpc.stopped.find((item) => item.gid === gid);
      return task ? write(clone(task)) : failure(`GID ${gid} is not found`);
    }
    if (body.method === 'aria2.removeDownloadResult') {
      const gid = body.params[1];
      rpc.removeResult.push(gid);
      rpc.stopped = rpc.stopped.filter((item) => item.gid !== gid);
      return write('OK');
    }
    if (body.method === 'aria2.saveSession') {
      rpc.saveSessionCalls += 1;
      return write('OK');
    }
    if (body.method === 'aria2.getOption') return write({});
    if (body.method === 'aria2.tellActive' || body.method === 'aria2.tellWaiting') return write([]);
    return failure('unexpected method');
  };
  return rpc;
}

function sendMessage(listeners, message) {
  return new Promise((resolve) => {
    const keepOpen = listeners.message(message, {}, resolve);
    assert.equal(keepOpen, true);
  });
}

const { chrome, state, listeners } = makeChrome();
globalThis.chrome = chrome;
const rpc = makeRpc([
  makeTask('gid-bg-complete'),
  makeTask('gid-bg-error', 'error')
]);
await import(`../extension/background.js?history-bg=${Date.now()}`);

await test('background startup persists terminal stopped results into fastDownloadHistory', async () => {
  await waitFor(() => state.local.fastDownloadHistory?.records?.length === 2 && rpc.saveSessionCalls >= 1, { label: 'background history sync' });
  const history = state.local.fastDownloadHistory;
  assert.equal(history.schemaVersion, 2);
  assert.deepEqual(history.records.map((item) => item.status).sort(), ['complete', 'error']);
  assert.equal(state.local.rpcSecret, 'TEST-SECRET');
  assert.ok(state.alarms.some((item) => item[0] === 'create' && item[1] === 'fastdownload-history'));
  assert.ok(rpc.calls.includes('aria2.saveSession'));
  assert.ok(!rpc.calls.includes('aria2.addUri'));
  const text = JSON.stringify(history);
  assert.ok(!text.includes('token=SECRET'));
  assert.ok(!text.includes('TEST-SECRET'));
  return '2 records written by background; idle snapshot refreshed; no submission';
});

await test('background history alarm backfills a newly stopped task', async () => {
  rpc.stopped.push(makeTask('gid-bg-alarm'));
  assert.ok(listeners.alarm);
  listeners.alarm({ name: 'fastdownload-history' });
  await waitFor(() => state.local.fastDownloadHistory.records.length === 3, { label: 'history alarm sync' });
  assert.ok(state.local.fastDownloadHistory.records.some((item) => item.gid === 'gid-bg-alarm'));
  return 'alarm added the new record';
});

await test('runtime history sync does not submit downloads or duplicate records', async () => {
  const before = state.local.fastDownloadHistory.records.length;
  const outcome = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(outcome.ok, true);
  assert.equal(state.local.fastDownloadHistory.records.length, before);
  assert.ok(!rpc.calls.includes('aria2.addUri'));
  return 'idempotent sync; no addUri';
});

await test('runtime history sync calls saveSession only while the queue is idle', async () => {
  const idleBefore = rpc.saveSessionCalls;
  const idle = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(idle.ok, true);
  assert.equal(rpc.saveSessionCalls, idleBefore + 1, 'idle sync must refresh the session snapshot once');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const write = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
      status: 200, headers: { 'Content-Type': 'application/json' }
    });
    if (body.method === 'aria2.getGlobalStat') {
      return write({ numActive: '1', numWaiting: '0', numStopped: String(rpc.stopped.length) });
    }
    if (body.method === 'aria2.tellActive') return write([makeTask('gid-bg-busy', 'active')]);
    return originalFetch(url, options);
  };
  try {
    const busy = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
    assert.equal(busy.ok, true);
    assert.equal(rpc.saveSessionCalls, idleBefore + 1, 'busy sync must not call saveSession');
  } finally {
    globalThis.fetch = originalFetch;
  }
  return 'idle sync refreshed; active/waiting queue skipped';
});

await test('delete-history removes local record, tombstones it and removes only the aria2 result', async () => {
  const target = state.local.fastDownloadHistory.records.find((item) => item.gid === 'gid-bg-complete');
  const outcome = await sendMessage(listeners, {
    type: 'fastdownload:delete-history',
    id: target.id,
    gid: target.gid
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.removed, true);
  assert.ok(!state.local.fastDownloadHistory.records.some((item) => item.gid === target.gid));
  assert.ok(state.local.fastDownloadHistory.tombstones.some((item) => item.id === target.id));
  assert.ok(rpc.removeResult.includes(target.gid));
  assert.ok(!rpc.calls.includes('aria2.forceRemove'));
  return 'single delete tombstoned; removeDownloadResult only';
});

await test('clear-history removes stopped results but never active/waiting or files', async () => {
  // Add an active task that must never be removed or added to history.
  const originalFetch = globalThis.fetch;
  const active = makeTask('gid-active-never');
  active.status = 'active';
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'aria2.tellActive') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: [active] }), { status: 200 });
    }
    return originalFetch(url, options);
  };
  const before = state.local.fastDownloadHistory.records.length;
  const outcome = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
  globalThis.fetch = originalFetch;
  assert.equal(outcome.ok, true);
  assert.ok(outcome.removed >= 0);
  assert.equal(state.local.fastDownloadHistory.records.length, 0);
  assert.ok(!rpc.calls.includes('aria2.addUri'));
  assert.ok(!rpc.calls.includes('aria2.forceRemove'));
  assert.ok(!rpc.calls.includes('aria2.remove'));
  assert.ok(!rpc.calls.includes('aria2.pause'));
  assert.ok(!rpc.calls.includes('aria2.unpause'));
  assert.equal(rpc.stopped.length, 0);
  assert.equal(state.local.rpcSecret, 'TEST-SECRET');
  return `removed ${before} local records; no active/waiting mutation or addUri`;
});

await test('history delete/sync RPC failure leaves local history readable and no submit path', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('RPC offline'); };
  const before = state.local.fastDownloadHistory;
  const outcome = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(outcome.ok, false);
  assert.equal(state.local.fastDownloadHistory.schemaVersion, before.schemaVersion);
  assert.ok(!JSON.stringify(rpc.calls).includes('aria2.addUri'));
  globalThis.fetch = originalFetch;
  return 'offline sync fails without data deletion or submission';
});

await test('offline clear records pendingClear and first reconnect suppresses old stopped history', async () => {
  const originalFetch = globalThis.fetch;
  rpc.stopped.push(makeTask('gid-old-after-clear-1'), makeTask('gid-old-after-clear-2'));
  await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(state.local.fastDownloadHistory.records.length, 2);

  globalThis.fetch = async () => { throw new Error('RPC offline'); };
  const clear = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
  assert.equal(clear.ok, true);
  assert.equal(clear.pendingClear, true);
  assert.equal(state.local.fastDownloadHistory.records.length, 0);
  assert.equal(state.local.fastDownloadHistory.pendingClear, true);

  globalThis.fetch = originalFetch;
  const reconnect = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(reconnect.ok, true);
  assert.equal(reconnect.pendingClear, false);
  assert.equal(state.local.fastDownloadHistory.records.length, 0);
  assert.equal(state.local.fastDownloadHistory.pendingClear, false);
  assert.equal(rpc.stopped.length, 0);
  assert.ok(!rpc.calls.includes('aria2.addUri'));
  return 'old stopped results are suppressed, not re-imported';
});

await test('after offline clear reconnect, a genuinely new task is still recorded', async () => {
  rpc.stopped.push(makeTask('gid-new-after-clear'));
  const outcome = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(outcome.ok, true);
  assert.equal(state.local.fastDownloadHistory.records.length, 1);
  assert.equal(state.local.fastDownloadHistory.records[0].gid, 'gid-new-after-clear');
  assert.ok(!rpc.calls.includes('aria2.addUri'));
  return 'new task recorded after reconnect';
});

await test('an in-flight sync followed by clear is serialized and cannot resurrect old history', async () => {
  rpc.stopped.push(makeTask('gid-race-sync'));
  const originalFetch = globalThis.fetch;
  const gate = deferred();
  const reached = deferred();
  let blocked = false;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'aria2.tellStopped' && !blocked) {
      blocked = true;
      reached.resolve();
      await gate.promise;
    }
    return originalFetch(url, options);
  };
  let syncPromise;
  let clearPromise;
  try {
    syncPromise = sendMessage(listeners, { type: 'fastdownload:sync-history' });
    await reached.promise;
    // The sync has read old state and is blocked before writing. Clear is
    // queued behind it, so no RPC cleanup may start yet.
    clearPromise = sendMessage(listeners, { type: 'fastdownload:clear-history' });
    await Promise.resolve();
    assert.ok(!rpc.removeResult.includes('gid-race-sync'), 'clear started RPC cleanup before in-flight sync finished');
    gate.resolve();
    const [syncOutcome, clearOutcome] = await Promise.all([syncPromise, clearPromise]);
    assert.equal(syncOutcome.ok, true);
    assert.equal(clearOutcome.ok, true);
    assert.equal(clearOutcome.pendingClear, false);
    assert.equal(state.local.fastDownloadHistory.records.length, 0);
    assert.ok(!state.local.fastDownloadHistory.records.some((record) => record.gid === 'gid-race-sync'));
    assert.equal(rpc.stopped.length, 0);
  } finally {
    gate.resolve();
    globalThis.fetch = originalFetch;
  }
  return 'deterministic gate: clear waited for sync, then cleared records';
});

await test('clearDownloadHistory and syncDownloadHistory triggered together leave no old records', async () => {
  rpc.stopped.push(makeTask('gid-race-clear-a'), makeTask('gid-race-clear-b'));
  const [clearOutcome, syncOutcome] = await Promise.all([
    sendMessage(listeners, { type: 'fastdownload:clear-history' }),
    sendMessage(listeners, { type: 'fastdownload:sync-history' })
  ]);
  assert.equal(clearOutcome.ok, true);
  assert.equal(syncOutcome.ok, true);
  assert.equal(state.local.fastDownloadHistory.records.length, 0);
  assert.equal(state.local.fastDownloadHistory.pendingClear, false);
  assert.equal(rpc.stopped.length, 0);
  return 'simultaneous clear/sync serialized; no old records';
});

await test('partial removeDownloadResult failure retains pendingClear and recovery removes the rest', async () => {
  rpc.stopped.push(makeTask('gid-partial-remove-1'), makeTask('gid-partial-remove-2'));
  const originalFetch = globalThis.fetch;
  let failed = false;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'aria2.removeDownloadResult' && body.params[1] === 'gid-partial-remove-2' && !failed) {
      failed = true;
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: body.id, error: { code: 1, message: 'remove failed' }
      }), { status: 200 });
    }
    return originalFetch(url, options);
  };
  try {
    const clear = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
    assert.equal(clear.ok, true);
    assert.equal(clear.pendingClear, true);
    assert.equal(state.local.fastDownloadHistory.records.length, 0);
    assert.equal(state.local.fastDownloadHistory.pendingClear, true);
    assert.ok(rpc.stopped.some((task) => task.gid === 'gid-partial-remove-2'));
  } finally {
    globalThis.fetch = originalFetch;
  }
  const recovery = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.pendingClear, false);
  assert.equal(state.local.fastDownloadHistory.records.length, 0);
  assert.equal(state.local.fastDownloadHistory.pendingClear, false);
  assert.equal(rpc.stopped.length, 0);
  return 'pending retained after partial failure; retry removed remaining result';
});

await test('initial pendingClear persistence failure rejects clear without RPC cleanup', async () => {
  rpc.stopped.push(makeTask('gid-storage-initial-fail'));
  await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  const before = clone(state.local.fastDownloadHistory);
  const removeCallsBefore = rpc.removeResult.length;
  const originalSet = chrome.storage.local.set;
  chrome.storage.local.set = async (values) => {
    if (values.fastDownloadHistory?.pendingClear === true) {
      throw new Error('storage write failed');
    }
    return originalSet.call(chrome.storage.local, values);
  };
  try {
    const outcome = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /无法保存清空历史状态/);
    assert.deepEqual(state.local.fastDownloadHistory.records, before.records);
    assert.equal(state.local.fastDownloadHistory.pendingClear, before.pendingClear);
    assert.equal(rpc.removeResult.length, removeCallsBefore);
  } finally {
    chrome.storage.local.set = originalSet;
  }
  return 'initial write failure: explicit error, records intact, no aria2 removal';
});

await test('pendingClear write on successful cleanup failure retains pending and retries', async () => {
  rpc.stopped.push(makeTask('gid-storage-finish-fail'));
  await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  const originalSet = chrome.storage.local.set;
  let failedOnce = false;
  chrome.storage.local.set = async (values) => {
    if (!failedOnce &&
        values.fastDownloadHistory?.pendingClear === false &&
        Array.isArray(values.fastDownloadHistory.records) &&
        values.fastDownloadHistory.records.length === 0) {
      failedOnce = true;
      throw new Error('pending clear finish write failed');
    }
    return originalSet.call(chrome.storage.local, values);
  };
  try {
    const clear = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
    assert.equal(clear.ok, true);
    assert.equal(clear.pendingClear, true);
    assert.equal(state.local.fastDownloadHistory.pendingClear, true);
    assert.equal(state.local.fastDownloadHistory.records.length, 0);
  } finally {
    chrome.storage.local.set = originalSet;
  }
  const recovery = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.pendingClear, false);
  assert.equal(state.local.fastDownloadHistory.pendingClear, false);
  return 'failed finish write kept pending; next recovery completed without reimport';
});

await test('pendingClear survives background restart and suppresses old stopped history', async () => {
  rpc.stopped.push(makeTask('gid-restart-pending-old'));
  await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('RPC offline'); };
  try {
    const clear = await sendMessage(listeners, { type: 'fastdownload:clear-history' });
    assert.equal(clear.ok, true);
    assert.equal(clear.pendingClear, true);
    assert.equal(state.local.fastDownloadHistory.pendingClear, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
  await import(`../extension/background.js?history-bg-restart=${Date.now()}`);
  await waitFor(() => {
    const history = state.local.fastDownloadHistory;
    return history.pendingClear === false && history.records.length === 0 && rpc.stopped.length === 0;
  }, { timeout: 5000, label: 'background restart pending clear recovery' });
  rpc.stopped.push(makeTask('gid-after-background-restart'));
  const outcome = await sendMessage(listeners, { type: 'fastdownload:sync-history' });
  assert.equal(outcome.ok, true);
  assert.equal(state.local.fastDownloadHistory.records.length, 1);
  assert.equal(state.local.fastDownloadHistory.records[0].gid, 'gid-after-background-restart');
  return 'new background recovered pendingClear; old results not reimported; new task recorded';
});

await test('v1 tombstone survives a real background module restart and blocks duplicate stopped history', async () => {
  const legacyGid = 'gid-legacy-bg-restart';
  const legacyTask = makeTask(legacyGid);
  const legacyServer = await serverFingerprintForRpcUrl('http://127.0.0.1:6800/jsonrpc');
  const legacyUrl = legacyTask.files[0].uris[0].uri;
  const legacyHash = await urlFingerprint(legacyUrl);
  const legacyId = await historyIdFor(legacyServer, legacyGid, legacyHash, 4096);
  state.local.fastDownloadHistory = {
    schemaVersion: 1,
    records: [],
    tombstones: [{
      id: legacyId,
      gid: legacyGid,
      serverFingerprint: legacyServer,
      urlFingerprint: legacyHash,
      totalLength: 4096,
      deletedAt: 100
    }]
  };
  rpc.stopped = [clone(legacyTask)];
  await import(`../extension/background.js?history-bg-legacy-restart=${Date.now()}`);
  await waitFor(() => {
    const history = state.local.fastDownloadHistory;
    return history?.schemaVersion === 2 &&
      history.tombstones?.length === 1 &&
      history.records?.length === 0 &&
      Object.keys(history.instances || {}).length >= 1;
  }, { timeout: 5000, label: 'legacy tombstone after background restart' });
  const history = state.local.fastDownloadHistory;
  assert.equal(history.records.length, 0);
  assert.equal(history.tombstones[0].id, legacyId);
  return 'new background migrated v1 state and duplicate stopped result was suppressed';
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
