import assert from 'node:assert/strict';
import { interceptDownload, recoverInterceptions } from '../extension/lib/intercept.js';
import { redactUrl, urlFingerprint } from '../extension/lib/privacy.js';

const DOWNLOAD_ID = 7;
const SIGNED_URL = 'https://example.com/private-token-dir/file.bin?X-Amz-Signature=deadbeef&token=SUPERSECRET';
const DISPLAY_URL = redactUrl(SIGNED_URL);
const TRUSTED_SHA = 'a'.repeat(64);
const POLICY = {
  evidenceTimeoutMs: 100,
  pollIntervalMs: 5,
  cleanupTimeoutMs: 50,
  cleanupPollIntervalMs: 1,
  browserCancelAttempts: 2,
  browserCancelPollMs: 1,
  browserRecoveryAttemptsPerPass: 2,
  browserRecoveryMaxAttempts: 3,
  browserRecoveryRetryMs: 1,
  browserRecoveryMaxDelayMs: 2,
  browserRecoveryVerifyMs: 1,
  recoveryEvidenceTimeoutMs: 100,
  recoveryMinAgeMs: 0
};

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

function makeClock() {
  let value = 0;
  return {
    now: () => value,
    sleep: async (ms) => { value += Math.max(0, Number(ms) || 0); },
    time: () => value
  };
}

function task(status, completedLength = 0, totalLength = 0, extra = {}) {
  return {
    status,
    completedLength: String(completedLength),
    totalLength: String(totalLength),
    ...extra
  };
}

function makeClient({
  tasks = [],
  existing = null,
  findHash = null,
  addError = null,
  tellError = null,
  cancelError = null,
  addGid = 'gid-new'
} = {}) {
  let index = 0;
  let lastTask = null;
  return {
    calls: [],
    async findByUrl(url) {
      this.calls.push(['findByUrl', url]);
      return existing;
    },
    async findByUrlHash(hash) {
      this.calls.push(['findByUrlHash', hash]);
      return findHash;
    },
    async addUri(urls, options) {
      this.calls.push(['addUri', urls, options]);
      if (addError) throw addError;
      return addGid;
    },
    async tellStatus(gid) {
      this.calls.push(['tellStatus', gid]);
      if (tellError) throw tellError;
      const current = tasks[Math.min(index, tasks.length - 1)];
      index += 1;
      lastTask = current;
      return current;
    },
    async getFiles(gid) {
      this.calls.push(['getFiles', gid]);
      if (lastTask?.files) return lastTask.files;
      if (lastTask?.status === 'complete' && Number(lastTask.totalLength) > 0) {
        const total = Number(lastTask.totalLength);
        return [{ index: '1', path: 'C:/tmp/fastdownload.bin', length: total, completedLength: total, selected: 'true' }];
      }
      return [];
    },
    async cancelTask(gid, options) {
      this.calls.push(['cancelTask', gid, options]);
      if (cancelError) throw cancelError;
    }
  };
}

function makeDownloads({
  state = 'in_progress',
  paused = false,
  canResume = true,
  error = null,
  states = null,
  cancelImpl = null,
  resumeImpl = null
} = {}) {
  const item = { id: DOWNLOAD_ID, state, paused, canResume, error };
  const calls = [];
  let index = 0;
  return {
    item,
    calls,
    cancelImpl,
    resumeImpl,
    async get() {
      calls.push('get');
      let snapshot = { ...item };
      if (states) {
        const next = states[Math.min(index, states.length - 1)];
        index += 1;
        if (next) snapshot = { ...snapshot, ...next };
      }
      return snapshot;
    },
    async pause() {
      calls.push('pause');
      item.paused = true;
    },
    async resume() {
      calls.push('resume');
      if (this.resumeImpl) return this.resumeImpl();
      item.state = 'in_progress';
      item.paused = false;
      item.error = null;
    },
    async cancel() {
      calls.push('cancel');
      if (this.cancelImpl) return this.cancelImpl();
      item.state = 'interrupted';
      item.paused = false;
      item.canResume = false;
      item.error = 'USER_CANCELED';
    },
    async erase() {
      calls.push('erase');
    }
  };
}

function makePending(initial = {}) {
  const map = structuredClone(initial);
  const writes = [];
  return {
    map,
    writes,
    async entries() {
      return structuredClone(map);
    },
    async set(id, patch) {
      map[id] = { ...(map[id] || {}), ...structuredClone(patch) };
      writes.push(['set', String(id), structuredClone(patch)]);
    },
    async clear(id) {
      delete map[id];
      writes.push(['clear', String(id)]);
    }
  };
}

