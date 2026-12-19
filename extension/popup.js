import { Aria2Client } from './lib/aria2.js';
import { loadSettings, saveSettings, downloadOptions, checksumOptions, markSubmitted } from './lib/settings.js';
import { withDecodedUrlFileName } from './lib/filename.js';
import { redactText } from './lib/privacy.js';
import { loadSiteAuthRules, resolveAuthorizedDownload, classifyAria2AuthError } from './lib/site-auth.js';
import { refreshPausedLink } from './lib/link-refresh.js';
import { probeHttpResource } from './lib/http-resume.js';
import { nativeProbe, nativeConnect, nativeStart, nativeRepair, nativeFriendlyError } from './lib/native-bridge.js';
import { classifyOnboarding, ONBOARDING_STATES, NATIVE_DOWNLOAD_LINKS } from './lib/onboarding.js';
import {
  HISTORY_KEY,
  HistoryRepository,
  historyRecordFromTask,
  historyRecordToTask,
  serverFingerprintForRpcUrl
} from './lib/history.js';
import {
  extractHttpUrls,
  formatBytes,
  formatEta,
  formatSpeed,
  isFinished,
  statusInfo,
  taskName,
  taskProgress
} from './lib/format.js';

const $ = (selector) => document.querySelector(selector);
const urlInput = $('#urlInput');
const checksumInput = $('#checksumInput');
const addButton = $('#addButton');
const urlCount = $('#urlCount');
const taskList = $('#taskList');
const emptyState = $('#emptyState');
const message = $('#message');
const browserFallbackRow = $('#browserFallbackRow');
const browserFallbackButton = $('#browserFallback');
const cdnPermissionRow = $('#cdnPermissionRow');
const cdnPermissionButton = $('#cdnPermissionButton');
const cdnPermissionHint = $('#cdnPermissionHint');
const autoNotice = $('#autoNotice');
const autoNoticeText = $('#autoNoticeText');
const statusPill = $('#statusPill');
const statusText = $('#statusText');
const setupBanner = $('#setupBanner');
const offlineBanner = $('#offlineBanner');
const offlineDetail = $('#offlineDetail');
const autoState = $('#autoState');
const verificationState = $('#verificationState');
const taskTotal = $('#taskTotal');
const historySearchInput = $('#historySearch');
const clearHistoryButton = $('#clearHistory');
const historyNotice = $('#historyNotice');
const renewalDialog = $('#renewalDialog');
const renewalInput = $('#renewalInput');
const renewalError = $('#renewalError');
const renewalSubmit = $('#renewalSubmit');
const renewalCancel = $('#renewalCancel');
const onboarding = $('#onboarding');
const onboardingKicker = $('#onboardingKicker');
const onboardingStep = $('#onboardingStep');
const onboardingTitle = $('#onboardingTitle');
const onboardingBody = $('#onboardingBody');
const onboardingHint = $('#onboardingHint');
const onboardingPrimary = $('#onboardingPrimary');
const onboardingSecondary = $('#onboardingSecondary');
const onboardingDownloads = $('#onboardingDownloads');
const onboardingRetry = $('#onboardingRetry');
const onboardingManual = $('#onboardingManual');
const downloadGitee = $('#downloadGitee');
const downloadGithub = $('#downloadGithub');
const downloadUi = $('#downloadUi');
let renewalGid = null;
let renewing = false;
const MAX_DYNAMIC_CONNECTIONS = 16;
const CONNECTION_BOOST_STEP = 4;

let settings = null;
let client = null;
let dashboard = null;
let filter = 'all';
let busy = false;
let refreshing = false;
let pollTimer = null;
let messageTimer = null;
let onboardingState = ONBOARDING_STATES.CHECKING;
let onboardingBusy = false;
let connectionInFlight = null;
let nativeLastProbe = null;
const historyRepository = new HistoryRepository();
let historyState = {
  schemaVersion: 2,
  records: [],
  tombstones: [],
  instances: {},
  pendingClear: false,
  pendingClearAt: 0
};
let currentServerFingerprint = '';
let historyQuery = '';
let displayTasks = [];
let browserFallbackUrl = null;
let cdnPermissionRequest = null;
const taskByKey = new Map();
const nodes = new Map();
const AUTO_NOTICE_TTL_MS = 15 * 60 * 1000;

function showMessage(text, tone = '') {
  clearTimeout(messageTimer);
  message.textContent = text;
  message.className = `message ${tone ? `is-${tone}` : ''}`;
  message.classList.remove('hidden');
  messageTimer = setTimeout(() => message.classList.add('hidden'), 6500);
}

function setBrowserFallback(url) {
  let valid = null;
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') valid = parsed.toString();
    } catch {}
  }
  browserFallbackUrl = valid;
  browserFallbackRow.classList.toggle('hidden', !valid);
}

function normalizeCdnOrigin(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function setCdnPermission(request) {
  let normalized = null;
  if (request?.kind === 'origin') {
    const origin = normalizeCdnOrigin(request.origin);
    if (origin) {
      let host = '';
      try { host = new URL(origin).hostname; } catch {}
      if (host) normalized = { kind: 'origin', origin, host, retryUrl: request.retryUrl || null };
    }
  } else if (request?.kind === 'webrequest') {
    normalized = { kind: 'webrequest', retryUrl: request.retryUrl || null };
  }
  if (!normalized) {
    cdnPermissionRequest = null;
    cdnPermissionRow.classList.add('hidden');
    cdnPermissionButton.textContent = '允许访问 CDN 域名';
    cdnPermissionHint.textContent = '';
    return;
  }
  cdnPermissionRequest = normalized;
  if (normalized.kind === 'origin') {
    cdnPermissionButton.textContent = `允许访问 CDN 域名 ${normalized.host}`;
    cdnPermissionHint.textContent = normalized.retryUrl
      ? `仅请求访问 ${normalized.origin}，用于解析该次签名下载地址；授权通过后自动重试当前链接，不申请所有网站权限。`
      : `仅请求访问 ${normalized.origin}；授权通过后请重试刚才的下载，不申请所有网站权限。`;
  } else {
    cdnPermissionButton.textContent = '启用 CDN 域名检测';
    cdnPermissionHint.textContent = normalized.retryUrl
      ? '仅观察本扩展对已授权站点的重定向以识别实际 CDN 域名；授权通过后自动重试当前链接，不会读取全部浏览历史。'
      : '仅观察本扩展对已授权站点的重定向以识别实际 CDN 域名；授权通过后请重试刚才的下载，不会读取全部浏览历史。';
  }
  cdnPermissionRow.classList.remove('hidden');
}

function taskUri(task) {
  for (const file of task?.files || []) {
    for (const entry of file?.uris || []) {
      if (typeof entry?.uri === 'string' && /^https?:\/\//i.test(entry.uri)) return entry.uri;
    }
  }
  return null;
}

async function backgroundCdnRequest(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.reason === 'cdn-permission-required') {
    const origin = normalizeCdnOrigin(record.cdnOrigin);
    if (!origin) return null;
    const granted = await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false);
    if (granted) return null;
    let host = '';
    try { host = new URL(origin).hostname; } catch {}
    return { kind: 'origin', origin, host, retryUrl: null, at: Number(record.at) || 0 };
  }
  if (record.reason === 'cdn-permission-discovery-required') {
    const granted = await chrome.permissions.contains({ permissions: ['webRequest'] }).catch(() => false);
    if (granted) return null;
    return { kind: 'webrequest', retryUrl: null, at: Number(record.at) || 0 };
  }
  return null;
}

