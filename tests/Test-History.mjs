import assert from 'node:assert/strict';
import { urlFingerprint } from '../extension/lib/privacy.js';
import {
  HISTORY_KEY,
  HISTORY_CORRUPT_KEY,
  HistoryRepository,
  HistorySchemaUnsupportedError,
  historyIdFor,
  historyRecordFromTask,
  historyRecordToTask,
  normalizeHistoryState,
  serverFingerprintForRpcUrl
} from '../extension/lib/history.js';
import { syncStoppedHistory, syncTaskHistory } from '../extension/lib/history-sync.js';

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
      const out = {};
      for (const item of key) out[item] = clone(data[item]);
      return out;
    },
    async set(values) {
      Object.assign(data, clone(values));
    },
    async getBytesInUse(key) {
      if (key === undefined || key === null) return Buffer.byteLength(JSON.stringify(data), 'utf8');
      return Buffer.byteLength(JSON.stringify({ [key]: data[key] }), 'utf8');
    }
  };
}
const SERVER_A = 'a'.repeat(64);
const SERVER_B = 'b'.repeat(64);
const SYNC_SERVER = await serverFingerprintForRpcUrl('http://127.0.0.1:6800/jsonrpc');
function makeTask(gid, {
  status = 'complete',
  url = `https://example.com/files/${gid}.bin?token=SUPERSECRET`,
  total = 4096,
  completed = 4096,
  fileName = null,
  errorMessage = null,
  errorCode = null
} = {}) {
  return {
    gid,
    status,
    totalLength: String(total),
    completedLength: String(completed),
    errorCode,
    errorMessage,
    files: [{
      index: '1',
      path: fileName || `C:\\Users\\example\\Downloads\\${gid}.bin`,
      length: String(total),
      completedLength: String(completed),
      selected: 'true',
      uris: url ? [{ uri: url, status }] : []
    }]
  };
}
function assertNoSecret(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
}

await test('new completed download is written as an independent history record', async () => {
  const storage = makeStorage({ rpcSecret: 'KEEP-SECRET' });
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-1');
  const result = await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 1000 });
  assert.equal(result.changed, 1);
  const state = await repo.read();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.records.length, 1);
  const rec = state.records[0];
  assert.equal(rec.gid, 'gid-1');
  assert.equal(rec.serverFingerprint, SERVER_A);
  assert.equal(rec.status, 'complete');
  assert.equal(rec.fileName, 'gid-1.bin');
  assert.ok(rec.id.length >= 32);
  assert.equal(rec.totalLength, 4096);
  assert.equal(rec.completedLength, 4096);
  assert.ok(rec.finishedAt > 0);
  assert.equal(storage.data.rpcSecret, 'KEEP-SECRET');
  assert.deepEqual(Object.keys(rec).sort(), [
    'completedLength', 'displayUrl', 'errorCode', 'errorMessage', 'fileName', 'finishedAt',
    'gid', 'id', 'instanceId', 'observedAt', 'serverFingerprint', 'startedAt', 'status', 'totalLength', 'urlFingerprint'
  ]);
  assertNoSecret(rec, ['SUPERSECRET', 'https://example.com/files/gid-1.bin?token']);
  return 'record persisted with whitelisted fields';
});

await test('complete, error and removed terminal states are persisted', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const tasks = [
    makeTask('gid-complete', { status: 'complete' }),
    makeTask('gid-error', { status: 'error', completed: 1024, errorCode: '22', errorMessage: 'HTTP 403 token=SUPERSECRET' }),
    makeTask('gid-removed', { status: 'removed', completed: 0 })
  ];
  await repo.upsertTasks(tasks, { serverFingerprint: SERVER_A, now: 2000 });
  const state = await repo.read();
  assert.deepEqual(state.records.map((item) => item.status).sort(), ['complete', 'error', 'removed']);
  assert.equal(state.records.find((item) => item.gid === 'gid-error').errorCode, '22');
  assertNoSecret(state.records.find((item) => item.gid === 'gid-error'), ['SUPERSECRET']);
  return 'all terminal states stored; error redacted';
});

