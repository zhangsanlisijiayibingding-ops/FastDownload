import assert from 'node:assert/strict';

const SIGNED_URL = 'https://example.com/private-token-dir/file.bin?X-Amz-Signature=deadbeef&token=SUPERSECRET';
const SIGNED_FAIL_URL = 'https://example.com/private-token-dir/fail.bin?token=FAILSECRET';
const TRUSTED_SHA = 'b'.repeat(64);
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
  return value === undefined ? undefined : structuredClone(value);
}

function makeChrome({ local = {}, session = {} } = {}) {
  const state = { local: { autoInterceptThresholdBytes: 0, autoInterceptWaitMs: 120000, autoInterceptExpectedSha256: TRUSTED_SHA, ...clone(local) }, session: clone(session), downloads: [], calls: [], alarms: [] };
  const listeners = {};
  const storageArea = (target) => ({
    async get(keys) {
      if (keys === undefined || keys === null) return clone(target);
      if (typeof keys === 'string') return { [keys]: clone(target[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = clone(target[key]);
        return out;
      }
      return { ...clone(keys), ...clone(target) };
    },
    async set(values) {
      Object.assign(target, clone(values));
    }
  });

  const chrome = {
    runtime: {
      id: 'mock-extension-id',
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      onStartup: { addListener: (fn) => { listeners.startup = fn; } },
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      getManifest: () => ({ version: '1.0.0' })
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async () => {}
    },
    contextMenus: {
      onClicked: { addListener: (fn) => { listeners.menuClicked = fn; } },
      removeAll: (callback) => callback(),
      create: () => {}
    },
    storage: {
      local: storageArea(state.local),
      session: storageArea(state.session)
    },
    permissions: {
      contains: async () => true,
      onAdded: { addListener: (fn) => { listeners.permissionAdded = fn; } }
    },
    alarms: {
      active: new Map(),
      async get(name) { return clone(this.active.get(name)); },
      onAlarm: { addListener: (fn) => { listeners.alarm = fn; } },
      create(name, info) {
        state.alarms.push(['create', name, clone(info)]);
        this.active.set(name, { name, ...clone(info), scheduledTime: Date.now() + info.delayInMinutes * 60000 });
        return Promise.resolve();
      },
      clear(name) {
        state.alarms.push(['clear', name]);
        this.active.delete(name);
        return Promise.resolve(true);
      }
    },
    downloads: {
      onCreated: { addListener: (fn) => { listeners.created = fn; } },
      onChanged: { addListener: (fn) => { listeners.changed = fn; } },
      async search({ id }) {
        const item = state.downloads.find((entry) => entry.id === id);
        return item ? [clone(item)] : [];
      },
      async pause(id) {
        state.calls.push(['pause', id]);
        const item = state.downloads.find((entry) => entry.id === id);
        if (item) item.paused = true;
      },
      async resume(id) {
        state.calls.push(['resume', id]);
        const item = state.downloads.find((entry) => entry.id === id);
        if (item) item.paused = false;
      },
      async cancel(id) {
        state.calls.push(['cancel', id]);
        const item = state.downloads.find((entry) => entry.id === id);
        if (item) {
          item.state = 'interrupted';
          item.paused = false;
        }
      },
      async erase(id) {
        state.calls.push(['erase', id]);
      }
    }
  };
  return { chrome, state, listeners };
}

function makeRpc(initial = {}) {
  const rpc = {
    mode: 'success',
    removed: false,
    statuses: [],
    calls: [],
    requests: [],
    ...initial
  };
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    rpc.calls.push(body.method);
    rpc.requests.push({ method: body.method, params: body.params });
    const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    const failure = (code, message) => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      error: { code, message }
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

    if (body.method === 'aria2.tellActive') return reply([]);
    if (body.method === 'aria2.tellWaiting') return reply([]);
    if (body.method === 'aria2.getGlobalStat') return reply({ numActive: '0', numWaiting: '0', numStopped: '0' });
    if (body.method === 'aria2.tellStopped') return reply([]);
    if (body.method === 'aria2.getFiles') return reply(rpc.files || [{ index: '1', path: 'C:/tmp/fastdownload.bin', length: '4096', completedLength: '4096', selected: 'true' }]);
    if (body.method === 'aria2.getOption') return reply(rpc.adaptiveOptions || { checksum: 'sha-256=' + TRUSTED_SHA });
    if (body.method === 'aria2.addUri') return reply('gid-new');
    if (body.method === 'aria2.getOption' && rpc.adaptiveOptions) return reply(rpc.adaptiveOptions);
    if (body.method === 'aria2.changeOption' && rpc.adaptiveOptions) {
      Object.assign(rpc.adaptiveOptions, body.params[2]);
      if (rpc.loseAcknowledgement) { rpc.loseAcknowledgement = false; throw new Error('simulated lost RPC acknowledgement'); }
      return reply('OK');
    }
    if (body.method === 'aria2.tellStatus') {
      if (rpc.removed) return failure(3, 'GID gid-new is not found');
      if (rpc.mode === 'failure') {
        return reply({
          gid: 'gid-new',
          status: 'error',
          completedLength: '1024',
          totalLength: '4096',
          errorCode: '22',
          errorMessage: 'HTTP 403 for https://example.com/private-token-dir/file.bin?token=SUPERSECRET'
        });
      }
      if (rpc.statuses.length > 0) return reply(rpc.statuses.shift());
      return reply({
        gid: 'gid-new',
        status: 'active',
        completedLength: '1024',
        totalLength: '2048',
        files: []
      });
    }
    if (body.method === 'aria2.forceRemove') {
      rpc.removed = true;
      return reply('OK');
    }
    if (body.method === 'aria2.removeDownloadResult') return reply('OK');
    return failure(1, 'unexpected method');
  };
  return rpc;
}

function completeTask() {
  return {
    gid: 'gid-new',
    status: 'complete',
    completedLength: '4096',
    totalLength: '4096',
    files: [{ index: '1', path: 'C:/tmp/fastdownload.bin', length: '4096', completedLength: '4096', selected: 'true' }]
  };
}

function assertNoRaw(value, secrets = ['SUPERSECRET', 'FAILSECRET', 'deadbeef', 'token=']) {
  const text = JSON.stringify(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
}

await test('auto-intercept SHA does not leak into context-menu downloads', async () => {
  const { chrome, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: false,
      autoInterceptExpectedSha256: 'b'.repeat(64)
    }
  });
  const rpc = makeRpc();
  globalThis.chrome = chrome;
  await import(`../extension/background.js?scope=${Date.now()}`);
  await waitFor(() => listeners.menuClicked, { label: 'context menu listener' });
  listeners.menuClicked({ menuItemId: 'fastdownload-download', linkUrl: 'https://example.com/other.bin' });
  const request = await waitFor(() => rpc.requests.find((entry) => entry.method === 'aria2.addUri'), { label: 'context menu addUri' });
  assert.equal(request.params[2].checksum, undefined);
  assert.equal(rpc.requests.filter((entry) => entry.method === 'aria2.addUri').length, 1);
});