async function updateAutoNotice() {
  let stored = {};
  try {
    stored = await chrome.storage.local.get(['lastAutoIntercept', 'lastAction']);
  } catch {
    stored = {};
  }
  const records = [stored.lastAutoIntercept, stored.lastAction]
    .filter((value) => value && typeof value === 'object')
    .filter((value) => {
      const at = Number(value.at) || 0;
      return !at || Date.now() - at <= AUTO_NOTICE_TTL_MS;
    })
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const latestRecord = records[0] || null;
  const latestText = latestRecord?.warning || latestRecord?.error;
  if (latestText) {
    autoNoticeText.textContent = redactText(latestText);
    autoNotice.classList.remove('hidden');
  } else {
    autoNotice.classList.add('hidden');
    autoNoticeText.textContent = '';
  }
  const backgroundRequest = latestRecord ? await backgroundCdnRequest(latestRecord) : null;
  if (backgroundRequest) {
    if (!cdnPermissionRequest?.retryUrl) setCdnPermission(backgroundRequest);
  } else if (cdnPermissionRequest && !cdnPermissionRequest.retryUrl) {
    setCdnPermission(null);
  }
}

function setStatus(state, label) {
  statusPill.className = `status-pill ${state}`;
  statusText.textContent = label;
}

function setOnline(isOnline) {
  if (isOnline) {
    setStatus('is-online', '在线');
    offlineBanner.classList.add('hidden');
  } else {
    setStatus('is-offline', '离线');
    offlineBanner.classList.remove('hidden');
  }
}

function setSetupState() {
  setStatus('is-checking', '未配置');
  setupBanner.classList.remove('hidden');
  offlineBanner.classList.add('hidden');
}

function setOnboardingBusy(busy) {
  onboardingBusy = Boolean(busy);
  onboarding.classList.toggle('is-busy', onboardingBusy);
  for (const button of [onboardingPrimary, onboardingSecondary, onboardingRetry, onboardingManual, downloadGitee, downloadGithub]) {
    if (button) button.disabled = onboardingBusy;
  }
}

function setOnboardingHint(text) {
  const value = String(text || '');
  onboardingHint.textContent = value;
  onboardingHint.classList.toggle('hidden', !value);
}

function applyOnboardingFrame(state, hint = '') {
  onboardingState = state;
  if (state === ONBOARDING_STATES.CONNECTED) {
    onboarding.classList.add('hidden');
    onboarding.classList.remove('is-busy', 'is-outdated', 'is-stopped');
    downloadUi.classList.remove('hidden');
    return;
  }
  onboarding.classList.remove('hidden');
  downloadUi.classList.add('hidden');
  onboarding.classList.toggle('is-busy', onboardingBusy);
  onboarding.classList.toggle('is-outdated', state === ONBOARDING_STATES.ENGINE_OUTDATED);
  onboarding.classList.toggle('is-stopped', state === ONBOARDING_STATES.INSTALLED_STOPPED || state === ONBOARDING_STATES.RUNNING_UNCONNECTED);
  for (const el of [onboardingPrimary, onboardingSecondary, onboardingDownloads]) el.classList.add('hidden');
  onboardingRetry.classList.remove('hidden');
  onboardingManual.classList.remove('hidden');
  setOnboardingHint(hint);
  if (state === ONBOARDING_STATES.CHECKING) {
    onboardingKicker.textContent = '正在检查';
    onboardingStep.textContent = '';
    onboardingTitle.textContent = onboardingBusy ? '正在处理本机下载服务…' : '正在检查本机下载服务…';
    onboardingBody.textContent = '请稍等，马上就好。';
    onboardingRetry.classList.add('hidden');
    onboardingManual.classList.add('hidden');
    setStatus('is-checking', '检查中');
  } else if (state === ONBOARDING_STATES.NOT_INSTALLED) {
    onboardingKicker.textContent = '首次使用';
    onboardingStep.textContent = '1 / 2';
    onboardingTitle.textContent = '先安装 FastDownload 下载引擎';
    onboardingBody.textContent = '下载 Windows 安装程序并完成安装，再回到这里即可自动连接，无需手动配置。国内用户建议优先使用 Gitee 下载。';
    onboardingDownloads.classList.remove('hidden');
    onboardingStep.textContent = '1 / 2';
    setStatus('is-offline', '未安装');
  } else if (state === ONBOARDING_STATES.INSTALLED_STOPPED) {
    onboardingKicker.textContent = '还差一步';
    onboardingStep.textContent = '2 / 2';
    onboardingTitle.textContent = '下载服务没有在运行';
    onboardingBody.textContent = 'FastDownload 已安装。点击“启动下载服务”即可继续；如果无法启动，请使用“修复本地服务”。';
    onboardingPrimary.textContent = '启动下载服务';
    onboardingPrimary.classList.remove('hidden');
    onboardingSecondary.textContent = '修复本地服务';
    onboardingSecondary.classList.remove('hidden');
    setStatus('is-offline', '未启动');
  } else if (state === ONBOARDING_STATES.RUNNING_UNCONNECTED) {
    onboardingKicker.textContent = '连接检查';
    onboardingStep.textContent = '2 / 2';
    onboardingTitle.textContent = '需要重新连接本机服务';
    onboardingBody.textContent = '点击“自动连接”。如果仍然失败，请使用“修复本地服务”，不会删除已有下载和设置。';
    onboardingPrimary.textContent = '自动连接';
    onboardingPrimary.classList.remove('hidden');
    onboardingSecondary.textContent = '修复本地服务';
    onboardingSecondary.classList.remove('hidden');
    setStatus('is-offline', '未连接');
  } else if (state === ONBOARDING_STATES.ENGINE_OUTDATED) {
    onboardingKicker.textContent = '需要升级';
    onboardingStep.textContent = '';
    onboardingTitle.textContent = '下载引擎版本过旧';
    onboardingBody.textContent = '请下载并运行 FastDownload 1.2.1 安装程序，完成后点击“重新检测”。无需卸载旧版本，已有下载任务和设置会保留。';
    onboardingDownloads.classList.remove('hidden');
    setStatus('is-offline', '需升级');
  } else if (state === ONBOARDING_STATES.MANUAL_SETUP) {
    onboardingKicker.textContent = '手动连接';
    onboardingStep.textContent = '';
    onboardingTitle.textContent = '手动配置本机连接';
    onboardingBody.textContent = '自动连接不可用，或你选择了手动模式。请打开设置，在“高级连接设置”中填写本机连接信息。';
    onboardingPrimary.textContent = '打开设置';
    onboardingPrimary.classList.remove('hidden');
    onboardingManual.classList.add('hidden');
    setStatus('is-offline', '未配置');
  }
}