await test('duplicate notifications are idempotent and do not write again', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-dup');
  const first = await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 3000 });
  const second = await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 4000 });
  assert.equal(first.changed, 1);
  assert.equal(second.changed, 0);
  const state = await repo.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].finishedAt, 3000);
  return 'one record after duplicate; no second write';
});

await test('same file redownload with the same GID but a new active lifecycle creates two records', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const complete = makeTask('gid-reused-same-file', { url: 'https://example.com/files/redownload.bin' });
  const active = { ...complete, status: 'active', completedLength: '0' };
  await repo.observeActiveTasks([active], { serverFingerprint: SERVER_A, now: 4500 });
  await repo.upsertTask(complete, { serverFingerprint: SERVER_A, now: 4501 });
  // A second lifecycle reuses the GID; observing it active must start a new
  // instance instead of merging into the earlier terminal record.
  await repo.observeActiveTasks([active], { serverFingerprint: SERVER_A, now: 4502 });
  await repo.upsertTask(complete, { serverFingerprint: SERVER_A, now: 4503 });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.equal(new Set(state.records.map((record) => record.id)).size, 2);
  assert.equal(new Set(state.records.map((record) => record.instanceId)).size, 2);
  assert.ok(state.instances[`${SERVER_A}|gid-reused-same-file`]);
  return 'active lifecycle creates a distinct instance for the reused GID';
});

await test('different content on a reused GID creates a new record without an active notification', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.upsertTask(makeTask('gid-reused-content', { url: 'https://example.com/files/first.bin' }), {
    serverFingerprint: SERVER_A, now: 4600
  });
  await repo.upsertTask(makeTask('gid-reused-content', { url: 'https://example.com/files/second.bin' }), {
    serverFingerprint: SERVER_A, now: 4601
  });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.deepEqual(state.records.map((record) => record.fileName).sort(), ['gid-reused-content.bin', 'gid-reused-content.bin']);
  assert.equal(new Set(state.records.map((record) => record.urlFingerprint)).size, 2);
  return 'content change creates a new instance';
});

await test('a stopped GID that disappears and reappears after a snapshot gap is a new task', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-reused-gap', { url: 'https://example.com/files/gap.bin' });
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 4700 });
  await repo.noteStoppedSnapshot([], { serverFingerprint: SERVER_A, now: 4701 });
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 4702 });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.equal(new Set(state.records.map((record) => record.instanceId)).size, 2);
  return 'snapshot gap retires the old instance and admits the new one';
});

await test('explicit new-instance registration separates a reused GID even with identical content', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-explicit-instance', { url: 'https://example.com/files/same.bin' });
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 4750 });
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 4751, forceNewInstance: true });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.equal(new Set(state.records.map((record) => record.instanceId)).size, 2);
  return 'explicit new instance creates a second record';
});

await test('Service Worker restart resolves a persisted active instance to one terminal record', async () => {
  const storage = makeStorage();
  const first = new HistoryRepository({ storage });
  const task = makeTask('gid-sw-instance', { url: 'https://example.com/files/sw.bin' });
  await first.observeActiveTasks([{ ...task, status: 'active', completedLength: '128' }], {
    serverFingerprint: SERVER_A, now: 4800
  });
  // A new repository instance simulates a Service Worker restart between
  // start and completion.
  const second = new HistoryRepository({ storage });
  await second.upsertTask(task, { serverFingerprint: SERVER_A, now: 4801 });
  await second.upsertTask(task, { serverFingerprint: SERVER_A, now: 4802 });
  const state = await second.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].instanceId, state.instances[`${SERVER_A}|gid-sw-instance`].instanceId);
  return 'persisted active instance maps to one terminal record after restart';
});

await test('two simultaneous completions retain both records without overwrite', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const [a, b] = await Promise.all([
    repo.upsertTask(makeTask('gid-a'), { serverFingerprint: SERVER_A, now: 5000 }),
    repo.upsertTask(makeTask('gid-b'), { serverFingerprint: SERVER_A, now: 5001 })
  ]);
  assert.equal(a.changed, 1);
  assert.equal(b.changed, 1);
  const state = await repo.read();
  assert.deepEqual(state.records.map((item) => item.gid).sort(), ['gid-a', 'gid-b']);
  return 'both concurrent writes retained';
});