function assertNoRaw(value) {
  const text = JSON.stringify(value);
  for (const secret of ['SUPERSECRET', 'deadbeef', 'private-token-dir', 'token=']) {
    assert.ok(!text.includes(secret), `sensitive value leaked: ${secret}\n${text}`);
  }
}

async function runFirstByte({
  client = makeClient({ tasks: [task('waiting'), task('active', 1024, 4096)] }),
  downloads = makeDownloads(),
  policy = {},
  recordStatus = async () => {}
} = {}) {
  const clock = makeClock();
  const pending = makePending();
  const run = await interceptDownload({
    downloadId: DOWNLOAD_ID,
    url: SIGNED_URL,
    client,
    options: { dir: 'C:\\temporary-test-dir' },
    downloads,
    pending,
    markSubmitted: async () => {},
    recordStatus,
    policy: { ...POLICY, ...policy },
    now: clock.now,
    sleep: clock.sleep
  });
  return { run, client, downloads, pending, clock };
}

async function runRecovery({
  client,
  downloads,
  pending,
  policy = {},
  statuses = [],
  verifyCompletion,
  verificationAdapters
}) {
  await recoverInterceptions({
    client,
    downloads,
    pending,
    recordStatus: async (status) => { statuses.push(status); },
    policy: { ...POLICY, ...policy },
    now: () => 100,
    sleep: async () => {},
    verifyCompletion,
    verificationAdapters
  });
  return statuses;
}

await test('first byte enters monitoring without cancelling browser', async () => {
  const first = await runFirstByte();
  assert.equal(first.run.outcome, 'monitoring');
  assert.ok(first.downloads.item.paused);
  assert.equal(first.downloads.calls.filter((call) => call === 'cancel').length, 0);
  assert.equal(first.downloads.calls.filter((call) => call === 'erase').length, 0);
  assert.equal(first.client.calls.filter((call) => call[0] === 'cancelTask').length, 0);
  assert.equal(first.pending.map[DOWNLOAD_ID].stage, 'monitoring');
  return 'browser remains paused, no cancel';
});

await test('first byte then network failure restores browser and keeps monitoring', async () => {
  const first = await runFirstByte();
  const statuses = [];
  await runRecovery({
    client: makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] }),
    downloads: first.downloads,
    pending: first.pending,
    statuses
  });
  assert.ok(first.downloads.calls.includes('resume'));
  assert.equal(first.pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
  first.downloads.item.state = 'complete';
  first.downloads.item.paused = false;
  await runRecovery({
    client: makeClient({ tasks: [] }),
    downloads: first.downloads,
    pending: first.pending,
    statuses
  });
  assert.deepEqual(first.pending.map, {});
  assert.equal(statuses.at(-1).reason, 'browser-recovered');
  assertNoRaw(statuses);
});

await test('mid-download HTTP 403 restores browser', async () => {
  const first = await runFirstByte();
  const statuses = [];
  await runRecovery({
    client: makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '22', errorMessage: 'HTTP 403' })] }),
    downloads: first.downloads,
    pending: first.pending,
    statuses
  });
  assert.ok(first.downloads.calls.includes('resume'));
  assert.equal(first.pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
});

await test('disk-full task restores browser', async () => {
  const first = await runFirstByte();
  const statuses = [];
  await runRecovery({
    client: makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '9' })] }),
    downloads: first.downloads,
    pending: first.pending,
    statuses
  });
  assert.ok(first.downloads.calls.includes('resume'));
  assert.equal(first.pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
});

await test('aria2 complete retires the paused browser fallback', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: {
      stage: 'monitoring',
      gid: 'gid-monitor',
      displayUrl: DISPLAY_URL,
      urlHash: await urlFingerprint(SIGNED_URL),
      ts: 0,
      startedAt: 0
    }
  });
  const statuses = [];
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    statuses,
    verificationAdapters: {
      expectedSha256: TRUSTED_SHA,
      hashFile: async () => TRUSTED_SHA
    }
  });
  assert.ok(downloads.calls.includes('cancel'));
  assert.ok(downloads.calls.includes('erase'));
  assert.deepEqual(pending.map, {});
  assert.equal(statuses.at(-1).ok, true);
});