async function manualConnectionWorks(candidate) {
  if (!candidate?.rpcSecret) return false;
  try {
    const client = new Aria2Client({ rpcUrl: candidate.rpcUrl, rpcSecret: candidate.rpcSecret, timeoutMs: 4000 });
    await client.testConnection();
    return true;
  } catch {
    return false;
  }
}

async function connectWithNative() {
  const connection = await nativeConnect();
  if (!connection.ok) return connection;
  settings = await saveSettings({ rpcUrl: connection.rpcUrl, rpcSecret: connection.rpcSecret });
  return connection;
}

async function activateConnected() {
  setOnboardingBusy(false);
  applyOnboardingFrame(ONBOARDING_STATES.CONNECTED);
  setupBanner.classList.add('hidden');
  await refresh();
  chrome.runtime.sendMessage({ type: 'fastdownload:sync-history' }).catch(() => {});
}

function failureOnboardingState(code, fallback = ONBOARDING_STATES.RUNNING_UNCONNECTED) {
  const value = String(code || '');
  if (value === 'ENGINE_OUTDATED') return ONBOARDING_STATES.ENGINE_OUTDATED;
  if (value === 'ENGINE_NOT_INSTALLED') return ONBOARDING_STATES.NOT_INSTALLED;
  if (value === 'RPC_AUTH_MISMATCH' || value === 'RPC_PORT_CONFLICT' || value === 'NEEDS_REPAIR' || value === 'REPAIR_FAILED') return ONBOARDING_STATES.RUNNING_UNCONNECTED;
  return fallback;
}

async function finishNativeConnect(connection, fallback = ONBOARDING_STATES.RUNNING_UNCONNECTED) {
  setOnboardingBusy(false);
  if (connection.ok) {
    await activateConnected();
    return true;
  }
  const next = failureOnboardingState(connection.errorCode, fallback);
  if (next === ONBOARDING_STATES.ENGINE_OUTDATED) {
    nativeLastProbe = { ...(nativeLastProbe || {}), ok: true, installed: true, engineRunning: true, connected: false, compatible: false, errorCode: 'ENGINE_OUTDATED' };
    applyOnboardingFrame(next, nativeFriendlyError(connection.errorCode));
  } else if (next === ONBOARDING_STATES.NOT_INSTALLED) {
    applyOnboardingFrame(next, nativeFriendlyError(connection.errorCode));
  } else {
    applyOnboardingFrame(next, `${nativeFriendlyError(connection.errorCode)}${fallback === ONBOARDING_STATES.INSTALLED_STOPPED ? ' 可以尝试“修复本地服务”。' : ''}`);
  }
  return false;
}

async function initializeConnection({ userInitiated = false } = {}) {
  if (connectionInFlight) return connectionInFlight;
  connectionInFlight = (async () => {
    settings = await loadSettings();
    if (settings.connectionMode === 'manual') {
      if (!settings.rpcSecret) {
        setOnboardingBusy(false);
        applyOnboardingFrame(ONBOARDING_STATES.MANUAL_SETUP, '尚未填写手动连接信息。');
        return false;
      }
      setOnboardingBusy(true);
      applyOnboardingFrame(ONBOARDING_STATES.CHECKING);
      const ok = await manualConnectionWorks(settings);
      if (ok) {
        await activateConnected();
        return true;
      }
      setOnboardingBusy(false);
      applyOnboardingFrame(ONBOARDING_STATES.MANUAL_SETUP, '无法连接本机服务，请在设置中检查手动连接信息。');
      return false;
    }

    setOnboardingBusy(true);
    applyOnboardingFrame(ONBOARDING_STATES.CHECKING);
    let probe;
    try { probe = await nativeProbe(); }
    catch { probe = { ok: false, errorCode: 'NATIVE_HOST_UNAVAILABLE' }; }
    nativeLastProbe = probe;

    if (!probe.ok) {
      // Legacy users who already have a local secret keep the classic normal
      // UI even when the new native host is unavailable and RPC is offline.
      // This preserves offline access to persisted download history.
      if (settings.rpcSecret) {
        if (await manualConnectionWorks(settings)) {
          await activateConnected();
          return true;
        }
        setOnboardingBusy(false);
        applyOnboardingFrame(ONBOARDING_STATES.CONNECTED);
        setupBanner.classList.add('hidden');
        await refresh();
        return false;
      }
      setOnboardingBusy(false);
      applyOnboardingFrame(ONBOARDING_STATES.NOT_INSTALLED, '未检测到已安装的 Windows 配套程序。安装完成后请点击“重新检测”。');
      return false;
    }

    const classified = classifyOnboarding({ connectionMode: 'auto', probe });
    if (classified === ONBOARDING_STATES.NOT_INSTALLED || classified === ONBOARDING_STATES.ENGINE_OUTDATED) {
      setOnboardingBusy(false);
      applyOnboardingFrame(classified, classified === ONBOARDING_STATES.ENGINE_OUTDATED ? '请安装 1.2.1 版本后再连接。' : '');
      return false;
    }
    if (classified === ONBOARDING_STATES.INSTALLED_STOPPED) {
      setOnboardingBusy(false);
      applyOnboardingFrame(classified, probe.needsRepair ? '服务配置需要检查，可以点击“修复本地服务”。' : '');
      return false;
    }

    // Either already authenticated or an engine is running without an
    // established extension connection; request the local secret once.
    if (classified === ONBOARDING_STATES.CONNECTED || classified === ONBOARDING_STATES.RUNNING_UNCONNECTED) {
      const connection = await connectWithNative();
      return await finishNativeConnect(connection, ONBOARDING_STATES.RUNNING_UNCONNECTED);
    }

    setOnboardingBusy(false);
    applyOnboardingFrame(ONBOARDING_STATES.NOT_INSTALLED, '');
    return false;
  })().finally(() => { connectionInFlight = null; });
  return connectionInFlight;
}

async function onOnboardingPrimary() {
  if (onboardingBusy) return;
  try {
    if (onboardingState === ONBOARDING_STATES.MANUAL_SETUP) {
      chrome.runtime.openOptionsPage();
      return;
    }
    if (onboardingState === ONBOARDING_STATES.INSTALLED_STOPPED) {
      setOnboardingBusy(true);
      applyOnboardingFrame(ONBOARDING_STATES.CHECKING);
      const started = await nativeStart();
      if (!started.ok) {
        const next = failureOnboardingState(started.errorCode, ONBOARDING_STATES.RUNNING_UNCONNECTED);
        if (next === ONBOARDING_STATES.ENGINE_OUTDATED) nativeLastProbe = { ...(nativeLastProbe || {}), ok: true, installed: true, engineRunning: true, compatible: false };
        setOnboardingBusy(false);
        applyOnboardingFrame(next, nativeFriendlyError(started.errorCode));
        return;
      }
      nativeLastProbe = { ...(nativeLastProbe || {}), ...started, ok: true };
      const connection = await connectWithNative();
      await finishNativeConnect(connection, ONBOARDING_STATES.RUNNING_UNCONNECTED);
      return;
    }
    if (onboardingState === ONBOARDING_STATES.RUNNING_UNCONNECTED) {
      setOnboardingBusy(true);
      // Keep this screen visible while reconnecting; only the buttons lock.
      onboarding.classList.add('is-busy');
      const connection = await connectWithNative();
      await finishNativeConnect(connection, ONBOARDING_STATES.RUNNING_UNCONNECTED);
    }
  } catch {
    setOnboardingBusy(false);
    setOnboardingHint('操作未完成，请重试。');
  }
}