await test('GID reuse on another RPC server is a separate record', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.upsertTask(makeTask('same-gid', { url: 'https://example.com/files/a.bin' }), { serverFingerprint: SERVER_A, now: 6000 });
  await repo.upsertTask(makeTask('same-gid', { url: 'https://example.com/files/a.bin' }), { serverFingerprint: SERVER_B, now: 6001 });
  const state = await repo.read();
  assert.equal(state.records.length, 2);
  assert.deepEqual([...new Set(state.records.map((item) => item.serverFingerprint))].sort(), [SERVER_A, SERVER_B]);
  return 'server fingerprint separates endpoints';
});

await test('parallel writes are serialized by the HistoryRepository', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const tasks = Array.from({ length: 12 }, (_, index) => makeTask(`gid-concurrent-${index}`));
  const outcomes = await Promise.all(tasks.map((task, index) =>
    repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 7000 + index })
  ));
  assert.equal(outcomes.filter((item) => item.changed === 1).length, 12);
  const state = await repo.read();
  assert.equal(state.records.length, 12);
  return '12 concurrent writes all retained';
});

await test('max records pruning keeps newest and preserves settings', async () => {
  const storage = makeStorage({ rpcSecret: 'KEEP-SECRET' });
  const repo = new HistoryRepository({ storage, maxRecords: 3 });
  for (let index = 0; index < 6; index += 1) {
    await repo.upsertTask(makeTask(`gid-limit-${index}`), { serverFingerprint: SERVER_A, now: 8000 + index });
  }
  const state = await repo.read();
  assert.equal(state.records.length, 3);
  assert.deepEqual(state.records.map((item) => item.gid).sort(), ['gid-limit-3', 'gid-limit-4', 'gid-limit-5']);
  assert.equal(storage.data.rpcSecret, 'KEEP-SECRET');
  return 'newest 3 retained';
});

await test('byte budget pruning keeps serialized history under the configured budget', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage, maxBytes: 6000 });
  for (let index = 0; index < 20; index += 1) {
    await repo.upsertTask(makeTask(`gid-bytes-${index}`, { fileName: `long-name-${'x'.repeat(80)}-${index}.bin` }), {
      serverFingerprint: SERVER_A,
      now: 9000 + index
    });
  }
  const state = await repo.read();
  assert.ok(state.records.length > 0 && state.records.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify({ schemaVersion: 2, records: state.records, tombstones: state.tombstones, instances: state.instances })) <= 6000);
  assert.equal(state.records[0].gid, 'gid-bytes-19');
  return `${state.records.length} records retained within budget`;
});

await test('single delete adds a tombstone and prevents re-import of the same result', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-delete');
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 10000 });
  const state = await repo.read();
  const id = state.records[0].id;
  const deleted = await repo.deleteRecord(id);
  assert.equal(deleted.record.gid, 'gid-delete');
  assert.equal((await repo.read()).records.length, 0);
  const replay = await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 10001 });
  assert.equal(replay.changed, 0);
  assert.equal((await repo.read()).records.length, 0);
  assert.equal((await repo.read()).tombstones.length, 1);
  return 'tombstone blocks re-import';
});

await test('suppressing a live stopped task also removes an existing matching history record', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  const task = makeTask('gid-suppress-live');
  await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 10500 });
  const result = await repo.suppressTasks([task], { serverFingerprint: SERVER_A, now: 10501 });
  assert.equal(result.suppressed, 1);
  const state = await repo.read();
  assert.equal(state.records.length, 0);
  assert.equal(state.tombstones.length, 1);
  assert.equal((await repo.upsertTask(task, { serverFingerprint: SERVER_A, now: 10502 })).changed, 0);
  return 'suppression removes matching record and prevents reimport';
});

