import assert from 'node:assert/strict';
import {
  createAdaptiveState,
  parseSizeBytes,
  stepAdaptiveState
} from '../extension/lib/adaptive.js';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  downloadOptions
} from '../extension/lib/settings.js';

const MiB = 1024 * 1024;
const policy = { minProgressBytes: 256 * 1024 };

function sample(state, { now, completed, total = 100 * MiB, connections = 1, status = 'active' }) {
  return stepAdaptiveState(state, {
    status,
    completedLength: completed,
    totalLength: total,
    connections
  }, { now, minSplitBytes: MiB, policy });
}

assert.equal(parseSizeBytes('1M'), MiB);
assert.equal(parseSizeBytes('512K'), 512 * 1024);
assert.equal(parseSizeBytes('2G'), 2 * 1024 ** 3);
assert.equal(parseSizeBytes('invalid'), MiB);
assert.equal(parseSizeBytes('999999999999999999999G'), MiB);

{
  let state = createAdaptiveState({ ceilingSplit: 2, ceilingMax: 2, now: 1000 });
  const baseline = sample(state, { now: 31000, completed: 30 * MiB });
  assert.equal(baseline.action?.type, 'change');
  assert.equal(baseline.action?.connections, 2);
  state = baseline.state;
  const accepted = sample(state, { now: 61000, completed: 90 * MiB, connections: 2 });
  assert.equal(accepted.action, null);
  assert.equal(accepted.state.currentConnections, 2);
  assert.equal(accepted.state.probe, null);
}

{
  let state = createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: 1000 });
  state = sample(state, { now: 31000, completed: 30 * MiB }).state;
  const rejected = sample(state, { now: 61000, completed: 60 * MiB, connections: 2 });
  assert.equal(rejected.action?.type, 'change');
  assert.equal(rejected.action?.connections, 1);
  assert.equal(rejected.state.currentConnections, 1);
  assert.equal(rejected.state.probe, null);
}

{
  let state = createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: 1000 });
  state = sample(state, { now: 31000, completed: 30 * MiB }).state;
  state = sample(state, { now: 61000, completed: 60 * MiB, connections: 1 }).state;
  const capped = sample(state, { now: 91000, completed: 90 * MiB, connections: 1 });
  assert.equal(capped.action?.type, 'change');
  assert.equal(capped.action?.connections, 1);
  assert.equal(capped.state.ceilingConnections, 1);
  assert.equal(capped.state.unsupported, true);
}

{
  let state = createAdaptiveState({ ceilingSplit: 6, ceilingMax: 6, now: 1000 });
  state = {
    ...state,
    currentConnections: 3,
    bestSpeed: MiB,
    nextProbeAt: 999999
  };
  state = sample(state, { now: 31000, completed: 20 * MiB }).state;
  const shrunk = sample(state, { now: 61000, completed: 35 * MiB });
  assert.equal(shrunk.action?.type, 'change');
  assert.equal(shrunk.action?.connections, 2);
}

{
  const state = createAdaptiveState({ ceilingSplit: 8, ceilingMax: 8, now: 1000 });
  const noProgress = sample(state, { now: 31000, completed: 0 });
  assert.equal(noProgress.action, null);
  const unknownSize = sample(state, { now: 61000, completed: 0, total: 0 });
  assert.equal(unknownSize.action, null);
}

{
  let state = createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: 1000 });
  state = sample(state, { now: 31000, completed: 30 * MiB }).state;
  const stale = sample(state, { now: 100000, completed: 90 * MiB, connections: 2 });
  assert.equal(stale.action?.type, 'change');
  assert.equal(stale.action?.connections, 1);
  assert.equal(stale.state.probe, null);
}

{
  let local = { minSplitSize: '512K', adaptiveConnections: true };
  globalThis.chrome = {
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...local }),
        set: async (value) => { local = { ...local, ...value }; }
      }
    }
  };
  const loaded = await loadSettings();
  assert.equal(loaded.minSplitSize, DEFAULT_SETTINGS.minSplitSize);
  await assert.rejects(() => saveSettings({ minSplitSize: '512K' }), /至少为 1M/);
  await assert.rejects(() => saveSettings({ minSplitSize: '999999999999999999999G' }), /至少为 1M/);
  const saved = await saveSettings({
    minSplitSize: '1M',
    adaptiveConnections: true,
    split: 6,
    maxConnectionPerServer: 4
  });
  const options = downloadOptions(saved);
  assert.equal(options.split, 1);
  assert.equal(options['max-connection-per-server'], 1);
  assert.equal(options['min-split-size'], '1M');
}

{
  const initial = { ...createAdaptiveState({ ceilingSplit: 2, ceilingMax: 2, now: 1000, completedLength: 5 * MiB }),
    currentConnections: 2, bestSpeed: MiB };
  const early = sample(initial, { now: 2000, completed: 6 * MiB, connections: 2 });
  assert.equal(early.action, null);
  assert.deepEqual(early.state, initial);
  const first = sample(initial, { now: 31000, completed: 5 * MiB, connections: 2 });
  assert.equal(first.action, null);
  assert.equal(first.state.lowSpeedWindows, 1);
  const second = sample(first.state, { now: 61000, completed: 5 * MiB, connections: 2 });
  assert.equal(second.action?.connections, 1);
  assert.equal(second.action?.reason, 'sustained-throughput-drop');
  const nearEnd = sample(initial, { now: 31000, completed: 5 * MiB, total: 6 * MiB, connections: 2 });
  assert.equal(nearEnd.action, null);
  assert.equal(nearEnd.state.lowSpeedWindows, 0);
}
{
  const initial = { ...createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: 1000 }), currentConnections: 3 };
  const a = sample(initial, { now: 31000, completed: 0, connections: 3 });
  const b = sample(a.state, { now: 61000, completed: 0, connections: 3 });
  assert.equal(b.action?.connections, 2);
  const c = sample(b.state, { now: 91000, completed: 0, connections: 2 });
  const d = sample(c.state, { now: 121000, completed: 0, connections: 2 });
  assert.equal(d.action?.connections, 1);
}
{
  const initial = createAdaptiveState({ ceilingSplit: 4, ceilingMax: 4, now: 1000 });
  const probing = sample(initial, { now: 31000, completed: 30 * MiB }).state;
  const reset = sample(probing, { now: 61000, completed: 2 * MiB, connections: 2 });
  assert.equal(reset.action?.reason, 'stale-sample-rollback');
  assert.equal(reset.action?.connections, 1);
  assert.equal(reset.state.probe, null);
  const clock = sample(probing, { now: 20000, completed: 31 * MiB, connections: 2 });
  assert.equal(clock.action?.connections, 1);
}

console.log('Adaptive controller tests: existing assertions and 14 stability assertions passed, 0 failed');