async function onOnboardingRepair() {
  if (onboardingBusy) return;
  try {
    setOnboardingBusy(true);
    applyOnboardingFrame(ONBOARDING_STATES.CHECKING);
    const repaired = await nativeRepair();
    if (!repaired.ok) {
      const next = failureOnboardingState(repaired.errorCode, ONBOARDING_STATES.RUNNING_UNCONNECTED);
      if (next === ONBOARDING_STATES.ENGINE_OUTDATED) nativeLastProbe = { ...(nativeLastProbe || {}), ok: true, installed: true, engineRunning: true, compatible: false };
      setOnboardingBusy(false);
      applyOnboardingFrame(next, nativeFriendlyError(repaired.errorCode));
      return;
    }
    nativeLastProbe = { ...(nativeLastProbe || {}), ...repaired, ok: true };
    const connection = await connectWithNative();
    await finishNativeConnect(connection, ONBOARDING_STATES.INSTALLED_STOPPED);
  } catch {
    setOnboardingBusy(false);
    applyOnboardingFrame(ONBOARDING_STATES.RUNNING_UNCONNECTED, '自动修复没有成功，请重新运行 FastDownload 安装程序。');
  }
}

async function openDownloadPage(url) {
  try {
    await chrome.tabs.create({ url, active: true });
  } catch {
    setOnboardingHint('无法打开浏览器页面，请手动访问 Gitee 或 GitHub 的 FastDownload 发布页面。');
  }
}