await test('background migrates legacy session pending to sanitized local state', async () => {
  const { chrome, state } = makeChrome({
    local: {
      lastAction: { ok: false, url: SIGNED_URL, error: `HTTP 403 ${SIGNED_URL}` },
      lastAutoIntercept: { ok: true, url: SIGNED_URL, gid: 'gid-old' }
    },
    session: {
      autoInterceptPending: {
        99: { stage: 'submitted', gid: 'gid-old', url: SIGNED_URL, ts: 0 }
      },
      submittedUrls: { [SIGNED_URL]: Date.now() }
    }
  });
  globalThis.chrome = chrome;
  makeRpc();
  await import(`../extension/background.js?migration=${Date.now()}`);
  await waitFor(() => {
    const text = JSON.stringify({ local: state.local, session: state.session });
    return !text.includes('SUPERSECRET') && !text.includes('token=');
  }, { label: 'legacy URL sanitization' });
  assert.ok(!('url' in state.local.lastAction));
  assert.ok(!('url' in state.local.lastAutoIntercept));
  assert.ok(state.local.autoInterceptPending['99']);
  assert.ok(!('url' in state.local.autoInterceptPending['99']));
  assert.ok(!state.session.autoInterceptPending || Object.keys(state.session.autoInterceptPending).length === 0);
  for (const key of Object.keys(state.session.submittedUrls)) assert.match(key, /^[a-f0-9]{64}$/);
  assertNoRaw({ local: state.local, session: state.session });
  return 'legacy fields migrated to local display state';
});