await test('aria2 complete with incomplete length restores browser', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const statuses = [];
  const client = makeClient({ tasks: [task('complete', 1024, 4096)] });
  await runRecovery({
    client,
    downloads,
    pending,
    statuses
  });
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(statuses.at(-1).reason, 'browser-recovered');
  assert.deepEqual(pending.map, {});
});

await test('timed-out addUri adopts a task found by URL hash', async () => {
  const downloads = makeDownloads({ paused: false });
  const pending = makePending();
  const client = makeClient({
    addError: new Error('client timed out'),
    findHash: { gid: 'gid-spawned' },
    tasks: [task('active', 1024, 4096)]
  });
  const clock = makeClock();
  const result = await interceptDownload({
    downloadId: DOWNLOAD_ID,
    url: SIGNED_URL,
    client,
    options: {},
    downloads,
    pending,
    recordStatus: async () => {},
    policy: POLICY,
    now: clock.now,
    sleep: clock.sleep
  });
  assert.equal(result.outcome, 'monitoring');
  assert.equal(client.calls.filter((call) => call[0] === 'addUri').length, 1);
  assert.equal(client.calls.filter((call) => call[0] === 'findByUrlHash').length, 1);
  assert.ok(!downloads.calls.includes('resume'));
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'monitoring');
});

await test('browser complete during monitoring cleans aria2 without browser cancel', async () => {
  const downloads = makeDownloads({ state: 'complete', paused: false });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('active', 1024, 4096)] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(client.calls.filter((call) => call[0] === 'cancelTask').length, 1);
  assert.ok(!downloads.calls.includes('cancel'));
  assert.equal(downloads.calls.includes('erase'), false);
  assert.deepEqual(pending.map, {});
});

await test('user-resumed browser stops aria2 monitoring', async () => {
  const downloads = makeDownloads({ paused: false });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('active', 1024, 4096)] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(client.calls.filter((call) => call[0] === 'cancelTask').length, 1);
  assert.equal(statuses.at(-1).reason, 'browser-resumed');
  assert.deepEqual(pending.map, {});
});

await test('RPC outage preserves monitoring state and does not restore or delete', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tellError: new Error('RPC unavailable') });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'monitoring');
  assert.ok(!downloads.calls.includes('resume'));
  assert.equal(client.calls.filter((call) => call[0] === 'cancelTask').length, 0);
  assert.equal(statuses.at(-1).ok, true);

  const statuses2 = [];
  await runRecovery({
    client: makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] }),
    downloads,
    pending,
    statuses: statuses2
  });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(statuses2.at(-1).ok, true);
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client: makeClient({ tasks: [] }), downloads, pending, statuses: statuses2 });
  assert.deepEqual(pending.map, {});
});

await test('Service Worker pausing-stage recovery resumes browser', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'pausing', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({ client: makeClient(), downloads, pending });
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client: makeClient(), downloads, pending });
  assert.deepEqual(pending.map, {});
});

await test('addUri-returned-before-gid race is adopted by URL hash, not resubmitted', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: {
      stage: 'submitting',
      displayUrl: DISPLAY_URL,
      urlHash: await urlFingerprint(SIGNED_URL),
      ts: 0
    }
  });
  const client = makeClient({ findHash: { gid: 'gid-orphan' }, tasks: [task('active', 1024, 4096)] });
  await runRecovery({ client, downloads, pending });
  assert.equal(client.calls.filter((call) => call[0] === 'addUri').length, 0);
  assert.equal(client.calls.filter((call) => call[0] === 'findByUrlHash').length, 1);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'monitoring');
  assert.equal(pending.map[DOWNLOAD_ID].gid, 'gid-orphan');
});

await test('submitting state with no matching task resumes browser and never resubmits', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: {
      stage: 'submitting',
      displayUrl: DISPLAY_URL,
      urlHash: await urlFingerprint(SIGNED_URL),
      ts: 0
    }
  });
  const client = makeClient({ findHash: null });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(client.calls.filter((call) => call[0] === 'addUri').length, 0);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client, downloads, pending, statuses });
  assert.deepEqual(pending.map, {});
});

await test('interrupted + canResume recovers and stays monitored until complete', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: true, canResume: true, error: 'CRASH' });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(downloads.item.state, 'in_progress');
  assert.equal(downloads.item.paused, false);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client, downloads, pending, statuses });
  assert.deepEqual(pending.map, {});
  assert.equal(statuses.at(-1).reason, 'browser-recovered');
});