function formatHistoryTime(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

async function loadHistory() {
  try {
    const state = await historyRepository.read();
    historyState = {
      schemaVersion: state.schemaVersion || 2,
      records: Array.isArray(state.records) ? state.records : [],
      tombstones: Array.isArray(state.tombstones) ? state.tombstones : [],
      instances: state.instances && typeof state.instances === 'object' ? state.instances : {},
      pendingClear: state.pendingClear === true,
      pendingClearAt: Number(state.pendingClearAt) || 0
    };
  } catch {
    historyState = {
      schemaVersion: 2, records: [], tombstones: [], instances: {},
      pendingClear: false, pendingClearAt: 0
    };
  }
}

async function annotateLiveTasks(tasks) {
  if (!Array.isArray(tasks)) return;
  const tombstoneIds = new Set(historyState.tombstones.map((item) => item.id));
  const recordsById = new Map(historyState.records.map((record) => [record.id, record]));
  for (const task of tasks) {
    task._historyRecord = null;
    task._historyId = null;
    task._historyTombstoned = false;
    if (!isFinished(task)) continue;
    const key = `${currentServerFingerprint}|${task.gid}`;
    const registry = historyState.instances?.[key] || null;

    if (registry?.instanceId && registry.status !== 'stale') {
      const matched = historyState.records.find((item) =>
        item.serverFingerprint === currentServerFingerprint &&
        item.gid === task.gid &&
        item.instanceId === registry.instanceId
      );
      if (matched) {
        task._historyId = matched.id;
        task._historyRecord = matched;
        task._historyTombstoned = tombstoneIds.has(matched.id);
        continue;
      }
      try {
        const computed = await historyRecordFromTask(task, {
          serverFingerprint: currentServerFingerprint,
          instanceId: registry.instanceId,
          now: Date.now()
        });
        if (computed) {
          task._historyId = computed.id;
          task._historyTombstoned = tombstoneIds.has(computed.id);
          continue;
        }
      } catch {
        // Fall through to the content fallback.
      }
    }

    let record = null;
    try {
      record = await historyRecordFromTask(task, {
        serverFingerprint: currentServerFingerprint,
        now: Date.now()
      });
    } catch {
      // A task without enough metadata still renders from RPC; it simply has
      // no stable history identity for this pass.
    }
    if (!record || registry) continue;
    const candidate = historyState.records.find((item) =>
      item.serverFingerprint === currentServerFingerprint &&
      item.gid === task.gid &&
      item.urlFingerprint === record.urlFingerprint &&
      item.totalLength === record.totalLength &&
      item.fileName === record.fileName
    );
    if (candidate) {
      task._historyId = candidate.id;
      task._historyRecord = candidate;
      task._historyTombstoned = tombstoneIds.has(candidate.id);
    } else {
      const tombstone = historyState.tombstones.find((item) =>
        item.serverFingerprint === currentServerFingerprint &&
        item.gid === task.gid &&
        item.urlFingerprint === record.urlFingerprint &&
        item.totalLength === record.totalLength
      );
      if (tombstone) {
        task._historyId = tombstone.id;
        task._historyTombstoned = true;
      } else {
        task._historyId = record.id;
        task._historyTombstoned = tombstoneIds.has(record.id);
      }
    }
  }
}

async function reloadHistory() {
  await loadHistory();
  if (dashboard?.tasks) await annotateLiveTasks(dashboard.tasks);
  render();
}

async function updateServerFingerprint() {
  currentServerFingerprint = settings?.rpcUrl
    ? await serverFingerprintForRpcUrl(settings.rpcUrl).catch(() => '')
    : '';
}

function historyView(record) {
  const view = historyRecordToTask(record);
  if (!view) return null;
  return { ...view, viewKey: `history:${record.id}` };
}

function buildDisplayTasks() {
  const liveTasks = Array.isArray(dashboard?.tasks) ? dashboard.tasks : [];
  const tombstoneIds = new Set(historyState.tombstones.map((item) => item.id));
  const liveIds = new Set(liveTasks.map((task) => task._historyId).filter(Boolean));

  const views = [];
  for (const task of liveTasks) {
    if (isFinished(task) && task._historyTombstoned) continue;
    const record = task._historyRecord || null;
    views.push({
      ...task,
      serverFingerprint: currentServerFingerprint,
      historyRecordId: task._historyId || record?.id || null,
      finishedAt: record?.finishedAt || task.finishedAt || null,
      observedAt: record?.observedAt || task.observedAt || null,
      displayUrl: record?.displayUrl || '',
      historyOnly: false,
      viewKey: `rpc:${task.gid}`
    });
  }

  for (const record of historyState.records) {
    if (tombstoneIds.has(record.id)) continue;
    // Only hide a persisted record when the live task resolves to the exact
    // same instance id. A reused GID with older history must remain visible.
    if (liveIds.has(record.id)) continue;
    const view = historyView(record);
    if (view) views.push(view);
  }

  views.sort((a, b) => {
    const aFinished = isFinished(a) ? 1 : 0;
    const bFinished = isFinished(b) ? 1 : 0;
    if (aFinished !== bFinished) return aFinished - bFinished;
    if (aFinished) {
      return (b.finishedAt || b.observedAt || 0) - (a.finishedAt || a.observedAt || 0);
    }
    return 0;
  });
  return views;
}

function taskMatchesSearch(task) {
  if (!historyQuery) return true;
  return taskName(task).toLowerCase().includes(historyQuery);
}

function taskDetailsText(task) {
  const lines = [
    `文件名：${taskName(task)}`,
    `状态：${statusInfo(task.status).label}`,
    `大小：${formatBytes(Number(task.totalLength) || Number(task.completedLength) || 0)}`
  ];
  const time = formatHistoryTime(task.finishedAt || task.observedAt);
  if (time) lines.push(`时间：${time}`);
  if (task.displayUrl) lines.push(`地址：${redactText(task.displayUrl)}`);
  if (task.errorMessage) lines.push(`错误：${redactText(task.errorMessage)}`);
  return lines.join('\n');
}

async function copyTaskDetails(task) {
  const text = taskDetailsText(task);
  try {
    await navigator.clipboard.writeText(text);
    showMessage('已复制脱敏信息。', 'ok');
  } catch {
    showMessage('无法访问剪贴板，请手动选择复制。', 'error');
  }
}

function updateUrlCount() {
  const urls = extractHttpUrls(urlInput.value);
  urlCount.textContent = urls.length > 0 ? `${urls.length} 个链接` : '支持批量粘贴';
  addButton.disabled = busy || !settings?.rpcSecret || urls.length === 0;
  return urls;
}

function taskUriSet(tasks) {
  const urls = new Set();
  for (const task of tasks) {
    for (const file of task.files || []) {
      for (const item of file.uris || []) {
        if (item.uri) urls.add(item.uri);
      }
    }
  }
  return urls;
}

async function addUrls() {
  if (busy) return;
  const urls = extractHttpUrls(urlInput.value);
  if (urls.length === 0) {
    showMessage('没有找到有效的 HTTP/HTTPS 链接。', 'error');
    return;
  }
  if (!settings.rpcSecret) {
    setSetupState();
    showMessage('请先在设置页填写 RPC Secret。', 'error');
    return;
  }
  let integrityOptions;
  try {
    integrityOptions = checksumOptions(checksumInput.value, urls.length);
  } catch (error) {
    showMessage(error.message, 'error');
    return;
  }
  busy = true;
  checksumInput.disabled = true;
  addButton.textContent = '添加中…';
  addButton.disabled = true;
  const added = [];
  const duplicates = [];
  const failures = [];
  const submittedUrls = [];
  let fallbackCandidate = null;
  let cdnCandidate = null;
  try {
    client = new Aria2Client(settings);
    const rules = await loadSiteAuthRules();
    const [active, waiting] = await Promise.all([client.tellActive(), client.tellWaiting(0, 200)]);
    const existing = taskUriSet([...active, ...waiting]);
    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      addButton.textContent = `添加中 ${i + 1}/${urls.length}`;
      let resolved;
      try {
        resolved = await resolveAuthorizedDownload(url, { rules, checkContentDisposition: true });
      } catch (error) {
        resolved = {
          ok: false,
          reason: 'internal-error',
          browserFallback: true,
          message: `程序内部错误（站点授权解析）：${redactText(error?.message || '未知错误')}。未提交 aria2；可使用浏览器原生下载。`
        };
      }
      if (!resolved?.ok) {
        failures.push(redactText(resolved?.message || '站点授权预检失败。'));
        if (resolved?.browserFallback !== false && !fallbackCandidate) fallbackCandidate = url;
        if (resolved?.reason === 'cdn-permission-required' && resolved.cdnOrigin && !cdnCandidate) {
          let host = resolved.cdnHost || resolved.cdnOrigin;
          try { host = resolved.cdnHost || new URL(resolved.cdnOrigin).hostname; } catch {}
          cdnCandidate = { kind: 'origin', origin: resolved.cdnOrigin, host, retryUrl: url };
        } else if (resolved?.reason === 'cdn-permission-discovery-required' && !cdnCandidate) {
          cdnCandidate = { kind: 'webrequest', retryUrl: url };
        }
        continue;
      }
      const targetUrl = resolved.url || url;
      if (existing.has(targetUrl) || existing.has(url)) {
        duplicates.push(url);
        continue;
      }
      try {
        const gid = await client.addUri(
          [targetUrl],
          withDecodedUrlFileName(
            targetUrl,
            downloadOptions(settings, { ...integrityOptions, ...(resolved.options || {}) }),
            { contentDisposition: resolved.contentDisposition || '' }
          )
        );
        if (settings.adaptiveConnections) {
          const registration = await chrome.runtime.sendMessage({ type: 'fastdownload:register-adaptive-task', gid }).catch(() => null);
          if (!registration?.ok) failures.push('Task added, but adaptive registration failed');
        }
        existing.add(targetUrl);
        existing.add(url);
        added.push(url);
        submittedUrls.push(url, targetUrl);
      } catch (error) {
        failures.push(redactText(error.message));
      }
    }
    if (submittedUrls.length > 0) await markSubmitted(submittedUrls).catch(() => {});
    if (added.length > 0) {
      urlInput.value = '';
      checksumInput.value = '';
      updateUrlCount();
    }
    setBrowserFallback(failures.length ? fallbackCandidate : null);
    setCdnPermission(failures.length ? cdnCandidate : null);
    const parts = [];
    if (added.length) parts.push(`已添加 ${added.length} 个`);
    if (duplicates.length) parts.push(`跳过 ${duplicates.length} 个重复任务`);
    if (failures.length) parts.push(`${failures.length} 个失败：${failures[0]}`);
    showMessage(parts.join('；') || '没有添加任务。', failures.length ? 'error' : 'ok');
    setOnline(true);
    await refresh();
  } catch (error) {
    setOnline(false);
    offlineDetail.textContent = redactText(error.message);
    showMessage(redactText(error.message), 'error');
  } finally {
    busy = false;
    checksumInput.disabled = false;
    addButton.textContent = '添加到 FastDownload';
    updateUrlCount();
  }
}

async function refresh() {
  if (refreshing) return;
  if (!settings?.rpcSecret) {
    dashboard = null;
    setSetupState();
    render();
    return;
  }
  refreshing = true;
  try {
    client = new Aria2Client(settings);
    dashboard = await client.getDashboard({ stoppedLimit: 25 });
    await annotateLiveTasks(dashboard.tasks);
    setOnline(true);
    render();
  } catch (error) {
    setOnline(false);
    offlineDetail.textContent = redactText(error.message);
    // Active/queue state is not authoritative while RPC is offline. The
    // independent history remains readable and is rendered below.
    dashboard = null;
    render();
  } finally {
    refreshing = false;
  }
}

function taskMatchesFilter(task) {
  if (filter === 'all') return true;
  if (filter === 'active') return !isFinished(task);
  return isFinished(task);
}