await test('clear history removes records, retains tombstones and does not touch settings', async () => {
  const storage = makeStorage({ rpcSecret: 'KEEP-SECRET', split: 8 });
  const repo = new HistoryRepository({ storage });
  await repo.upsertTask(makeTask('gid-clear-a'), { serverFingerprint: SERVER_A, now: 11000 });
  await repo.upsertTask(makeTask('gid-clear-b'), { serverFingerprint: SERVER_A, now: 11001 });
  const result = await repo.clearRecords();
  assert.equal(result.removedRecords.length, 2);
  assert.equal((await repo.read()).records.length, 0);
  assert.equal((await repo.read()).tombstones.length, 2);
  assert.equal(storage.data.rpcSecret, 'KEEP-SECRET');
  assert.equal(storage.data.split, 8);
  const replay = await repo.upsertTasks([makeTask('gid-clear-a'), makeTask('gid-clear-b')], { serverFingerprint: SERVER_A, now: 11002 });
  assert.equal(replay.changed, 0);
  return 'clear is local + tombstones; settings intact';
});

await test('storage write failure rejects and read failure returns an empty error state', async () => {
  const failingStorage = {
    async get() { return {}; },
    async set() { throw new Error('quota exceeded'); }
  };
  const repo = new HistoryRepository({ storage: failingStorage });
  await assert.rejects(() => repo.upsertTask(makeTask('gid-fail-write'), { serverFingerprint: SERVER_A }), /quota exceeded/);

  const failingRead = {
    async get() { throw new Error('storage read failed'); },
    async set() { throw new Error('should not write'); }
  };
  const readRepo = new HistoryRepository({ storage: failingRead });
  const state = await readRepo.read();
  assert.equal(state.records.length, 0);
  assert.match(state.error, /storage read failed/);
  await assert.rejects(() => readRepo.upsertTask(makeTask('gid-fail-read'), { serverFingerprint: SERVER_A }), /storage read failed/);
  return 'both failure paths reported';
});

await test('corrupt history is isolated, marker recorded and unrelated settings preserved', async () => {
  const storage = makeStorage({
    rpcSecret: 'KEEP-SECRET',
    [HISTORY_KEY]: { schemaVersion: 1, records: 'not-an-array' }
  });
  const repo = new HistoryRepository({ storage });
  const read = await repo.read();
  assert.equal(read.corrupt, true);
  assert.equal(read.records.length, 0);
  await repo.upsertTask(makeTask('gid-after-corrupt'), { serverFingerprint: SERVER_A, now: 12000 });
  const state = await repo.read();
  assert.equal(state.records.length, 1);
  assert.ok(storage.data[HISTORY_CORRUPT_KEY]);
  assert.equal(storage.data.rpcSecret, 'KEEP-SECRET');
  assertNoSecret(storage.data, ['not-an-array']);
  return 'corrupt records discarded; marker only; settings intact';
});

await test('schema v1 records migrate to v2 instances without changing their stable record ids', async () => {
  const legacyRecord = {
    id: 'legacy-v1-record-id',
    gid: 'gid-v1',
    serverFingerprint: SERVER_A,
    fileName: 'gid-v1.bin',
    displayUrl: 'https://example.com/…/v1.bin',
    urlFingerprint: await urlFingerprint('https://example.com/files/v1.bin'),
    totalLength: 512,
    completedLength: 512,
    status: 'complete',
    finishedAt: 100,
    observedAt: 100
  };
  const storage = makeStorage({ [HISTORY_KEY]: { schemaVersion: 1, records: [legacyRecord], tombstones: [] } });
  const repo = new HistoryRepository({ storage });
  const state = await repo.read();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.records[0].id, 'legacy-v1-record-id');
  assert.equal(state.records[0].instanceId, 'legacy-v1-record-id');
  assert.equal(state.instances[`${SERVER_A}|gid-v1`].instanceId, 'legacy-v1-record-id');
  // A duplicate of the same task must still update the legacy record rather
  // than creating a second record with a new instance id.
  await repo.upsertTask({
    ...makeTask('gid-v1', { url: 'https://example.com/files/v1.bin' }),
    totalLength: '512',
    completedLength: '512'
  }, { serverFingerprint: SERVER_A, now: 900 });
  const after = await repo.read();
  assert.equal(after.records.length, 1);
  assert.equal(after.records[0].id, 'legacy-v1-record-id');
  return 'v1 id and instance preserved';
});