await test('resolved resume that remains interrupted is never reported as success', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: true, canResume: true, error: 'CRASH' });
  downloads.resumeImpl = async () => {};
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const policy = { browserRecoveryAttemptsPerPass: 1, browserRecoveryMaxAttempts: 2 };
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses, policy });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(pending.map[DOWNLOAD_ID].browserRecoveryAttempts, 1);
  await runRecovery({ client, downloads, pending, statuses, policy });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'restore-failed');
  assert.equal(downloads.item.state, 'interrupted');
  assert.equal(statuses.at(-1).ok, false);
});

await test('re-interrupted browser is resumed again while budget remains', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: true, canResume: true, error: 'CRASH' });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  downloads.item.state = 'interrupted';
  downloads.item.paused = false;
  downloads.item.canResume = true;
  downloads.item.error = 'NETWORK_CHANGED';
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(downloads.calls.filter((call) => call === 'resume').length, 2);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(downloads.item.state, 'in_progress');
});

await test('canResume=false is not resumed and retains restore-failed', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: false, canResume: false, error: 'SERVER_BAD_CONTENT' });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.ok(!downloads.calls.includes('resume'));
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'restore-failed');
  assert.equal(statuses.at(-1).reason, 'restore-failed');
});

await test('USER_CANCELED is not resumed and retains restore-failed', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: false, canResume: true, error: 'USER_CANCELED' });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.ok(!downloads.calls.includes('resume'));
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'restore-failed');
  assert.equal(statuses.at(-1).reason, 'restore-failed');
});

await test('missing DownloadItem retains restore-failed', async () => {
  const downloads = { async get() { return null; }, async resume() { throw new Error('must not resume'); } };
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'restore-failed');
  assert.equal(statuses.at(-1).reason, 'restore-failed');
});

await test('browser-recovering survives Service Worker recovery and resumes interrupted item', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: true, canResume: true, error: 'CRASH' });
  const pending = makePending({
    [DOWNLOAD_ID]: {
      stage: 'browser-recovering',
      gid: 'gid-monitor',
      displayUrl: DISPLAY_URL,
      ts: 0,
      browserRecoveryAttempts: 1
    }
  });
  const client = makeClient({ tasks: [] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.ok(downloads.calls.includes('resume'));
  assert.equal(downloads.item.state, 'in_progress');
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  assert.equal(statuses.at(-1).ok, true);
});

await test('duplicate recovery does not resume an already active browser copy', async () => {
  const downloads = makeDownloads({ paused: false });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'browser-recovering', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(downloads.calls.filter((call) => call === 'resume').length, 0);
  assert.equal(statuses.length, 0);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
  downloads.item.state = 'complete';
  downloads.item.paused = false;
  await runRecovery({ client, downloads, pending, statuses });
  assert.deepEqual(pending.map, {});
});

await test('legacy handed-off state is monitored, not deleted', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: false });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'handed-off', gid: 'gid-legacy', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('active', 1024, 4096)] });
  await runRecovery({ client, downloads, pending });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'monitoring');
  assert.equal(client.calls.filter((call) => call[0] === 'cancelTask').length, 0);
});

await test('unrestorable browser is reported and state is retained', async () => {
  const downloads = makeDownloads({ state: 'interrupted', paused: false, canResume: false, error: 'SERVER_BAD_CONTENT' });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('error', 1024, 4096, { errorCode: '21' })] });
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'restore-failed');
  assert.ok(!downloads.calls.includes('resume'));
  assert.equal(statuses.at(-1).reason, 'restore-failed');
});

await test('metadata-only completion keeps browser fallback and never retires it', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('complete', 4096, 4096)] });
  const policy = { browserCancelAttempts: 1 };
  await runRecovery({ client, downloads, pending, policy });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'complete-unverified');
  assert.equal(pending.map[DOWNLOAD_ID].completionState, 'metadata-verified');
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
  const getFilesCalls = client.calls.filter((call) => call[0] === 'getFiles').length;
  await runRecovery({ client, downloads, pending, policy });
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(client.calls.filter((call) => call[0] === 'getFiles').length, getFilesCalls);
  assert.equal(downloads.item.state, 'in_progress');
});