function render() {
  const allTasks = buildDisplayTasks();
  displayTasks = allTasks;
  taskByKey.clear();
  for (const task of allTasks) taskByKey.set(task.viewKey, task);
  taskTotal.textContent = String(allTasks.length);
  const filtered = allTasks.filter(taskMatchesFilter).filter(taskMatchesSearch);
  const desired = new Set(filtered.map((task) => task.viewKey));

  for (const [key, node] of nodes) {
    if (!desired.has(key)) {
      node.remove();
      nodes.delete(key);
    }
  }

  for (const task of filtered) {
    let node = nodes.get(task.viewKey);
    if (!node) {
      node = createTaskNode();
      nodes.set(task.viewKey, node);
    }
    updateTaskNode(node, task);
    taskList.appendChild(node);
  }

  if (clearHistoryButton) {
    clearHistoryButton.disabled = historyState.records.length === 0;
  }
  if (historyNotice) {
    historyNotice.classList.toggle('hidden', !historyState.pendingClear);
    historyNotice.textContent = historyState.pendingClear
      ? '历史已清空，正在等待 aria2 清理旧的已停止记录。清理完成前会跳过这些记录；离线或清理期间完成的下载历史可能不会保留。'
      : '';
  }

  if (filtered.length === 0) {
    emptyState.classList.remove('hidden');
    const title = emptyState.querySelector('p');
    const hint = emptyState.querySelector('span');
    if (historyQuery) {
      title.textContent = '没有匹配的记录';
      hint.textContent = '请尝试其他文件名关键词。';
    } else if (filter === 'active') {
      title.textContent = '没有进行中的任务';
      hint.textContent = '所有任务都已结束，或者还没有添加任务。';
    } else if (filter === 'done') {
      title.textContent = '还没有已结束的任务';
      hint.textContent = '完成、失败或取消的任务会出现在这里。';
    } else {
      title.textContent = '还没有任务';
      hint.textContent = '粘贴链接，或右键链接选择「使用 FastDownload 下载」。';
    }
  } else {
    emptyState.classList.add('hidden');
  }
}

function createTaskNode() {
  const node = document.createElement('article');
  node.className = 'task';
  const top = document.createElement('div');
  top.className = 'task-top';
  const name = document.createElement('div');
  name.className = 'task-name';
  const badge = document.createElement('span');
  badge.className = 'badge';
  top.append(name, badge);
  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = 'progress-fill';
  track.append(fill);
  const meta = document.createElement('div');
  meta.className = 'meta-row';
  const metaMain = document.createElement('span');
  metaMain.className = 'meta-main';
  const metaSide = document.createElement('span');
  metaSide.className = 'meta-side';
  meta.append(metaMain, metaSide);
  const actions = document.createElement('div');
  actions.className = 'task-actions';
  node.append(top, track, meta, actions);
  return node;
}

function updateTaskNode(node, task) {
  const info = statusInfo(task.status);
  const progress = taskProgress(task);
  const title = taskName(task);
  const timeText = formatHistoryTime(task.finishedAt || task.observedAt);
  const nameEl = node.querySelector('.task-name');
  if (nameEl.textContent !== title) {
    nameEl.textContent = title;
    nameEl.title = title;
  }
  const previousHistoryFlag = node.dataset.history;
  node.dataset.history = task.historyOnly ? 'true' : 'false';
  const badge = node.querySelector('.badge');
  badge.className = `badge ${info.tone}`;
  badge.textContent = info.label;

  const fill = node.querySelector('.progress-fill');
  const track = node.querySelector('.progress-track');
  fill.style.width = `${progress.percent}%`;
  fill.className = `progress-fill is-${info.tone}`;
  track.classList.toggle('is-indeterminate', progress.indeterminate);

  const main = node.querySelector('.meta-main');
  const side = node.querySelector('.meta-side');
  main.removeAttribute('title');
  const sizeText = progress.total > 0
    ? `${formatBytes(progress.completed)} / ${formatBytes(progress.total)}`
    : `已下载 ${formatBytes(progress.completed)}`;
  if (task.status === 'active') {
    main.textContent = `${progress.percent.toFixed(1)}% · ${sizeText}`;
    side.textContent = progress.speed > 0
      ? `${formatSpeed(progress.speed)}${progress.eta != null ? ` · 剩余 ${formatEta(progress.eta)}` : ''}`
      : '连接中…';
  } else if (task.status === 'waiting') {
    main.textContent = `等待开始 · ${sizeText}`;
    side.textContent = '队列中';
  } else if (task.status === 'paused') {
    main.textContent = `已暂停 · ${sizeText}`;
    side.textContent = `${progress.percent.toFixed(0)}%`;
  } else if (task.status === 'complete') {
    main.textContent = `已完成 · ${formatBytes(progress.total || progress.completed)}`;
    side.textContent = timeText || '100%';
  } else if (task.status === 'error') {
    const authError = classifyAria2AuthError(task);
    const errorText = authError ? authError.message : redactText(task.errorMessage || '未知错误');
    main.textContent = `失败 · ${errorText}`;
    main.title = errorText;
    side.textContent = timeText || (progress.total > 0 ? `${progress.percent.toFixed(0)}%` : '');
  } else if (task.status === 'removed') {
    main.textContent = `已移除 · ${sizeText}`;
    side.textContent = timeText;
  } else {
    main.textContent = info.label;
    side.textContent = '';
  }
  if (task.displayUrl) {
    main.title = `${taskDetailsText(task)}`;
  }

  if (node.dataset.status !== task.status || previousHistoryFlag !== String(Boolean(task.historyOnly))) {
    node.dataset.status = task.status;
    node.dataset.history = task.historyOnly ? 'true' : 'false';
    const actions = node.querySelector('.task-actions');
    actions.replaceChildren();
    const actionDefs = [];
    if (task.status === 'active') {
      actionDefs.push(['pause', '暂停', false],);
      if (!settings?.adaptiveConnections) actionDefs.push(['boost', '加速 +4', false],);
      actionDefs.push(['cancel', '取消', true]);
    } else if (task.status === 'waiting') {
      actionDefs.push(['pause', '暂停', false], ['cancel', '取消', true]);
    } else if (task.status === 'paused') {
      actionDefs.push(['unpause', '继续', false], ['renew-link', '更新链接', false], ['cancel', '取消', true]);
    } else {
      if (task.status === 'error' && classifyAria2AuthError(task) && taskUri(task)) {
        actionDefs.push(['open-browser', '浏览器下载', false]);
      }
      actionDefs.push(['details', '详情', false], ['copy', '复制信息', false]);
      actionDefs.push(task.historyOnly ? ['delete-history', '删除记录', true] : ['clear', '清除记录', true]);
    }
    for (const [action, label, danger] of actionDefs) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `task-btn${danger ? ' danger' : ''}`;
      button.textContent = label;
      button.dataset.action = action;
      actions.append(button);
    }
  }
  for (const button of node.querySelectorAll('.task-btn')) {
    button.dataset.gid = task.gid || '';
    button.dataset.viewKey = task.viewKey;
    button.dataset.recordId = task.historyRecordId || '';
  }
}