await test('schema v0 migrates to v2 and future schema is not overwritten', async () => {
  const legacy = {
    schemaVersion: 0,
    records: [{
      gid: 'gid-legacy',
      serverFingerprint: SERVER_A,
      fileName: 'legacy.bin',
      displayUrl: 'https://example.com/…/legacy.bin',
      status: 'complete',
      totalLength: 10,
      completedLength: 10,
      finishedAt: 100,
      observedAt: 100
    }]
  };
  const storage = makeStorage({ [HISTORY_KEY]: legacy });
  const repo = new HistoryRepository({ storage });
  const state = await repo.read();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.records.length, 1);
  assert.ok(state.records[0].id);
  await repo.initialize();
  assert.equal(storage.data[HISTORY_KEY].schemaVersion, 2);
  assert.equal(storage.data[HISTORY_KEY].records.length, 1);

  const futureStorage = makeStorage({ [HISTORY_KEY]: { schemaVersion: 99, records: [] } });
  const futureRepo = new HistoryRepository({ storage: futureStorage });
  const future = await futureRepo.read();
  assert.equal(future.unsupported, true);
  await assert.rejects(
    () => futureRepo.upsertTask(makeTask('gid-future'), { serverFingerprint: SERVER_A }),
    (error) => error instanceof HistorySchemaUnsupportedError
  );
  assert.equal(futureStorage.data[HISTORY_KEY].schemaVersion, 99);
  return 'v0 migrated; v99 left untouched';
});

await test('signed URLs, credentials, query, fragment, headers and RPC secrets never reach history storage', async () => {
  const storage = makeStorage({ rpcSecret: 'RPC-SECRET-VALUE' });
  const repo = new HistoryRepository({ storage });
  const tasks = [
    makeTask('gid-plain', { url: 'https://example.com/file.zip' }),
    makeTask('gid-creds', { url: 'https://user:password@example.com/private/token-dir/file.zip?token=TOPSECRET#fragment' }),
    makeTask('gid-query', { url: 'https://example.com/file.zip?a=1&signature=SIGSECRET' }),
    makeTask('gid-fragment', { url: 'https://example.com/file.zip#FRAGMENTSECRET' }),
    makeTask('gid-signed', { url: 'https://example.com/private-token-dir/secret.zip?sig=SIGNEDSIG&token=SIGNEDTOKEN' }),
    makeTask('gid-error', {
      status: 'error',
      url: 'https://example.com/file.zip?token=ERRSECRET',
      errorMessage: 'HTTP 403 Authorization: Bearer AUTHTOKEN Cookie: COOKIEVALUE https://example.com/get?token=ERR2'
    })
  ];
  await repo.upsertTasks(tasks, { serverFingerprint: SERVER_A, now: 13000 });
  const state = await repo.read();
  assert.equal(state.records.length, tasks.length);
  const text = JSON.stringify(storage.data[HISTORY_KEY]);
  for (const secret of [
    'TOPSECRET', 'SIGSECRET', 'FRAGMENTSECRET', 'SIGNEDSIG', 'SIGNEDTOKEN',
    'ERRSECRET', 'AUTHTOKEN', 'COOKIEVALUE', 'ERR2', 'user:password', 'RPC-SECRET-VALUE'
  ]) {
    assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
  }
  assert.ok(state.records.find((item) => item.gid === 'gid-signed').displayUrl.endsWith('/…/[已隐藏文件名]'));
  assert.equal(state.records.find((item) => item.gid === 'gid-error').errorMessage.includes('Authorization: Bearer AUTHTOKEN'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(state.records[0], 'url'), false);
  return 'all sensitive forms stripped or redacted';
});

await test('getUsage uses getBytesInUse when available and falls back to estimate', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.upsertTask(makeTask('gid-usage'), { serverFingerprint: SERVER_A, now: 14000 });
  const usage = await repo.getUsage();
  assert.equal(usage.source, 'getBytesInUse');
  assert.ok(usage.bytes > 0);

  const noUsageStorage = makeStorage();
  delete noUsageStorage.getBytesInUse;
  const estimateRepo = new HistoryRepository({ storage: noUsageStorage });
  await estimateRepo.upsertTask(makeTask('gid-usage-2'), { serverFingerprint: SERVER_A, now: 14001 });
  const estimated = await estimateRepo.getUsage();
  assert.equal(estimated.source, 'estimate');
  assert.ok(estimated.bytes > 0);
  return 'both usage sources verified';
});

