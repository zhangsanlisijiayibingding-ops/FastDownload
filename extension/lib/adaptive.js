export const ADAPTIVE_POLICY = Object.freeze({
  sampleIntervalMs: 30000,
  probeIntervalMs: 30000,
  plateauCooldownMs: 60000,
  minProgressBytes: 256 * 1024,
  keepGainMin: 0.03,
  keepGainMax: 0.10,
  shrinkThreshold: 0.80,
  shrinkWindows: 2,
  missedConnectionWindows: 2
});

export function createAdaptiveState({
  ceilingSplit = 8,
  ceilingMax = 8,
  now = Date.now(),
  completedLength = 0
} = {}) {
  const split = clamp(ceilingSplit, 1, 16);
  const max = clamp(ceilingMax, 1, 16);
  const timestamp = Number(now) || Date.now();
  return {
    ceilingSplit: split,
    ceilingMax: max,
    ceilingConnections: Math.min(split, max),
    currentConnections: 1,
    lastSampleAt: timestamp,
    lastCompletedLength: Math.max(0, Number(completedLength) || 0),
    lastSpeed: 0,
    bestSpeed: 0,
    nextProbeAt: timestamp + ADAPTIVE_POLICY.sampleIntervalMs,
    lowSpeedWindows: 0,
    probe: null,
    unsupported: false,
    samples: 0
  };
}

export function parseSizeBytes(value) {
  const match = /^(\d+)([KMG])$/i.exec(String(value || '').trim());
  if (!match) return 1024 * 1024;
  const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2].toUpperCase()];
  const bytes = Number(match[1]) * scale;
  return Number.isSafeInteger(bytes) ? bytes : 1024 * 1024;
}