async function runTaskAction(button) {
  const { action, gid } = button.dataset;
  const task = taskByKey.get(button.dataset.viewKey);
  if (!task) return;
  if (action === 'details') {
    showMessage(taskDetailsText(task));
    return;
  }
  if (action === 'copy') {
    await copyTaskDetails(task);
    return;
  }
  if (action === 'open-browser') {
    const uri = taskUri(task);
    if (!uri) {
      showMessage('无法取得可用的下载地址。', 'error');
      return;
    }
    try {
      await chrome.tabs.create({ url: uri, active: true });
      showMessage('已交给浏览器原生下载；需要登录时请在浏览器中完成。', 'ok');
    } catch {
      showMessage('无法打开浏览器原生下载。', 'error');
    }
    return;
  }
  if (action === 'delete-history' || action === 'clear') {
    const prompt = action === 'delete-history'
      ? '删除这条历史记录？不会删除已下载的文件。'
      : '清除这条记录？不会删除已下载的文件。';
    if (!window.confirm(prompt)) return;
    const oldText = button.textContent;
    button.disabled = true;
    button.textContent = '处理中…';
    try {
      const result = await chrome.runtime.sendMessage({
        type: 'fastdownload:delete-history',
        id: task.historyRecordId || null,
        gid: task.gid || null
      });
      if (!result?.ok) throw new Error(result?.error || '删除历史记录失败。');
      await reloadHistory();
      await refresh();
      showMessage('已删除历史记录，不会删除下载文件。', 'ok');
    } catch (error) {
      showMessage(redactText(error.message), 'error');
    } finally {
      button.disabled = false;
      button.textContent = oldText;
    }
    return;
  }
  if (!gid || !client) return;
  if (action === 'cancel' && !window.confirm('取消这个任务？已下载的临时文件会保留在磁盘。')) return;
  if (action === 'renew-link') {
    renewalGid = gid;
    renewalInput.value = '';
    renewalError.textContent = '';
    renewalDialog.showModal();
    renewalInput.focus();
    return;
  }
  const oldText = button.textContent;
  button.disabled = true;
  button.textContent = '处理中…';
  try {
    if (action === 'pause') await client.pause(gid);
    if (action === 'unpause') await client.unpause(gid);
    if (action === 'cancel') await client.cancelTask(gid);
    if (action === 'boost') {
      const currentOptions = await client.getOption(gid);
      const currentSplit = Number.parseInt(currentOptions?.split, 10) || Number(settings?.split) || 1;
      if (currentSplit >= MAX_DYNAMIC_CONNECTIONS) {
        showMessage(`当前任务已达到最大 ${MAX_DYNAMIC_CONNECTIONS} 个连接。`);
        return;
      }
      const nextSplit = Math.min(MAX_DYNAMIC_CONNECTIONS, currentSplit + CONNECTION_BOOST_STEP);
      const currentMax = Number.parseInt(currentOptions?.['max-connection-per-server'], 10) || currentSplit;
      const nextMax = Math.max(currentMax, nextSplit);
      const accepted = window.confirm(
        `将此任务的连接数从 ${currentSplit} 增至 ${nextSplit}。\n` +
        'aria2 会短暂重新配置任务，并从已下载位置继续；如果服务器限制并发，速度可能下降或触发限流。\n\n是否继续？'
      );
      if (!accepted) return;
      await client.changeOption(gid, {
        split: nextSplit,
        'max-connection-per-server': nextMax
      });
      const applied = await client.getOption(gid);
      const appliedSplit = Number.parseInt(applied?.split, 10) || 0;
      const appliedMax = Number.parseInt(applied?.['max-connection-per-server'], 10) || 0;
      if (appliedSplit !== nextSplit || appliedMax < nextSplit) {
        throw new Error(`aria2 未能应用连接数调整（当前 ${appliedSplit}/${appliedMax}）。`);
      }
      showMessage(`连接数已提升至 ${nextSplit}。aria2 正在重新配置并续传已下载部分。`, 'ok');
    }
    await refresh();
  } catch (error) {
    showMessage(redactText(error.message), 'error');
  } finally {
    button.disabled = false;
    button.textContent = oldText;
  }
}

async function clearAllHistory() {
  if (!historyState.records.length) return;
  if (!window.confirm('清空全部历史记录？不会删除下载文件，也不会取消进行中的任务。')) return;
  const oldText = clearHistoryButton.textContent;
  clearHistoryButton.disabled = true;
  clearHistoryButton.textContent = '清理中…';
  try {
    const result = await chrome.runtime.sendMessage({ type: 'fastdownload:clear-history' });
    if (!result?.ok) throw new Error(result?.error || '清空历史记录失败。');
    await reloadHistory();
    await refresh();
    showMessage(
      result.pendingClear
        ? (result.pendingClearMessage || '历史已清空；aria2 离线，重新连接后将跳过旧的已停止记录。')
        : '已清空历史记录，未删除下载文件。',
      result.pendingClear ? 'error' : 'ok'
    );
  } catch (error) {
    showMessage(redactText(error.message), 'error');
  } finally {
    clearHistoryButton.disabled = false;
    clearHistoryButton.textContent = oldText;
  }
}

async function updateVerificationState() {
  const { lastAutoIntercept: last } = await chrome.storage.local.get('lastAutoIntercept').catch(() => ({}));
  if (!last || typeof last !== 'object') {
    verificationState.classList.add('hidden');
    return;
  }
  if (last.partialVerified || last.completionState === 'partial-verified') {
    verificationState.textContent = '部分验证通过（资源标识与长度匹配，未做完整 SHA-256 校验）';
  } else if (last.notResumable || last.completionState === 'not-resumable') {
    verificationState.textContent = '不支持安全续传，已保留现有任务状态';
  } else if (last.completeUnverified) {
    verificationState.textContent = '完成但未验证，浏览器备用下载已保留';
  } else if (last.verificationFailed) {
    verificationState.textContent = '验证失败，浏览器备用下载已保留';
  } else if (last.verified) {
    verificationState.textContent = '已验证';
  } else {
    verificationState.classList.add('hidden');
    return;
  }
  verificationState.classList.remove('hidden');
}

function updateAutoState(hasPermission) {
  if (!settings?.autoIntercept) {
    autoState.textContent = '自动接管：关闭';
    return;
  }
  autoState.textContent = hasPermission ? '自动接管：开启' : '自动接管：需要授权';
}

async function requestProbeOriginPermissions(values) {
  try {
    if (typeof chrome.permissions?.contains !== 'function' ||
        typeof chrome.permissions?.request !== 'function') return false;
    const origins = new Set();
    for (const value of values) {
      try {
        const parsed = new URL(String(value ?? '').trim());
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) continue;
        origins.add(`${parsed.protocol}//${parsed.hostname}/*`);
      } catch {}
    }
    if (origins.size === 0) return false;
    const missing = [];
    for (const origin of origins) {
      const already = await chrome.permissions.contains({ origins: [origin] }).catch(() => false);
      if (!already) missing.push(origin);
    }
    if (missing.length === 0) return true;
    return await chrome.permissions.request({ origins: missing }).catch(() => false);
  } catch {
    return false;
  }
}