await test('background keeps a paused browser copy while monitoring aria2', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true
    }
  });
  state.downloads.push({ id: 1, url: SIGNED_URL, state: 'in_progress', paused: false });
  globalThis.chrome = chrome;
  const rpc = makeRpc({ statuses: [
    { gid: 'gid-new', status: 'active', completedLength: '1024', totalLength: '4096', files: [] },
    completeTask()
  ] });
  await import(`../extension/background.js?monitor=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[1]?.stage === 'monitoring', {
    label: 'persisted monitoring state'
  });
  assert.equal(state.downloads[0].paused, true);
  assert.ok(!state.calls.some((call) => call[0] === 'cancel'));
  assert.ok(state.alarms.some((alarm) => alarm[0] === 'create'));
  assert.ok(rpc.calls.includes('aria2.addUri'));
  assertNoRaw(state.local);
  assertNoRaw(state.session);
});

await test('alarm recovery retires browser fallback after aria2 completes', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptPending: {
        2: {
          stage: 'monitoring',
          gid: 'gid-new',
          displayUrl: 'https://example.com/…/file.bin',
          urlHash: 'a'.repeat(64),
          ts: 0,
          startedAt: 0
        }
      }
    }
  });
  state.downloads.push({ id: 2, url: SIGNED_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  makeRpc({ statuses: [completeTask()] });
  await import(`../extension/background.js?alarm=${Date.now()}`);
  await waitFor(() => listeners.alarm, { label: 'alarm listener' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => !state.local.autoInterceptPending?.[2], { label: 'pending cleared' });
  assert.ok(state.calls.some((call) => call[0] === 'cancel'));
  assert.ok(state.calls.some((call) => call[0] === 'erase'));
  assert.ok(state.local.lastAutoIntercept?.ok === true);
  assert.deepEqual(state.local.autoInterceptPending, {});
});

await test('alarm recovery restores paused browser when aria2 fails', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoInterceptPending: {
        3: {
          stage: 'monitoring',
          gid: 'gid-new',
          displayUrl: 'https://example.com/…/file.bin',
          urlHash: 'b'.repeat(64),
          ts: 0,
          startedAt: 0
        }
      }
    }
  });
  state.downloads.push({ id: 3, url: SIGNED_FAIL_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  const rpc = makeRpc({ mode: 'failure' });
  await import(`../extension/background.js?alarmfail=${Date.now()}`);
  await waitFor(() => listeners.alarm, { label: 'alarm listener' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => state.local.autoInterceptPending?.[3]?.stage === 'browser-recovering', { label: 'browser recovery monitoring' });
  assert.ok(state.calls.some((call) => call[0] === 'resume' && call[1] === 3));
  assert.ok(rpc.calls.includes('aria2.forceRemove'));
  assert.equal(state.local.lastAutoIntercept?.ok, true);
  state.downloads[0].state = 'complete';
  state.downloads[0].paused = false;
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => !state.local.autoInterceptPending?.[3], { label: 'browser recovery complete' });
  assert.equal(state.local.lastAutoIntercept?.reason, 'browser-recovered');
  assertNoRaw(state.local);
});

await test('browser startup rebuilds recovery from local pending', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret'
    }
  });
  state.downloads.push({ id: 7, url: SIGNED_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  makeRpc();
  await import(`../extension/background.js?startup=${Date.now()}`);
  await waitFor(() => listeners.startup, { label: 'startup listener' });
  state.local.autoInterceptPending = {
    7: { stage: 'pausing', displayUrl: 'https://example.com/…/file.bin', ts: 0 }
  };
  listeners.startup();
  await waitFor(() => state.local.autoInterceptPending?.[7]?.stage === 'browser-recovering', { label: 'startup browser recovery' });
  assert.ok(state.calls.some((call) => call[0] === 'resume' && call[1] === 7));
  state.downloads[0].state = 'complete';
  state.downloads[0].paused = false;
  listeners.startup();
  await waitFor(() => !state.local.autoInterceptPending?.[7], { label: 'startup recovery complete' });
});

await test('downloads.onChanged wakes recovery for a pending browser item', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret'
    }
  });
  state.downloads.push({ id: 6, url: SIGNED_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  makeRpc();
  await import(`../extension/background.js?changed=${Date.now()}`);
  await waitFor(() => listeners.changed, { label: 'downloads.onChanged listener' });
  state.local.autoInterceptPending = {
    6: { stage: 'pausing', displayUrl: 'https://example.com/…/file.bin', ts: 0 }
  };
  listeners.changed({ id: 6 });
  await waitFor(() => state.local.autoInterceptPending?.[6]?.stage === 'browser-recovering', { label: 'onChanged browser recovery' });
  assert.ok(state.calls.some((call) => call[0] === 'resume' && call[1] === 6));
  state.downloads[0].state = 'complete';
  state.downloads[0].paused = false;
  listeners.changed({ id: 6 });
  await waitFor(() => !state.local.autoInterceptPending?.[6], { label: 'onChanged recovery complete' });
});

await test('duplicate alarm wakes do not create duplicate browser actions', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoInterceptPending: {
        4: {
          stage: 'monitoring',
          gid: 'gid-new',
          displayUrl: 'https://example.com/…/file.bin',
          urlHash: 'c'.repeat(64),
          ts: 0,
          startedAt: 0
        }
      }
    }
  });
  state.downloads.push({ id: 4, url: SIGNED_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  makeRpc({ statuses: [completeTask()] });
  await import(`../extension/background.js?duplicate=${Date.now()}`);
  await waitFor(() => listeners.alarm, { label: 'alarm listener' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => !state.local.autoInterceptPending?.[4], { label: 'pending cleared' });
  const cancels = state.calls.filter((call) => call[0] === 'cancel');
  assert.equal(cancels.length, 1);
});

await test('onCreated waits for threshold and does not pause or submit early', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 8, url: SIGNED_URL, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 4096 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?threshold=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[8]?.stage === 'waiting-for-threshold', { label: 'waiting state' });
  assert.equal(state.calls.some((call) => call[0] === 'pause'), false);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
  state.downloads[0].bytesReceived = 70000;
  listeners.changed({ id: 8 });
  await waitFor(() => state.local.autoInterceptPending?.[8]?.stage === 'monitoring', { label: 'threshold monitoring' });
  assert.ok(state.calls.some((call) => call[0] === 'pause' && call[1] === 8));
  assert.equal(rpc.calls.filter((method) => method === 'aria2.addUri').length, 1);
  const add = rpc.requests.find((entry) => entry.method === 'aria2.addUri');
  assert.equal(add.params[2].checksum, 'sha-256=' + TRUSTED_SHA);
  const text = JSON.stringify(state.local);
  assert.ok(!text.includes('SUPERSECRET') && !text.includes('token='), 'waiting storage leaked URL');
});

await test('small file complete before threshold does not create aria2 task', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 9, url: SIGNED_URL, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 4096 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?small=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[9]?.stage === 'waiting-for-threshold', { label: 'waiting state' });
  state.downloads[0].state = 'complete';
  state.downloads[0].bytesReceived = 4096;
  listeners.changed({ id: 9 });
  await waitFor(() => !state.local.autoInterceptPending?.[9], { label: 'small complete cleared' });
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
  assert.equal(state.calls.some((call) => call[0] === 'pause'), false);
});

await test('waiting without data reaches timeout without pause or aria2 submission', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 5000
    }
  });
  state.downloads.push({ id: 10, url: SIGNED_URL, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 4096 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?timeout=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[10]?.stage === 'waiting-for-threshold', { label: 'waiting state' });
  await waitFor(() => !state.local.autoInterceptPending?.[10], { timeout: 7000, label: 'wait timeout' });
  assert.equal(state.calls.some((call) => call[0] === 'pause'), false);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
});

await test('duplicate threshold events submit aria2 only once', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 11, url: SIGNED_URL, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 4096 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?dupthreshold=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[11]?.stage === 'waiting-for-threshold', { label: 'waiting state' });
  state.downloads[0].bytesReceived = 70000;
  listeners.changed({ id: 11 });
  listeners.changed({ id: 11 });
  await waitFor(() => state.local.autoInterceptPending?.[11]?.stage === 'monitoring', { label: 'threshold monitoring' });
  assert.equal(rpc.calls.filter((method) => method === 'aria2.addUri').length, 1);
});

await test('Worker restart resumes a persisted waiting-for-threshold entry', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000,
      autoInterceptPending: {
        12: {
          stage: 'waiting-for-threshold',
          displayUrl: 'https://example.com/…/file.bin',
          urlHash: 'e'.repeat(64),
          ts: 0,
          startedAt: 0
        }
      }
    }
  });
  state.downloads.push({ id: 12, url: SIGNED_URL, state: 'in_progress', paused: false, bytesReceived: 0, totalBytes: 4096 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?waitrestart=${Date.now()}`);
  await waitFor(() => listeners.alarm, { label: 'alarm listener' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => state.local.autoInterceptPending?.[12]?.stage === 'waiting-for-threshold', { label: 'still waiting' });
  assert.equal(state.calls.some((call) => call[0] === 'pause'), false);
  state.downloads[0].bytesReceived = 70000;
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => state.local.autoInterceptPending?.[12]?.stage === 'monitoring', { label: 'waiting recovery' });
  assert.ok(state.calls.some((call) => call[0] === 'pause' && call[1] === 12));
  assert.equal(rpc.calls.filter((method) => method === 'aria2.addUri').length, 1);
});