await test('trusted SHA completion retries browser retirement safely', async () => {
  const downloads = makeDownloads({ paused: true });
  downloads.cancelImpl = async () => {};
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('complete', 4096, 4096)] });
  const policy = { browserCancelAttempts: 1 };
  const adapters = { expectedSha256: TRUSTED_SHA, hashFile: async () => TRUSTED_SHA };
  await runRecovery({ client, downloads, pending, policy, verificationAdapters: adapters });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'retiring');
  downloads.cancelImpl = async () => {
    downloads.item.state = 'interrupted';
    downloads.item.paused = false;
  };
  await runRecovery({ client, downloads, pending, policy, verificationAdapters: adapters });
  assert.deepEqual(pending.map, {});
});

await test('totalLength=0 complete is not verified and browser stays protected', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-zero', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const statuses = [];
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 0, 0)] }),
    downloads,
    pending,
    statuses
  });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'complete-unverified');
  assert.equal(pending.map[DOWNLOAD_ID].completionState, 'complete-unverified');
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
  assert.equal(downloads.item.state, 'in_progress');
  assert.equal(statuses.at(-1).completeUnverified, true);
});

await test('missing actual file keeps browser fallback and does not cancel', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-missing', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    verificationAdapters: { statFile: async () => ({ exists: false }) }
  });
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
  assert.equal(downloads.calls.includes('resume'), true);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
});

await test('filesystem size mismatch keeps browser fallback', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-size', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    verificationAdapters: { statFile: async () => ({ exists: true, size: 4095 }) }
  });
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('resume'), true);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
});

await test('SHA-256 mismatch keeps browser fallback and resumes it', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-sha', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    verificationAdapters: {
      expectedSha256: TRUSTED_SHA,
      hashFile: async () => 'c'.repeat(64)
    }
  });
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
  assert.equal(downloads.calls.includes('resume'), true);
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'browser-recovering');
});

await test('RPC getFiles failure keeps browser fallback and stays unverified', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-rpc', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('complete', 4096, 4096)] });
  client.getFiles = async () => { throw new Error('RPC timeout'); };
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'complete-unverified');
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
  assert.equal(statuses.at(-1).completeUnverified, true);
});

await test('file-length-only verification keeps browser fallback', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-length', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    verificationAdapters: { statFile: async () => ({ exists: true, size: 4096 }) }
  });
  assert.equal(pending.map[DOWNLOAD_ID].stage, 'complete-unverified');
  assert.equal(pending.map[DOWNLOAD_ID].completionState, 'file-length-verified');
  assert.equal(downloads.calls.includes('cancel'), false);
  assert.equal(downloads.calls.includes('erase'), false);
});

await test('filesystem-verified complete retires browser fallback', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-verified', displayUrl: DISPLAY_URL, ts: 0 }
  });
  await runRecovery({
    client: makeClient({ tasks: [task('complete', 4096, 4096)] }),
    downloads,
    pending,
    verificationAdapters: {
      statFile: async () => ({ exists: true, size: 4096 }),
      expectedSha256: TRUSTED_SHA,
      hashFile: async () => TRUSTED_SHA
    }
  });
  assert.equal(downloads.calls.includes('cancel'), true);
  assert.deepEqual(pending.map, {});
});

await test('duplicate recovery does not issue duplicate browser actions', async () => {
  const downloads = makeDownloads({ paused: true });
  const pending = makePending({
    [DOWNLOAD_ID]: { stage: 'monitoring', gid: 'gid-monitor', displayUrl: DISPLAY_URL, ts: 0 }
  });
  const client = makeClient({ tasks: [task('complete', 4096, 4096)] });
  const adapters = { expectedSha256: TRUSTED_SHA, hashFile: async () => TRUSTED_SHA };
  await runRecovery({ client, downloads, pending, verificationAdapters: adapters });
  const cancelCount = downloads.calls.filter((call) => call === 'cancel').length;
  const statuses = [];
  await runRecovery({ client, downloads, pending, statuses, verificationAdapters: adapters });
  assert.equal(downloads.calls.filter((call) => call === 'cancel').length, cancelCount);
  assert.equal(statuses.length, 0);
});

await test('monitoring persistence contains no raw signed URL', async () => {
  const statuses = [];
  const first = await runFirstByte({
    recordStatus: async (status) => { statuses.push(status); }
  });
  assertNoRaw(first.pending.writes);
  assertNoRaw(statuses);
  assert.match(first.pending.map[DOWNLOAD_ID].urlHash, /^[a-f0-9]{64}$/);
  assert.ok(first.pending.map[DOWNLOAD_ID].displayUrl.startsWith('https://example.com/…/'));
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