await test('historyRecordFromTask rejects non-terminal tasks and maps to a view task', async () => {
  const active = await historyRecordFromTask(makeTask('gid-active', { status: 'active' }), { serverFingerprint: SERVER_A });
  assert.equal(active, null);
  const paused = await historyRecordFromTask(makeTask('gid-paused', { status: 'paused' }), { serverFingerprint: SERVER_A });
  assert.equal(paused, null);
  const rec = await historyRecordFromTask(makeTask('gid-view'), { serverFingerprint: SERVER_A, now: 15000 });
  const view = historyRecordToTask(rec);
  assert.equal(view.historyOnly, true);
  assert.equal(view.status, 'complete');
  assert.equal(view.files[0].path, 'gid-view.bin');
  return 'non-terminal states excluded';
});

function makeSyncClient(tasks = []) {
  return {
    url: 'http://127.0.0.1:6800/jsonrpc',
    async getGlobalStat() { return { numStopped: String(tasks.length) }; },
    async tellStopped(offset, num) { return clone(tasks.slice(offset, offset + num)); },
    async tellStatus(gid) {
      const item = tasks.find((task) => task.gid === gid);
      if (!item) throw new Error(`GID ${gid} is not found`);
      return clone(item);
    }
  };
}
async function legacyTombstoneFixture(gid = 'gid-v1-legacy') {
  const task = makeTask(gid);
  const uri = task.files[0].uris[0].uri;
  const urlHash = await urlFingerprint(uri);
  const legacyId = await historyIdFor(SYNC_SERVER, gid, urlHash, 4096);
  const storage = makeStorage({
    [HISTORY_KEY]: {
      schemaVersion: 1,
      records: [],
      tombstones: [{
        id: legacyId,
        gid,
        serverFingerprint: SYNC_SERVER,
        urlFingerprint: urlHash,
        totalLength: 4096,
        deletedAt: 100
      }]
    }
  });
  return { task, legacyId, storage };
}

await test('v1 legacy tombstone migrates to v2 and suppresses duplicate stopped writes', async () => {
  const { task, legacyId, storage } = await legacyTombstoneFixture();
  const repo = new HistoryRepository({ storage });
  await repo.initialize();
  const migrated = await repo.read();
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.records.length, 0);
  assert.equal(migrated.tombstones.length, 1);
  assert.equal(migrated.tombstones[0].id, legacyId);
  assert.equal(migrated.tombstones[0].instanceId, null);
  const client = makeSyncClient([task]);
  const first = await syncStoppedHistory({ client, repository: repo, now: 9000 });
  assert.equal(first.synced, 0);
  assert.equal((await repo.read()).records.length, 0);
  await syncStoppedHistory({ client, repository: repo, now: 9001 });
  await syncTaskHistory({ client, repository: repo, gid: task.gid, now: 9002 });
  const after = await repo.read();
  assert.equal(after.records.length, 0);
  assert.equal(after.tombstones.length, 1);
  return 'v1 tombstone preserved; duplicate stopped and notification writes blocked';
});

await test('v1 tombstone migration is idempotent across repeated loads and a Service Worker restart', async () => {
  const { task, legacyId, storage } = await legacyTombstoneFixture('gid-v1-reload');
  const first = new HistoryRepository({ storage });
  await first.initialize();
  await first.initialize();
  const second = new HistoryRepository({ storage });
  await second.initialize();
  const client = makeSyncClient([task]);
  await syncStoppedHistory({ client, repository: second, now: 9100 });
  await syncStoppedHistory({ client, repository: second, now: 9101 });
  const state = await new HistoryRepository({ storage }).read();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.records.length, 0);
  assert.equal(state.tombstones.length, 1);
  assert.equal(state.tombstones[0].id, legacyId);
  return 'repeated migration/restart preserves exactly one legacy tombstone';
});