await test('session cache loss does not lose local pending state', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoInterceptPending: {
        5: {
          stage: 'monitoring',
          gid: 'gid-new',
          displayUrl: 'https://example.com/…/file.bin',
          urlHash: 'd'.repeat(64),
          ts: 0,
          startedAt: 0
        }
      }
    },
    session: {}
  });
  state.downloads.push({ id: 5, url: SIGNED_URL, state: 'in_progress', paused: true });
  globalThis.chrome = chrome;
  makeRpc({ statuses: [completeTask()] });
  await import(`../extension/background.js?local=${Date.now()}`);
  await waitFor(() => listeners.alarm, { label: 'alarm listener' });
  listeners.alarm({ name: 'fastdownload-watchdog' });
  await waitFor(() => !state.local.autoInterceptPending?.[5], { label: 'local pending recovery' });
  assert.ok(state.calls.some((call) => call[0] === 'cancel'));
});

await test('missing RPC Secret skips threshold handoff without pausing browser', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: '',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 13, url: SIGNED_URL, state: 'in_progress', paused: false, canResume: true, bytesReceived: 70000, totalBytes: 100000 });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?missingsecret=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.lastAutoIntercept?.error?.includes('未配置 RPC Secret'), { label: 'missing-secret status' });
  await waitFor(() => !state.local.autoInterceptPending?.[13], { label: 'missing-secret pending cleared' });
  assert.equal(state.downloads[0].paused, false);
  assert.equal(state.calls.some((call) => call[0] === 'pause'), false);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
});

