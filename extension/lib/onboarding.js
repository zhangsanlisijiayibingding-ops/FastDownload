export const NATIVE_DOWNLOAD_LINKS = Object.freeze({
  gitee: 'https://gitee.com/zhangsanlis-fourth-operation/FastDownload/releases',
  github: 'https://github.com/zhangsanlisijiayibingding-ops/FastDownload/releases/latest'
});

export const ONBOARDING_STATES = Object.freeze({
  CHECKING: 'checking',
  NOT_INSTALLED: 'not_installed',
  INSTALLED_STOPPED: 'installed_stopped',
  RUNNING_UNCONNECTED: 'running_unconnected',
  ENGINE_OUTDATED: 'engine_outdated',
  CONNECTED: 'connected',
  MANUAL_SETUP: 'manual_setup'
});

/**
 * Pure state mapping for the first-run experience. It intentionally accepts
 * only coarse native status fields and never receives RPC URLs or secrets.
 */
export function classifyOnboarding({
  connectionMode = 'auto',
  probe = null,
  manualConnected = false,
  lastErrorCode = ''
} = {}) {
  if (connectionMode === 'manual') {
    return manualConnected ? ONBOARDING_STATES.CONNECTED : ONBOARDING_STATES.MANUAL_SETUP;
  }
  const code = String(lastErrorCode || probe?.errorCode || '');
  if (code === 'ENGINE_OUTDATED') return ONBOARDING_STATES.ENGINE_OUTDATED;
  if (!probe || probe.ok === false) {
    return manualConnected ? ONBOARDING_STATES.CONNECTED : ONBOARDING_STATES.NOT_INSTALLED;
  }
  if (!probe.installed) return ONBOARDING_STATES.NOT_INSTALLED;
  if (probe.compatible === false) return ONBOARDING_STATES.ENGINE_OUTDATED;
  if (!probe.engineRunning) return ONBOARDING_STATES.INSTALLED_STOPPED;
  if (!probe.connected) return ONBOARDING_STATES.RUNNING_UNCONNECTED;
  if (probe.needsRepair) return ONBOARDING_STATES.RUNNING_UNCONNECTED;
  return ONBOARDING_STATES.CONNECTED;
}