await test('v1 tombstone does not block a different URL or different size on reused GID', async () => {
  const { task, storage } = await legacyTombstoneFixture('gid-v1-different');
  const repo = new HistoryRepository({ storage });
  await repo.initialize();
  const otherUrl = makeTask('gid-v1-different', { url: 'https://example.com/files/other.bin?token=OTHER' });
  const otherSize = makeTask('gid-v1-different', { total: 8192, completed: 8192 });
  await syncStoppedHistory({ client: makeSyncClient([otherUrl]), repository: repo, now: 9200 });
  let state = await repo.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].gid, 'gid-v1-different');
  await syncStoppedHistory({ client: makeSyncClient([otherSize]), repository: repo, now: 9201 });
  state = await repo.read();
  assert.equal(state.records.length, 2);
  return 'different URL and size create new records despite legacy tombstone';
});

await test('v1 tombstone still permits a new active lifecycle for the same GID', async () => {
  const { task, legacyId, storage } = await legacyTombstoneFixture('gid-v1-active');
  const repo = new HistoryRepository({ storage });
  await repo.initialize();
  const active = { ...task, status: 'active', completedLength: '0' };
  await repo.observeActiveTasks([active], { serverFingerprint: SYNC_SERVER, now: 9300 });
  const activeState = await repo.read();
  const observedInstanceId = activeState.instances[`${SYNC_SERVER}|${task.gid}`]?.instanceId;
  assert.ok(observedInstanceId);
  const complete = { ...task, status: 'complete', completedLength: '4096' };
  await syncTaskHistory({ client: makeSyncClient([complete]), repository: repo, gid: task.gid, now: 9301 });
  const state = await repo.read();
  assert.equal(state.records.length, 1);
  assert.equal(state.records[0].instanceId, observedInstanceId);
  assert.notEqual(state.records[0].instanceId, legacyId);
  assert.equal(state.records[0].status, 'complete');
  assert.equal(state.tombstones.length, 1);
  return 'active observation mints a new instance; legacy tombstone remains';
});

await test('pendingClear blocks every terminal repository write entry point', async () => {
  const storage = makeStorage();
  const repo = new HistoryRepository({ storage });
  await repo.clearRecords({ serverFingerprint: SERVER_A, pendingClear: true, now: 9400 });
  const complete = makeTask('gid-pending-repo');
  const error = makeTask('gid-pending-repo-error', { status: 'error' });
  const active = { ...complete, gid: 'gid-pending-active', status: 'active', completedLength: '0' };
  await repo.upsertTask(complete, { serverFingerprint: SERVER_A, now: 9401 });
  await repo.upsertTasks([complete, error], { serverFingerprint: SERVER_A, now: 9402 });
  await repo.noteStoppedSnapshot([complete, error], { serverFingerprint: SERVER_A, now: 9403 });
  await repo.observeActiveTasks([active], { serverFingerprint: SERVER_A, now: 9404 });
  const state = await repo.read();
  assert.equal(state.records.length, 0);
  assert.equal(state.pendingClear, true);
  assert.equal(Object.values(state.instances).filter((item) => item.status === 'active').length, 1);
  return 'upsert, snapshot and active paths all honor pendingClear; active tracking remains';
});

await test('RPC endpoint fingerprint is stable and excludes credentials and query', async () => {
  const a = await serverFingerprintForRpcUrl('http://127.0.0.1:6800/jsonrpc');
  const b = await serverFingerprintForRpcUrl('http://127.0.0.1:6800/jsonrpc?token=should-not-matter');
  const c = await serverFingerprintForRpcUrl('http://127.0.0.1:6801/jsonrpc');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[a-f0-9]{64}$/);
  return 'stable endpoint hash';
});

await test('normalizeHistoryState drops non-terminal and malformed records', async () => {
  const normalized = normalizeHistoryState({
    schemaVersion: 1,
    records: [
      { id: 'bad-status', gid: 'g', serverFingerprint: SERVER_A, status: 'active' },
      { id: 'bad-gid', gid: '', serverFingerprint: SERVER_A, status: 'complete' },
      { id: 'good', gid: 'good-gid', serverFingerprint: SERVER_A, status: 'complete', fileName: 'ok.bin' }
    ]
  });
  assert.equal(normalized.state.records.length, 1);
  assert.equal(normalized.state.records[0].id, 'good');
  assert.equal(normalized.corrupt, false);
  return 'only valid terminal records survive';
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