await test('canResume becomes true after pause and allows safe handoff', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 14, url: SIGNED_URL, state: 'in_progress', paused: false, canResume: false, bytesReceived: 70000, totalBytes: 100000 });
  const pause = chrome.downloads.pause.bind(chrome.downloads);
  chrome.downloads.pause = async (id) => {
    await pause(id);
    state.downloads.find((item) => item.id === id).canResume = true;
  };
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?canresumeafterpause=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[14]?.stage === 'monitoring', { label: 'monitoring after pause' });
  assert.ok(state.calls.some((call) => call[0] === 'pause'));
  assert.equal(rpc.calls.filter((method) => method === 'aria2.addUri').length, 1);
});

await test('pause acknowledgement failure verifies browser resume before clearing pending', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 15, url: SIGNED_URL, state: 'in_progress', paused: false, canResume: true, bytesReceived: 70000, totalBytes: 100000 });
  const pause = chrome.downloads.pause.bind(chrome.downloads);
  chrome.downloads.pause = async (id) => {
    await pause(id);
    throw new Error('simulated pause acknowledgement failure');
  };
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?pauseerror=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.calls.some((call) => call[0] === 'pause') && state.calls.some((call) => call[0] === 'resume') && !state.local.autoInterceptPending?.[15], { label: 'pause-error pending cleared after resume' });
  assert.ok(state.calls.some((call) => call[0] === 'pause'));
  assert.ok(state.calls.some((call) => call[0] === 'resume'));
  assert.equal(state.downloads[0].paused, false);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
});