async function submitRenewal(event) {
  event.preventDefault();
  if (renewing || !renewalGid || !client) return;
  renewing = true;
  renewalSubmit.disabled = true;
  renewalCancel.disabled = true;
  renewalInput.disabled = true;
  renewalError.textContent = '';
  try {
    // Optional origin permissions are requested from this explicit user gesture
    // only for the old/new origins involved in the read-only Range probe. If
    // denied, link-refresh falls back to same-path checksum-gated refresh or
    // rejects safely.
    const permissionTargets = [renewalInput.value];
    try {
      const files = await client.getFiles(renewalGid);
      for (const file of Array.isArray(files) ? files : []) {
        for (const entry of Array.isArray(file?.uris) ? file.uris : []) {
          if (typeof entry?.uri === 'string') permissionTargets.push(entry.uri);
        }
      }
    } catch {}
    const hasProbePermission = await requestProbeOriginPermissions(permissionTargets);
    await refreshPausedLink(client, renewalGid, renewalInput.value, {
      // If the user denied optional origin access, do not call fetch at all.
      // Without a probe only the same-path checksum-gated fallback is allowed.
      probe: hasProbePermission ? probeHttpResource : null,
      probeTimeoutMs: 5000
    });
    renewalDialog.close();
    showMessage('链接已更新，原任务仍保持暂停。确认后点击继续下载。', 'ok');
    await refresh();
  } catch (error) {
    renewalError.textContent = redactText(error.message);
  } finally {
    renewing = false;
    renewalSubmit.disabled = false;
    renewalCancel.disabled = false;
    renewalInput.disabled = false;
  }
}

async function init() {
  settings = await loadSettings();
  await updateServerFingerprint();
  // Read durable history before contacting RPC so an offline aria2 can never
  // hide previous downloads.
  await loadHistory();
  render();
  setupBanner.classList.toggle('hidden', Boolean(settings.rpcSecret));
  const hasPermission = settings.autoIntercept
    ? await chrome.permissions.contains({ permissions: ['downloads'] }).catch(() => false)
    : false;
  updateAutoState(hasPermission);
  await updateVerificationState();
  await updateAutoNotice();
  urlInput.addEventListener('input', () => {
    updateUrlCount();
    setBrowserFallback(null);
    setCdnPermission(null);
  });
  cdnPermissionButton.addEventListener('click', async () => {
    if (!cdnPermissionRequest) return;
    const request = { ...cdnPermissionRequest };
    let granted = false;
    try {
      if (request.kind === 'origin') {
        granted = await chrome.permissions.request({ origins: [`${request.origin}/*`] });
      } else {
        granted = await chrome.permissions.request({ permissions: ['webRequest'] });
      }
    } catch {
      granted = false;
    }
    if (!granted) {
      showMessage('未授予 CDN 权限，未提交 aria2。', 'error');
      return;
    }
    setCdnPermission(null);
    if (request.retryUrl) {
      urlInput.value = request.retryUrl;
      updateUrlCount();
      await addUrls();
    } else {
      showMessage(
        request.kind === 'origin'
          ? `已允许访问 CDN 域名 ${request.host}，请重试刚才的下载。`
          : '已启用 CDN 域名检测，请重试刚才的下载。',
        'ok'
      );
      await updateAutoNotice().catch(() => {});
    }
  });
  browserFallbackButton.addEventListener('click', async () => {
    if (!browserFallbackUrl) return;
    try {
      await chrome.tabs.create({ url: browserFallbackUrl, active: true });
      setBrowserFallback(null);
      showMessage('已交给浏览器原生下载；需要登录时请在浏览器中完成。', 'ok');
    } catch {
      showMessage('无法打开浏览器原生下载。', 'error');
    }
  });
  $('#renewalForm').addEventListener('submit', submitRenewal);
  renewalCancel.addEventListener('click', () => { if (!renewing) renewalDialog.close(); });
  renewalDialog.addEventListener('cancel', event => { if (renewing) event.preventDefault(); });
  renewalDialog.addEventListener('close', () => { renewalInput.value = ''; renewalGid = null; });
  addButton.addEventListener('click', () => addUrls());
  $('#openSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#bannerSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#retryConnection').addEventListener('click', async () => {
    if (settings?.connectionMode === 'manual') await refresh();
    else await initializeConnection({ userInitiated: true });
  });
  onboardingPrimary.addEventListener('click', onOnboardingPrimary);
  onboardingSecondary.addEventListener('click', onOnboardingRepair);
  onboardingRetry.addEventListener('click', () => {
    if (!onboardingBusy) initializeConnection({ userInitiated: true }).catch(() => {});
  });
  onboardingManual.addEventListener('click', () => chrome.runtime.openOptionsPage());
  downloadGitee.addEventListener('click', () => openDownloadPage(NATIVE_DOWNLOAD_LINKS.gitee));
  downloadGithub.addEventListener('click', () => openDownloadPage(NATIVE_DOWNLOAD_LINKS.github));
  taskList.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (button) runTaskAction(button);
  });
  document.querySelectorAll('.filter').forEach((button) => {
    button.addEventListener('click', () => {
      filter = button.dataset.filter;
      document.querySelectorAll('.filter').forEach((item) => {
        const active = item === button;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-selected', String(active));
      });
      render();
    });
  });
  if (historySearchInput) {
    historySearchInput.addEventListener('input', () => {
      historyQuery = historySearchInput.value.trim().toLowerCase();
      render();
    });
  }
  if (clearHistoryButton) {
    clearHistoryButton.addEventListener('click', () => clearAllHistory());
  }
  if (chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes?.[HISTORY_KEY]) {
        reloadHistory().catch(() => {});
      }
      if (area === 'local' && changes?.lastAutoIntercept) {
        updateVerificationState().catch(() => {});
      }
      if (area === 'local' && (changes?.lastAutoIntercept || changes?.lastAction)) {
        updateAutoNotice().catch(() => {});
      }
    });
  }
  updateUrlCount();
  addButton.disabled = true;
  await initializeConnection();
  chrome.runtime.sendMessage({ type: 'fastdownload:sync-history' }).catch(() => {});
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && onboardingState === ONBOARDING_STATES.CONNECTED) refresh();
  }, settings.pollIntervalMs);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (onboardingState === ONBOARDING_STATES.CONNECTED) {
        refresh();
        chrome.runtime.sendMessage({ type: 'fastdownload:sync-history' }).catch(() => {});
      } else if (onboardingState !== ONBOARDING_STATES.CHECKING) {
        initializeConnection({ userInitiated: true }).catch(() => {});
      }
    }
  });
}

window.addEventListener('unload', () => clearInterval(pollTimer));
init().catch((error) => {
  setOnline(false);
  offlineDetail.textContent = redactText(error.message);
  showMessage(redactText(error.message), 'error');
});