export function stepAdaptiveState(state, sample, {
  now = Date.now(),
  minSplitBytes = 1024 * 1024,
  forceProbe = false,
  policy: policyOverrides = {}
} = {}) {
  const policy = { ...ADAPTIVE_POLICY, ...(policyOverrides || {}) };
  const timestamp = Math.max(0, Number(now) || Date.now());
  const completed = Math.max(0, Number(sample?.completedLength) || 0);
  const total = Math.max(0, Number(sample?.totalLength) || 0);
  const elapsed = Math.max(0, timestamp - (Number(state.lastSampleAt) || timestamp));
  const delta = Math.max(0, completed - (Number(state.lastCompletedLength) || 0));
  const speed = elapsed > 0 ? delta * 1000 / elapsed : 0;
  // Startup and settings syncs must not consume a real sampling window.
  if (sample?.status === 'active' && timestamp >= Number(state.lastSampleAt)
      && completed >= Number(state.lastCompletedLength || 0)
      && !forceProbe && elapsed < policy.sampleIntervalMs - 1000) {
    return { state, action: null, speed: state.lastSpeed || 0 };
  }
  const next = {
    ...state,
    lastSampleAt: timestamp,
    lastCompletedLength: completed,
    lastSpeed: speed,
    samples: (Number(state.samples) || 0) + 1
  };

  if (sample?.status !== 'active' || total <= 0 || total < minSplitBytes * 2) {
    next.lowSpeedWindows = 0;
    return { state: next, action: null, speed };
  }
  if (next.unsupported) {
    next.lowSpeedWindows = 0;
    return { state: next, action: null, speed };
  }

  const remaining = Math.max(0, total - completed);
  const actualConnections = Math.max(0, Number(sample.connections) || 0);

  if (elapsed > policy.sampleIntervalMs * 2 || timestamp < Number(state.lastSampleAt)
      || completed < Number(state.lastCompletedLength || 0)) {
    const rollbackConnections = next.probe?.baseConnections || null;
    next.probe = null;
    next.bestSpeed = 0;
    next.lowSpeedWindows = 0;
    next.nextProbeAt = timestamp + policy.probeIntervalMs;
    if (rollbackConnections && rollbackConnections < next.currentConnections) {
      next.currentConnections = rollbackConnections;
      return {
        state: next,
        action: { type: 'change', connections: rollbackConnections, reason: 'stale-sample-rollback' },
        speed
      };
    }
    return { state: next, action: null, speed };
  }

  if (next.probe) {
    const probe = next.probe;
    if (actualConnections < probe.targetConnections) {
      const missedSamples = (Number(probe.missedSamples) || 0) + 1;
      if (
        missedSamples >= policy.missedConnectionWindows
        && remaining > minSplitBytes * probe.targetConnections
      ) {
        const safeConnections = Math.max(1, Math.min(probe.baseConnections, actualConnections || probe.baseConnections));
        next.currentConnections = safeConnections;
        next.ceilingConnections = Math.min(next.ceilingConnections, safeConnections);
        next.unsupported = true;
        next.probe = null;
        next.lowSpeedWindows = 0;
        return {
          state: next,
          action: safeConnections < probe.targetConnections
            ? { type: 'change', connections: safeConnections, reason: 'connection-cap' }
            : null,
          speed
        };
      }
      next.probe = { ...probe, missedSamples };
      return { state: next, action: null, speed };
    }

    const gain = probe.baseSpeed > 0
      ? speed / probe.baseSpeed - 1
      : (speed > 0 ? 1 : 0);
    const requiredGain = Math.max(
      policy.keepGainMin,
      Math.min(policy.keepGainMax, 0.5 / Math.max(1, probe.baseConnections))
    );
    next.probe = null;
    next.lowSpeedWindows = 0;
    if (gain >= requiredGain) {
      next.currentConnections = probe.targetConnections;
      next.bestSpeed = Math.max(speed, probe.baseSpeed);
      next.nextProbeAt = timestamp + policy.probeIntervalMs;
      return { state: next, action: null, speed, gain };
    }

    next.currentConnections = probe.baseConnections;
    next.bestSpeed = Math.max(speed, probe.baseSpeed);
    next.nextProbeAt = timestamp + policy.plateauCooldownMs;
    return {
      state: next,
      action: { type: 'change', connections: probe.baseConnections, reason: 'no-throughput-gain' },
      speed,
      gain
    };
  }

  if (next.currentConnections > 1 && remaining > minSplitBytes * next.currentConnections) {
    if (speed === 0 || (next.bestSpeed > 0 && speed < next.bestSpeed * policy.shrinkThreshold)) {
      next.lowSpeedWindows = (Number(next.lowSpeedWindows) || 0) + 1;
    } else {
      next.lowSpeedWindows = 0;
    }
    if (next.lowSpeedWindows >= policy.shrinkWindows) {
      const connections = Math.max(1, next.currentConnections - 1);
      next.currentConnections = connections;
      next.bestSpeed = speed;
      next.lowSpeedWindows = 0;
      next.nextProbeAt = timestamp + policy.plateauCooldownMs;
      return {
        state: next,
        action: { type: 'change', connections, reason: 'sustained-throughput-drop' },
        speed
      };
    }
  } else {
    next.lowSpeedWindows = 0;
  }

  if (next.currentConnections >= next.ceilingConnections || next.lowSpeedWindows > 0) {
    return { state: next, action: null, speed };
  }

  if (
    speed <= 0
    || delta < policy.minProgressBytes
    || remaining <= minSplitBytes * (next.currentConnections + 1)
    || (!forceProbe && timestamp < (Number(next.nextProbeAt) || 0))
  ) {
    return { state: next, action: null, speed };
  }

  const targetConnections = Math.min(next.ceilingConnections, next.currentConnections + 1);
  if (targetConnections <= next.currentConnections) return { state: next, action: null, speed };

  next.probe = {
    baseConnections: next.currentConnections,
    targetConnections,
    baseSpeed: speed,
    startedAt: timestamp,
    missedSamples: 0
  };
  next.currentConnections = targetConnections;
  return {
    state: next,
    action: { type: 'change', connections: targetConnections, reason: 'throughput-probe' },
    speed
  };
}

function clamp(value, min, max) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return min;
  return Math.max(min, Math.min(max, number));
}