await test('canResume changing to false after pause attempts and verifies browser resume', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 16, url: SIGNED_URL, state: 'in_progress', paused: false, canResume: true, bytesReceived: 70000, totalBytes: 100000 });
  const pause = chrome.downloads.pause.bind(chrome.downloads);
  chrome.downloads.pause = async (id) => {
    await pause(id);
    state.downloads.find((item) => item.id === id).canResume = false;
  };
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?resumechanged=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.calls.some((call) => call[0] === 'pause') && state.calls.some((call) => call[0] === 'resume') && !state.local.autoInterceptPending?.[16], { label: 'resume verification pending cleared' });
  assert.ok(state.calls.some((call) => call[0] === 'pause'));
  assert.ok(state.calls.some((call) => call[0] === 'resume'));
  assert.equal(state.downloads[0].paused, false);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
});

await test('failed pre-submit browser resume retains restore-failed pending state', async () => {
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: true,
      autoInterceptThresholdBytes: 65536,
      autoInterceptWaitMs: 120000
    }
  });
  state.downloads.push({ id: 17, url: SIGNED_URL, state: 'in_progress', paused: false, canResume: true, bytesReceived: 70000, totalBytes: 100000 });
  const pause = chrome.downloads.pause.bind(chrome.downloads);
  chrome.downloads.pause = async (id) => {
    await pause(id);
    state.downloads.find((item) => item.id === id).canResume = false;
  };
  chrome.downloads.resume = async (id) => {
    state.calls.push(['resume', id]);
    throw new Error('simulated browser resume failure');
  };
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?resumefailed=${Date.now()}`);
  await waitFor(() => listeners.created, { label: 'downloads listener' });
  listeners.created({ ...state.downloads[0] });
  await waitFor(() => state.local.autoInterceptPending?.[17]?.stage === 'restore-failed', { label: 'restore-failed pending retained' });
  assert.ok(state.calls.some((call) => call[0] === 'pause'));
  assert.ok(state.calls.some((call) => call[0] === 'resume'));
  assert.equal(state.downloads[0].paused, true);
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
});

await test('adaptive alarm is retained and lost RPC acknowledgement reconciles without another change', async () => {
  const { createAdaptiveState } = await import('../extension/lib/adaptive.js');
  const now = Date.now();
  const initial = createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: now - 31000 });
  const { chrome, state, listeners } = makeChrome({ local: {
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'test-secret',
    adaptiveConnections: true, split: 4, maxConnectionPerServer: 4,
    adaptiveTasks: { 'gid-new': initial }
  } });
  globalThis.chrome = chrome;
  const active = { gid: 'gid-new', status: 'active', completedLength: '4194304',
    totalLength: '104857600', connections: '1', files: [] };
  const rpc = makeRpc({ adaptiveOptions: { split: '1', 'max-connection-per-server': '1' },
    loseAcknowledgement: true, statuses: [active, active, active, active] });
  await import('../extension/background.js?adaptive-stability=' + Date.now());
  await waitFor(() => rpc.calls.includes('aria2.changeOption') && state.local.adaptiveTasks['gid-new'].nextProbeAt > now + 60000,
    { label: 'lost acknowledgement state saved' });
  assert.equal(rpc.adaptiveOptions.split, '2');
  assert.equal(state.local.adaptiveTasks['gid-new'].currentConnections, 1);
  const original = await chrome.alarms.get('fastdownload-adaptive');
  assert.ok(original);
  const sync = () => new Promise(resolve => listeners.message({type:'fastdownload:sync-adaptive'}, {}, resolve));
  const outcome = await sync();
  assert.equal(outcome.ok, true);
  assert.equal(state.local.adaptiveTasks['gid-new'].currentConnections, 2);
  assert.equal(state.local.adaptiveTasks['gid-new'].probe, null);
  assert.equal(rpc.calls.filter(m => m === 'aria2.changeOption').length, 1);
  assert.equal((await chrome.alarms.get('fastdownload-adaptive')).scheduledTime, original.scheduledTime);
  assert.equal(state.alarms.filter(a => a[0] === 'create' && a[1] === 'fastdownload-adaptive').length, 1);
  await sync();
  assert.equal(rpc.calls.filter(m => m === 'aria2.changeOption').length, 1);
  return 'actual options reconciled; repeating alarm not reset; no duplicate RPC change';
});

await test('context-menu preflight failure uses redactText and reports network error without internal ReferenceError', async () => {
  const TOKEN = 'fd-mock-site-token-DO-NOT-LEAK';
  const { chrome, state, listeners } = makeChrome({
    local: {
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret',
      autoIntercept: false,
      siteAuthRules: [{
        origin: 'https://civitai.com',
        authType: 'bearer',
        headerName: 'Authorization',
        token: TOKEN,
        includeSubdomains: true
      }]
    }
  });
  globalThis.chrome = chrome;
  const rpc = makeRpc();
  await import(`../extension/background.js?menupreflight=${Date.now()}`);
  await waitFor(() => listeners.menuClicked, { label: 'context menu listener' });
  listeners.menuClicked({
    menuItemId: 'fastdownload-download',
    linkUrl: 'https://civitai.com/api/download/models/1?fileId=2503211'
  });
  const last = await waitFor(() => {
    const value = state.local.lastAction;
    return value?.source === 'context-menu' && value?.ok === false ? value : null;
  }, { label: 'context-menu preflight failure status' });
  assert.equal(last.reason, 'auth-network-error');
  assert.ok(String(last.error).includes('网络请求失败'));
  assert.ok(!String(last.error).includes('redactText'));
  assert.ok(!String(last.error).includes('is not defined'));
  assert.ok(!JSON.stringify(last).includes(TOKEN));
  assert.ok(!JSON.stringify(last).includes('fileId=2503211'));
  assert.equal(rpc.calls.includes('aria2.addUri'), false);
  return `reason=${last.reason}`;
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
