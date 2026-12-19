import { Aria2Client, isAria2GoneError } from './lib/aria2.js';
import { createAdaptiveState, parseSizeBytes, stepAdaptiveState } from './lib/adaptive.js';
import { loadSettings, saveSettings, markSubmitted, wasRecentlySubmitted, downloadOptions, autoInterceptDownloadOptions } from './lib/settings.js';
import { nativeProbe, nativeConnect } from './lib/native-bridge.js';
import { withDecodedUrlFileName } from './lib/filename.js';
import { interceptDownload, recoverInterceptions } from './lib/intercept.js';
import { isUrlFingerprint, redactError, redactText, redactUrl, sanitizePendingEntry, sanitizeStatusRecord, urlFingerprint } from './lib/privacy.js';
import { HistoryRepository, TERMINAL_HISTORY_STATUSES, historyRecordFromTask, serverFingerprintForRpcUrl } from './lib/history.js';
import { loadSiteAuthRules, resolveAuthorizedDownload } from './lib/site-auth.js';
import {
  HISTORY_ALARM_NAME,
  HISTORY_SYNC_PERIOD_MINUTES,
  ensureHistorySocket,
  listStoppedTasks,
  refreshSessionSnapshotIfIdle,
  syncStoppedHistory,
  syncTaskHistory
} from './lib/history-sync.js';

const MENU_ID = 'fastdownload-download';
const BROWSER_FALLBACK_MENU_ID = 'fastdownload-browser-download';
const ALARM_NAME = 'fastdownload-watchdog';
const PENDING_KEY = 'autoInterceptPending';
const PENDING_CACHE_KEY = 'autoInterceptPendingCache';
const LEGACY_PENDING_KEY = 'autoInterceptPending';
const ALARM_PERIOD_MINUTES = 1;
const ADAPTIVE_ALARM_NAME = 'fastdownload-adaptive';
const ADAPTIVE_TASKS_KEY = 'adaptiveTasks';
const ADAPTIVE_ALARM_PERIOD_MINUTES = 0.5;
const WAITING_STAGE = 'waiting-for-threshold';
const thresholdTimers = new Map();
const THRESHOLD_POLL_MS = 250;
const inFlight = new Set();
let downloadsListenerReady = false;
let menuSetupPromise = null;
let pendingQueue = Promise.resolve();
let recoveryPromise = null;
let monitorAlarmScheduled = false;
let adaptiveQueue = Promise.resolve();
let adaptivePromise = null;
const historyRepository = new HistoryRepository();
let historySyncQueue = Promise.resolve();

function historyEventsEnabled() {
  try {
    // Isolated test manifests use other names and must not open a socket to a
    // test/production RPC. The real FastDownload manifest owns one singleton.
    return chrome.runtime?.getManifest?.().name === 'FastDownload';
  } catch {
    return false;
  }
}

function historyIsTerminal(task) {
  return TERMINAL_HISTORY_STATUSES.includes(String(task?.status || ''));
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function flashBadge(text, color = '#2563eb', duration = 3500) {
  try {
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeText({ text });
    setTimeout(() => {
      chrome.action.setBadgeText({ text: '' }).catch(() => {});
    }, duration);
  } catch {
    // Badge feedback is non-critical.
  }
}

async function setupMenus() {
  await new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
  chrome.contextMenus.create({
    id: MENU_ID,
    title: '使用 FastDownload 下载',
    contexts: ['link', 'video', 'audio']
  });
  chrome.contextMenus.create({
    id: BROWSER_FALLBACK_MENU_ID,
    title: '用浏览器原生下载（需要登录/授权时）',
    contexts: ['link', 'video', 'audio']
  });
}

async function openBrowserFallback(url) {
  if (!isHttpUrl(url)) return { ok: false, error: '链接不是有效的 HTTP/HTTPS 地址。' };
  try {
    if (!chrome.tabs?.create) throw new Error('浏览器标签页接口不可用。');
    await chrome.tabs.create({ url, active: true });
    return { ok: true };
  } catch (error) {
    flashBadge('!', '#dc2626', 7000);
    await storeLastAction({
      ok: false,
      displayUrl: redactUrl(url),
      error: redactError(error, '无法打开浏览器原生下载。'),
      at: Date.now(),
      source: 'browser-fallback'
    });
    return { ok: false, error: '无法打开浏览器原生下载。' };
  }
}

function ensureMenus() {
  if (!menuSetupPromise) {
    menuSetupPromise = setupMenus().finally(() => {
      menuSetupPromise = null;
    });
  }
  return menuSetupPromise;
}


function withAdaptiveLock(task) {
  const run = adaptiveQueue.then(task, task);
  adaptiveQueue = run.then(() => {}, () => {});
  return run;
}

function validAdaptiveGid(gid) {
  return typeof gid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(gid);
}

async function readAdaptiveTasks() {
  const stored = await chrome.storage.local.get({ [ADAPTIVE_TASKS_KEY]: {} });
  const tasks = stored[ADAPTIVE_TASKS_KEY];
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) return {};
  const clean = {};
  for (const [gid, state] of Object.entries(tasks)) {
    if (!validAdaptiveGid(gid) || !state || typeof state !== 'object') continue;
    if (!Number.isFinite(Number(state.ceilingConnections)) || !Number.isFinite(Number(state.currentConnections))) continue;
    clean[gid] = state;
  }
  return clean;
}

async function syncAdaptiveAlarm(tasks) {
  if (!chrome.alarms) return;
  try {
    if (tasks && Object.keys(tasks).length > 0) {
      const existing = await chrome.alarms.get(ADAPTIVE_ALARM_NAME);
      if (existing?.periodInMinutes === ADAPTIVE_ALARM_PERIOD_MINUTES) return;
      await chrome.alarms.create(ADAPTIVE_ALARM_NAME, {
        delayInMinutes: ADAPTIVE_ALARM_PERIOD_MINUTES,
        periodInMinutes: ADAPTIVE_ALARM_PERIOD_MINUTES
      });
    } else {
      await chrome.alarms.clear(ADAPTIVE_ALARM_NAME);
    }
  } catch {
    // The next service-worker startup also reconciles the persisted task map.
  }
}

async function writeAdaptiveTasks(tasks) {
  await chrome.storage.local.set({ [ADAPTIVE_TASKS_KEY]: tasks });
  await syncAdaptiveAlarm(tasks);
}

async function registerAdaptiveTask(gid, suppliedSettings = null) {
  const settings = suppliedSettings || await loadSettings();
  if (!settings.adaptiveConnections || !validAdaptiveGid(gid)) return false;
  const state = createAdaptiveState({
    ceilingSplit: settings.split,
    ceilingMax: settings.maxConnectionPerServer,
    now: Date.now()
  });
  if (state.ceilingConnections <= 1) return false;
  return withAdaptiveLock(async () => {
    const tasks = await readAdaptiveTasks();
    if (!tasks[gid]) tasks[gid] = state;
    await writeAdaptiveTasks(tasks);
    return true;
  });
}

async function readAdaptiveOptions(client, gid) {
  const options = await client.getOption(gid);
  const split = Number(options?.split);
  const max = Number(options?.['max-connection-per-server']);
  if (!Number.isInteger(split) || !Number.isInteger(max) || split < 1 || split > 16 || max < 1 || max > 16) {
    throw new Error('Invalid adaptive connection options');
  }
  return { split, max };
}

async function applyAdaptiveConnections(client, gid, connections) {
  await client.changeOption(gid, {
    split: connections,
    'max-connection-per-server': connections
  });
  const { split, max } = await readAdaptiveOptions(client, gid);
  if (split !== connections || max !== connections) {
    throw new Error('aria2 did not apply the requested adaptive connection count');
  }
}

async function runAdaptiveControllerOnce({ forceProbe = false } = {}) {
  return withAdaptiveLock(async () => {
    const settings = await loadSettings();
    const tasks = await readAdaptiveTasks();
    if (Object.keys(tasks).length === 0) {
      await syncAdaptiveAlarm(tasks);
      return { tracked: 0, changed: 0 };
    }
    if (!settings.rpcSecret) return { tracked: Object.keys(tasks).length, changed: 0, offline: true };

    const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
    const next = {};
    let changed = 0;
    for (const [gid, state] of Object.entries(tasks)) {
      let task;
      try {
        task = await client.tellStatus(gid);
      } catch (error) {
        if (!isAria2GoneError(error)) next[gid] = state;
        continue;
      }
      if (!task || ['complete', 'error', 'removed'].includes(task.status)) continue;
      const now = Date.now();

      if (!settings.adaptiveConnections) {
        if (['active', 'waiting', 'paused'].includes(task.status)) {
          try {
            await client.changeOption(gid, {
              split: state.ceilingSplit,
              'max-connection-per-server': state.ceilingMax
            });
            changed += 1;
          } catch {
            next[gid] = state;
          }
        }
        continue;
      }

      if (task.status !== 'active') {
        next[gid] = {
          ...state,
          lastSampleAt: now,
          lastCompletedLength: Number(task.completedLength) || 0,
          probe: null,
          bestSpeed: 0,
          lowSpeedWindows: 0,
          nextProbeAt: now + 30000
        };
        continue;
      }

      // The worker may have died or the RPC acknowledgement may have been lost
      // after aria2 applied an option. Never probe using an unverified baseline.
      let configured;
      try {
        configured = await readAdaptiveOptions(client, gid);
        const safe = Math.max(1, Math.min(configured.split, configured.max, state.ceilingConnections));
        if (configured.split !== safe || configured.max !== safe) {
          await applyAdaptiveConnections(client, gid, safe);
          changed += 1;
          configured = { split: safe, max: safe };
        }
      } catch {
        next[gid] = state;
        continue;
      }
      if (configured.split !== state.currentConnections) {
        next[gid] = {
          ...state,
          currentConnections: configured.split,
          lastSampleAt: now,
          lastCompletedLength: Number(task.completedLength) || 0,
          lastSpeed: 0,
          bestSpeed: 0,
          probe: null,
          lowSpeedWindows: 0,
          nextProbeAt: now + 60000
        };
        continue;
      }

      const decision = stepAdaptiveState(state, task, {
        now,
        minSplitBytes: parseSizeBytes(settings.minSplitSize),
        forceProbe
      });
      let nextState = decision.state;
      if (decision.action?.type === 'change') {
        try {
          await applyAdaptiveConnections(client, gid, decision.action.connections);
          changed += 1;
        } catch {
          nextState = {
            ...state,
            lastSampleAt: now,
            lastCompletedLength: Number(task.completedLength) || 0,
            probe: null,
            nextProbeAt: now + 120000,
            lowSpeedWindows: 0
          };
        }
      }
      next[gid] = nextState;
    }

    await writeAdaptiveTasks(next);
    return { tracked: Object.keys(next).length, changed };
  });
}

function runAdaptiveController(options = {}) {
  if (!adaptivePromise) {
    adaptivePromise = runAdaptiveControllerOnce(options).finally(() => {
      adaptivePromise = null;
    });
  }
  return adaptivePromise;
}

async function syncAdaptiveAlarmFromCurrent() {
  await syncAdaptiveAlarm(await readAdaptiveTasks());
}

async function ensureHistoryAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  try {
    const existing = await chrome.alarms.get(HISTORY_ALARM_NAME);
    if (existing) return;
    const created = chrome.alarms.create(HISTORY_ALARM_NAME, {
      delayInMinutes: HISTORY_SYNC_PERIOD_MINUTES,
      periodInMinutes: HISTORY_SYNC_PERIOD_MINUTES
    });
    await Promise.resolve(created).catch(() => {});
  } catch {
    // The next background start or popup sync request retries scheduling.
  }
}

function ensureHistoryWatcher(settings) {
  if (!historyEventsEnabled()) return;
  ensureHistorySocket({
    rpcUrl: settings.rpcUrl,
    onNotification: handleHistoryNotification
  }).catch(() => {});
}

async function refreshSessionSnapshot(client) {
  try {
    return await refreshSessionSnapshotIfIdle({ client });
  } catch {
    // Session-snapshot cleanup is best effort and must never break history
    // persistence or download state. The next alarm/notification retries it.
    return { ok: false, refreshed: false, skipped: true, reason: 'rpc-error' };
  }
}

const TERMINAL_NOTIFICATION_METHODS = new Set([
  'aria2.onDownloadComplete',
  'aria2.onDownloadError',
  'aria2.onDownloadStop'
]);

async function handleHistoryNotification({ method, gid }) {
  if (!gid) return;
  const settings = await loadSettings();
  if (!settings.rpcSecret) return;
  const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
  // start/stop notifications also register/update the task instance; terminal
  // notifications pass through tellStatus before history is written.
  await syncTaskHistory({ client, repository: historyRepository, gid });
  if (TERMINAL_NOTIFICATION_METHODS.has(method)) {
    await refreshSessionSnapshot(client);
  }
}

async function resolvePendingHistoryClear(client, settings) {
  const serverFingerprint = await serverFingerprintForRpcUrl(settings.rpcUrl);
  if (!serverFingerprint) throw new Error('无法为当前 aria2 服务端生成稳定的服务端标识。');
  // RPC was offline when the user cleared history. Do not import any stopped
  // results that already exist at the first successful reconnect: they may be
  // exactly the old results the user cleared. This is an explicit, safe
  // degradation; completions that happened while offline are not retained.
  const stopped = await listStoppedTasks(client);
  await historyRepository.suppressTasks(stopped, { serverFingerprint });
  let removalFailed = false;
  for (const task of stopped) {
    if (!historyIsTerminal(task)) continue;
    try {
      await client.removeDownloadResult(task.gid);
    } catch (error) {
      if (!isAria2GoneError(error)) removalFailed = true;
    }
  }
  if (removalFailed) {
    return {
      ok: false,
      pendingClear: true,
      suppressedStopped: stopped.length,
      error: 'aria2 stopped results could not all be removed; pending clear retained.'
    };
  }
  await historyRepository.setPendingClear(false);
  return { ok: true, pendingClear: false, suppressedStopped: stopped.length };
}

async function syncDownloadHistoryNow() {
  const settings = await loadSettings();
  if (!settings.rpcSecret) return { ok: false, skipped: true, reason: 'no-secret' };
  const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
  const state = await historyRepository.read();
  if (state.error) throw new Error(state.error);
  if (state.pendingClear) {
    const pendingResult = await resolvePendingHistoryClear(client, settings);
    ensureHistoryWatcher(settings);
    await refreshSessionSnapshot(client);
    return pendingResult;
  }

  const serverFingerprint = await serverFingerprintForRpcUrl(settings.rpcUrl);
  if (!serverFingerprint) throw new Error('无法为当前 aria2 服务端生成稳定的服务端标识。');
  const [active, waiting] = await Promise.all([
    client.tellActive(),
    client.tellWaiting(0, 200)
  ]);
  await historyRepository.observeActiveTasks([...active, ...waiting], { serverFingerprint });
  const result = await syncStoppedHistory({ client, repository: historyRepository });
  // Both live terminal notifications and the periodic backfill attempt this
  // idempotent refresh. It is a no-op while any unfinished task exists.
  await refreshSessionSnapshot(client);
  const usage = await historyRepository.getUsage().catch(() => null);
  ensureHistoryWatcher(settings);
  return { ok: true, ...result, usage };
}

function enqueueHistoryWork(task) {
  const run = historySyncQueue.then(task, task);
  historySyncQueue = run.then(() => {}, () => {});
  return run;
}

function syncDownloadHistory() {
  return enqueueHistoryWork(syncDownloadHistoryNow);
}

async function removeStoppedResultForRecord(record) {
  if (!record) return false;
  const settings = await loadSettings();
  if (!settings.rpcSecret) return false;
  const serverFingerprint = await serverFingerprintForRpcUrl(settings.rpcUrl);
  if (!serverFingerprint || serverFingerprint !== record.serverFingerprint) return false;
  const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
  let task;
  try {
    task = await client.tellStatus(record.gid);
  } catch {
    return false;
  }
  if (!historyIsTerminal(task)) return false;
  const state = await historyRepository.read();
  const current = state.instances?.[`${serverFingerprint}|${record.gid}`];
  if (current?.instanceId && record.instanceId && current.instanceId !== record.instanceId) return false;
  const candidate = await historyRecordFromTask(task, {
    serverFingerprint,
    now: Date.now()
  });
  if (!candidate || candidate.urlFingerprint !== record.urlFingerprint ||
      candidate.totalLength !== record.totalLength ||
      candidate.fileName !== record.fileName) {
    return false;
  }
  try {
    await client.removeDownloadResult(record.gid);
    return true;
  } catch {
    return false;
  }
}

async function deleteHistoryRecord({ id = null, gid = null } = {}) {
  const settings = await loadSettings();
  let record = null;
  if (id) {
    const result = await historyRepository.deleteRecord(id);
    record = result.record;
  }
  if (record) {
    const rpcResultRemoved = await removeStoppedResultForRecord(record).catch(() => false);
    return { ok: true, removed: true, rpcResultRemoved };
  }
  // A live stopped result may not have reached storage yet. Suppress it before
  // removing only its aria2 result; never touch active/waiting tasks or files.
  if (gid && settings.rpcSecret) {
    const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
    let task;
    try {
      task = await client.tellStatus(gid);
    } catch {
      return { ok: true, removed: false };
    }
    if (!historyIsTerminal(task)) return { ok: false, removed: false, error: '任务尚未结束，不能作为历史记录删除。' };
    const serverFingerprint = await serverFingerprintForRpcUrl(settings.rpcUrl);
    if (serverFingerprint) {
      await historyRepository.suppressTasks([task], { serverFingerprint });
    }
    try {
      await client.removeDownloadResult(gid);
    } catch {
      // The local tombstone still prevents this GID from being re-imported.
    }
    return { ok: true, removed: true };
  }
  return { ok: true, removed: false };
}

async function clearDownloadHistoryNow() {
  const settings = await loadSettings();
  let serverFingerprint = '';
  let initial;
  try {
    serverFingerprint = await serverFingerprintForRpcUrl(settings.rpcUrl);
    // Persist the clear barrier before touching aria2. If this write fails,
    // do not claim success and do not start RPC cleanup where local and
    // remote state could diverge.
    initial = await historyRepository.clearRecords({
      tasks: [],
      serverFingerprint,
      pendingClear: true
    });
  } catch (error) {
    throw new Error(`无法保存清空历史状态，未执行 aria2 清理：${redactError(error)}`);
  }
  const removed = initial.removedRecords.length;
  const pending = (message) => ({
    ok: true,
    removed,
    pendingClear: true,
    pendingClearMessage: message
  });
  const offlineMessage = '历史已清空；aria2 当前离线，重新连接后将跳过旧的已停止记录；离线期间完成的下载历史可能不会保留。';
  const retryMessage = '历史已清空；aria2 旧停止结果的清理尚未完成，稍后将重试。清理完成前不会回填旧历史；清理期间完成的下载历史可能不会保留。';

  if (!settings.rpcSecret || !serverFingerprint) return pending(offlineMessage);

  const client = new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret });
  let stopped;
  try {
    stopped = await listStoppedTasks(client);
  } catch {
    return pending(offlineMessage);
  }
  try {
    await historyRepository.suppressTasks(stopped, { serverFingerprint });
  } catch {
    // pendingClear was already persisted by clearRecords; keep it and let
    // the next sync retry instead of pretending remote cleanup completed.
    return pending(retryMessage);
  }
  let removalFailed = false;
  for (const task of stopped) {
    if (!historyIsTerminal(task)) continue;
    try {
      await client.removeDownloadResult(task.gid);
    } catch (error) {
      if (!isAria2GoneError(error)) removalFailed = true;
    }
  }
  if (removalFailed) return pending(retryMessage);
  try {
    await historyRepository.setPendingClear(false);
  } catch {
    // The old results may already be gone, but the flag could not be
    // persisted as false. Retaining pendingClear is the safe state.
    return pending(retryMessage);
  }
  return { ok: true, removed, pendingClear: false, pendingClearMessage: '' };
}

function clearDownloadHistory() {
  return enqueueHistoryWork(clearDownloadHistoryNow);
}

async function initializeHistory() {
  await ensureHistoryAlarm().catch(() => {});
  await historyRepository.initialize().catch(() => {});
  await syncDownloadHistory().catch(() => {});
}

function syncMonitorAlarm(pending) {
  if (!chrome.alarms) return;
  const hasPending = Boolean(pending && Object.keys(pending).length > 0);
  try {
    if (hasPending && !monitorAlarmScheduled) {
      const created = chrome.alarms.create(ALARM_NAME, {
        delayInMinutes: ALARM_PERIOD_MINUTES,
        periodInMinutes: ALARM_PERIOD_MINUTES
      });
      created?.catch?.(() => {});
      monitorAlarmScheduled = true;
    } else if (!hasPending) {
      const cleared = chrome.alarms.clear(ALARM_NAME);
      cleared?.catch?.(() => {});
      monitorAlarmScheduled = false;
    }
  } catch {
    // Alarm scheduling is best effort in tests and restricted environments.
  }
}

async function storeLastAction(value) {
  const next = sanitizeStatusRecord(value);
  try {
    await chrome.storage.local.set({ lastAction: next });
  } catch {
    // Status bookkeeping must not turn a successful submission into a failure.
  }
}

async function submitUrl(url, extraOptions = {}) {
  const settings = await loadSettings();
  if (!settings.rpcSecret) {
    flashBadge('!', '#dc2626', 6000);
    return { ok: false, error: '尚未配置 RPC Secret' };
  }
  const client = new Aria2Client({
    rpcUrl: settings.rpcUrl,
    rpcSecret: settings.rpcSecret
  });
  const displayUrl = redactUrl(url);
  try {
    let resolved;
    try {
      const rules = await loadSiteAuthRules();
      resolved = await resolveAuthorizedDownload(url, { rules, checkContentDisposition: true });
    } catch (error) {
      resolved = {
        ok: false,
        reason: 'internal-error',
        browserFallback: true,
        message: `程序内部错误（站点授权解析）：${redactError(error, '未知错误')}。未提交 aria2；可使用浏览器原生下载。`
      };
    }
    if (!resolved?.ok) {
      const message = redactText(resolved?.message || '站点需要登录授权；未提交 aria2。');
      flashBadge('!', '#dc2626', 8000);
      const cdnFields = resolved?.cdnOrigin
        ? { cdnOrigin: resolved.cdnOrigin, cdnHost: resolved.cdnHost || '' }
        : {};
      await storeLastAction({
        ok: false,
        displayUrl,
        error: message,
        reason: resolved?.reason || 'auth-required',
        browserFallback: resolved?.browserFallback !== false,
        ...cdnFields,
        at: Date.now(),
        source: 'context-menu'
      });
      return {
        ok: false,
        error: message,
        reason: resolved?.reason || 'auth-required',
        browserFallback: resolved?.browserFallback !== false,
        ...cdnFields
      };
    }

    const targetUrl = resolved.url || url;
    const existing = await client.findByUrl(targetUrl) ||
      (targetUrl !== url ? await client.findByUrl(url) : null);
    if (existing) {
      flashBadge('=', '#0f766e');
      await storeLastAction({
        ok: true,
        duplicate: true,
        displayUrl,
        gid: existing.gid,
        at: Date.now(),
        source: 'context-menu'
      });
      return { ok: true, duplicate: true, gid: existing.gid };
    }
    const gid = await client.addUri(
      [targetUrl],
      withDecodedUrlFileName(
        targetUrl,
        downloadOptions(settings, { ...extraOptions, ...(resolved.options || {}) }),
        { contentDisposition: resolved.contentDisposition || '' }
      )
    );
    await registerAdaptiveTask(gid, settings).catch(() => false);
    await markSubmitted([url, targetUrl]).catch(() => {});
    flashBadge('↓', '#2563eb');
    await storeLastAction({
      ok: true,
      displayUrl,
      gid,
      at: Date.now(),
      source: 'context-menu',
      ...(resolved.mode && resolved.mode !== 'public' ? { authMode: resolved.mode } : {})
    });
    return { ok: true, gid };
  } catch (error) {
    flashBadge('!', '#dc2626', 7000);
    const message = redactError(error);
    await storeLastAction({
      ok: false,
      displayUrl,
      error: message,
      at: Date.now(),
      source: 'context-menu'
    });
    return { ok: false, error: message };
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureMenus().catch(() => {});
  recoverPendingInterceptions().catch(() => {});
  runAdaptiveController().catch(() => {});
  initializeHistory().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  ensureMenus().catch(() => {});
  recoverPendingInterceptions().catch(() => {});
  runAdaptiveController().catch(() => {});
  initializeHistory().catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === BROWSER_FALLBACK_MENU_ID) {
    const url = info.linkUrl || info.srcUrl || info.pageUrl;
    if (!isHttpUrl(url)) {
      flashBadge('!', '#dc2626', 5000);
      return;
    }
    openBrowserFallback(url).catch(() => {});
    return;
  }
  if (info.menuItemId !== MENU_ID) return;
  const url = info.linkUrl || info.srcUrl || info.pageUrl;
  if (!isHttpUrl(url)) {
    flashBadge('!', '#dc2626', 5000);
    return;
  }
  const extra = {};
  if (info.pageUrl && isHttpUrl(info.pageUrl)) extra.referer = info.pageUrl;
  submitUrl(url, extra).catch(() => {});
});

async function hasDownloadsPermission() {
  try {
    return await chrome.permissions.contains({ permissions: ['downloads'] });
  } catch {
    return false;
  }
}

async function ensureDownloadsListener() {
  if (downloadsListenerReady || !chrome.downloads?.onCreated) return;
  if (!(await hasDownloadsPermission())) return;
  chrome.downloads.onCreated.addListener((item) => {
    handleBrowserDownload(item).catch(() => {});
  });
  if (chrome.downloads.onChanged) {
    chrome.downloads.onChanged.addListener((delta) => {
      handleDownloadChanged(delta).catch(() => {});
    });
  }
  downloadsListenerReady = true;
}

function withPendingLock(task) {
  const run = pendingQueue.then(task, task);
  pendingQueue = run.then(() => {}, () => {});
  return run;
}

async function readPendingRaw() {
  return (await chrome.storage.local.get({ [PENDING_KEY]: {} }))[PENDING_KEY] || {};
}

async function writePendingRaw(pending) {
  await chrome.storage.local.set({ [PENDING_KEY]: pending });
  syncMonitorAlarm(pending);
  try {
    // Session storage is a cache only. Local storage is authoritative.
    await chrome.storage.session.set({ [PENDING_CACHE_KEY]: pending });
  } catch {
    // The cache is optional.
  }
}

function sanitizePendingMap(pending) {
  let changed = false;
  for (const [id, entry] of Object.entries(pending)) {
    if (!entry || typeof entry !== 'object') {
      delete pending[id];
      changed = true;
      continue;
    }
    const next = sanitizePendingEntry(entry);
    if (JSON.stringify(next) !== JSON.stringify(entry)) {
      pending[id] = next;
      changed = true;
    }
  }
  return changed;
}

async function migrateLegacyPending() {
  const local = await chrome.storage.local.get({ [PENDING_KEY]: {} });
  const pending = local[PENDING_KEY] || {};
  const session = await chrome.storage.session.get({ [LEGACY_PENDING_KEY]: {} });
  const legacy = session[LEGACY_PENDING_KEY] || {};
  let changed = false;
  for (const [id, entry] of Object.entries(legacy)) {
    if (!entry || typeof entry !== 'object' || pending[id]) continue;
    pending[id] = sanitizePendingEntry(entry);
    changed = true;
  }
  if (changed || Object.keys(legacy).length > 0) {
    sanitizePendingMap(pending);
    await writePendingRaw(pending);
    try {
      await chrome.storage.session.set({ [LEGACY_PENDING_KEY]: {} });
    } catch {
      // Legacy cache cleanup is best effort.
    }
  } else {
    syncMonitorAlarm(pending);
  }
  return pending;
}

async function entries() {
  return withPendingLock(async () => {
    const pending = await readPendingRaw();
    if (sanitizePendingMap(pending)) await writePendingRaw(pending);
    else syncMonitorAlarm(pending);
    return pending;
  });
}

async function setPending(id, patch) {
  return withPendingLock(async () => {
    const pending = await readPendingRaw();
    sanitizePendingMap(pending);
    pending[id] = sanitizePendingEntry({ ...(pending[id] || {}), ...patch });
    await writePendingRaw(pending);
  });
}

async function clearPending(id) {
  const timer = thresholdTimers.get(id);
  if (timer) { clearTimeout(timer); thresholdTimers.delete(id); }
  return withPendingLock(async () => {
    const pending = await readPendingRaw();
    sanitizePendingMap(pending);
    delete pending[id];
    await writePendingRaw(pending);
  });
}

async function syncMonitorAlarmFromCurrent() {
  syncMonitorAlarm(await readPendingRaw());
}

const pendingStore = { entries, set: setPending, clear: clearPending };

async function recordAutoStatus(status) {
  const next = sanitizeStatusRecord(status);
  try {
    await chrome.storage.local.set({ lastAutoIntercept: next });
  } catch {
    // Status display is non-critical.
  }
}

const downloadsAdapter = {
  get: async (id) => (await chrome.downloads.search({ id }))[0] || null,
  search: (query) => chrome.downloads.search(query),
  pause: (id) => chrome.downloads.pause(id),
  resume: (id) => chrome.downloads.resume(id),
  cancel: (id) => chrome.downloads.cancel(id),
  erase: (id) => chrome.downloads.erase({ id })
};

async function handleDownloadChanged(delta) {
  if (!delta || !Number.isInteger(Number(delta.id))) return;
  const pending = await readPendingRaw();
  if (!pending[delta.id]) return;
  await recoverPendingInterceptions();
}

function scheduleThresholdPoll(downloadId) {
  if (thresholdTimers.has(downloadId)) return;
  const timer = setTimeout(async () => {
    thresholdTimers.delete(downloadId);
    if (inFlight.has(downloadId)) {
      // Another event/recovery path is handling this download; keep the poll alive.
      scheduleThresholdPoll(downloadId);
      return;
    }
    inFlight.add(downloadId);
    try {
      const settings = await loadSettings();
      await continueThresholdWait(downloadId, settings);
    } catch {
      // The persisted waiting state remains for alarm/onChanged recovery.
    } finally {
      inFlight.delete(downloadId);
    }
  }, THRESHOLD_POLL_MS);
  thresholdTimers.set(downloadId, timer);
}

async function restoreBrowserBeforeSubmission(downloadId, displayUrl, reason) {
  let item = await downloadsAdapter.get(downloadId).catch(() => null);
  if (item?.state === 'complete' || (item?.state === 'in_progress' && item.paused !== true)) {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, error: redactError(reason), at: Date.now(), source: 'auto-intercept' });
    return;
  }
  await downloadsAdapter.resume(downloadId).catch(() => {});
  item = await downloadsAdapter.get(downloadId).catch(() => null);
  if (item?.state === 'complete' || (item?.state === 'in_progress' && item.paused !== true)) {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, error: redactError(reason), at: Date.now(), source: 'auto-intercept' });
    return;
  }
  await pendingStore.set(downloadId, {
    stage: 'restore-failed',
    lastBrowserError: redactError(reason),
    lastCanResume: item?.canResume === true
  });
  await recordAutoStatus({
    ok: false,
    displayUrl,
    error: `无法确认浏览器下载已恢复，已保留恢复状态：${redactError(reason)}`,
    at: Date.now(),
    source: 'auto-intercept'
  });
}

async function continueThresholdWait(downloadId, settings) {
  const all = await pendingStore.entries();
  const entry = all[downloadId];
  if (!entry || entry.stage !== WAITING_STAGE) return;
  const item = await downloadsAdapter.get(downloadId).catch(() => null);
  const displayUrl = entry.displayUrl || '[已隐藏 URL]';
  if (!item) {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, at: Date.now(), source: 'auto-intercept', error: '浏览器下载记录已消失，未接管' });
    return;
  }
  if (item.state === 'complete') {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: true, skipped: true, reason: 'browser-complete-before-threshold', displayUrl, at: Date.now(), source: 'auto-intercept' });
    return;
  }
  if (item.state !== 'in_progress') {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, error: `浏览器下载已中断（${item.state}），未接管`, at: Date.now(), source: 'auto-intercept' });
    return;
  }
  if (!settings.autoIntercept) {
    await pendingStore.clear(downloadId);
    return;
  }
  const bytes = Number(item.bytesReceived) || 0;
  const startedAt = Number(entry.startedAt || entry.ts || Date.now());
  if (bytes < settings.autoInterceptThresholdBytes) {
    if (Date.now() - startedAt < settings.autoInterceptWaitMs) {
      scheduleThresholdPoll(downloadId);
      return;
    }
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: true, skipped: true, reason: 'threshold-timeout', displayUrl, at: Date.now(), source: 'auto-intercept', bytesReceived: bytes });
    return;
  }
  if (!item.url || !isHttpUrl(item.url)) {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, error: '无法从 DownloadItem 取得可用的原始 URL，未接管', at: Date.now(), source: 'auto-intercept' });
    return;
  }
  if (!settings.rpcSecret) {
    await pendingStore.clear(downloadId);
    await recordAutoStatus({ ok: false, displayUrl, error: '未配置 RPC Secret，未接管', at: Date.now(), source: 'auto-intercept' });
    return;
  }
  let resolved;
  try {
    const rules = await loadSiteAuthRules();
    resolved = await resolveAuthorizedDownload(item.url, { rules, checkContentDisposition: true });
  } catch (error) {
    resolved = {
      ok: false,
      reason: 'internal-error',
      browserFallback: true,
      message: `程序内部错误（站点授权解析）：${redactError(error, '未知错误')}。未提交 aria2。`
    };
  }
  if (!resolved?.ok) {
    // Do not pause or submit when authorization cannot be resolved safely;
    // the browser's own authenticated download continues untouched.
    await pendingStore.clear(downloadId);
    await recordAutoStatus({
      ok: true,
      skipped: true,
      browserFallback: true,
      reason: resolved?.reason || 'auth-required',
      ...(resolved?.cdnOrigin ? { cdnOrigin: resolved.cdnOrigin, cdnHost: resolved.cdnHost || '' } : {}),
      warning: redactText(`未接管，已保留浏览器原生下载：${resolved?.message || '站点需要登录授权。'}`),
      displayUrl,
      at: Date.now(),
      source: 'auto-intercept'
    });
    flashBadge('=', '#0f766e');
    return;
  }
  const targetUrl = resolved.url || item.url;
  try {
    if (!item.paused) await downloadsAdapter.pause(downloadId);
    const paused = await downloadsAdapter.get(downloadId);
    if (!paused) {
      await restoreBrowserBeforeSubmission(downloadId, displayUrl, '暂停后无法读取浏览器下载状态，未提交 aria2');
      return;
    }
    if (paused.state === 'complete') {
      await pendingStore.clear(downloadId);
      await recordAutoStatus({ ok: true, skipped: true, reason: 'browser-complete-before-pause', displayUrl, at: Date.now(), source: 'auto-intercept' });
      return;
    }
    if (paused.state !== 'in_progress' || paused.paused !== true || (Number(paused.bytesReceived) || 0) < settings.autoInterceptThresholdBytes) {
      await restoreBrowserBeforeSubmission(downloadId, displayUrl, '暂停后状态或 bytesReceived 未确认，未提交 aria2');
      return;
    }
    if (paused.canResume === false) {
      await restoreBrowserBeforeSubmission(downloadId, displayUrl, '浏览器下载暂停后 canResume=false，未提交 aria2');
      return;
    }
    const currentSettings = await loadSettings();
    if (!currentSettings.autoIntercept || !currentSettings.rpcSecret) {
      await restoreBrowserBeforeSubmission(downloadId, displayUrl, '自动接管已关闭或 RPC Secret 不可用，未提交 aria2');
      return;
    }
    const client = new Aria2Client({ rpcUrl: currentSettings.rpcUrl, rpcSecret: currentSettings.rpcSecret });
    const result = await interceptDownload({
      downloadId,
      url: targetUrl,
      client,
      options: { ...autoInterceptDownloadOptions(currentSettings), ...(resolved.options || {}) },
      contentDisposition: resolved.contentDisposition || '',
      downloads: downloadsAdapter,
      pending: pendingStore,
      markSubmitted,
      recordStatus: recordAutoStatus,
      verificationAdapters: currentSettings.autoInterceptExpectedSha256
        ? { expectedSha256: currentSettings.autoInterceptExpectedSha256 }
        : {}
    });
    if (result.gid) await registerAdaptiveTask(result.gid, currentSettings).catch(() => false);
    if (result.gid && targetUrl !== item.url) await markSubmitted([item.url]).catch(() => {});
    if (result.outcome === 'intercepted' || result.outcome === 'monitoring' || result.outcome === 'retiring' || result.outcome === 'browser-recovering') {
      flashBadge('↓', '#2563eb');
    } else if (result.outcome === 'failed') {
      flashBadge('!', '#dc2626', 7000);
    } else if (result.outcome === 'browser-complete') {
      flashBadge('=', '#0f766e');
    }
  } catch (error) {
    await restoreBrowserBeforeSubmission(downloadId, displayUrl, error);
  }
}

async function handleBrowserDownload(item) {
  if (!item || inFlight.has(item.id)) return;
  if (!isHttpUrl(item.url)) return;
  if (item.byExtensionId === chrome.runtime.id) return;
  if (item.state !== 'in_progress') return;

  inFlight.add(item.id);
  try {
    const settings = await loadSettings();
    if (!settings.autoIntercept) return;
    if (!(await hasDownloadsPermission())) return;
    if (await wasRecentlySubmitted(item.url)) return;
    const displayUrl = redactUrl(item.url);
    const urlHash = await urlFingerprint(item.url);
    const now = Date.now();
    await pendingStore.set(item.id, {
      stage: WAITING_STAGE,
      displayUrl,
      urlHash,
      gid: null,
      ts: now,
      startedAt: now
    });
    await recordAutoStatus({ ok: true, waiting: true, displayUrl, at: now, source: 'auto-intercept' });
    await continueThresholdWait(item.id, settings);
  } catch (error) {
    flashBadge('!', '#dc2626', 7000);
    await recordAutoStatus({
      ok: false,
      displayUrl: redactUrl(item.url),
      error: redactError(error),
      at: Date.now(),
      source: 'auto-intercept'
    });
  } finally {
    inFlight.delete(item.id);
  }
}

async function sanitizeStoredPrivacy() {
  const keys = ['lastAction', 'lastAutoIntercept'];
  const stored = await chrome.storage.local.get(keys);
  const patch = {};
  let localChanged = false;
  for (const key of keys) {
    const value = stored[key];
    if (!value || typeof value !== 'object') continue;
    const next = sanitizeStatusRecord(value);
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      patch[key] = next;
      localChanged = true;
    }
  }
  if (localChanged) await chrome.storage.local.set(patch);

  const localPending = await chrome.storage.local.get({ [PENDING_KEY]: {} });
  const pending = localPending[PENDING_KEY] || {};
  if (sanitizePendingMap(pending)) await writePendingRaw(pending);

  const cache = await chrome.storage.session.get({ [PENDING_CACHE_KEY]: {} });
  const cached = cache[PENDING_CACHE_KEY] || {};
  if (sanitizePendingMap(cached)) {
    try {
      await chrome.storage.session.set({ [PENDING_CACHE_KEY]: cached });
    } catch {
      // Optional cache.
    }
  }

  const session = await chrome.storage.session.get({ submittedUrls: {} });
  const submitted = session.submittedUrls || {};
  const filtered = {};
  let sessionChanged = false;
  for (const [key, value] of Object.entries(submitted)) {
    if (isUrlFingerprint(key)) filtered[key] = value;
    else sessionChanged = true;
  }
  if (sessionChanged) await chrome.storage.session.set({ submittedUrls: filtered });

  await migrateLegacyPending();
}

async function recoverPendingInterceptionsOnce() {
  if (!(await hasDownloadsPermission())) return;
  await sanitizeStoredPrivacy().catch(() => {});
  const pending = await pendingStore.entries();
  const activeIds = new Set(inFlight);
  const waitingIds = [];
  const recoveryIds = [];
  for (const key of Object.keys(pending)) {
    const id = Number(key);
    if (!Number.isInteger(id) || activeIds.has(id)) continue;
    inFlight.add(id);
    if (pending[key]?.stage === WAITING_STAGE) waitingIds.push(id);
    else recoveryIds.push(id);
  }
  try {
    const settings = await loadSettings();
    for (const id of waitingIds) {
      await continueThresholdWait(id, settings).catch(async (error) => {
        const entry = (await pendingStore.entries())[id];
        if (entry) await pendingStore.clear(id);
        await recordAutoStatus({
          ok: false,
          displayUrl: entry?.displayUrl || '[已隐藏 URL]',
          error: redactError(error),
          at: Date.now(),
          source: 'recovery'
        });
      });
    }
    const client = settings.rpcSecret
      ? new Aria2Client({ rpcUrl: settings.rpcUrl, rpcSecret: settings.rpcSecret })
      : null;
    await recoverInterceptions({
      client,
      downloads: downloadsAdapter,
      pending: pendingStore,
      recordStatus: recordAutoStatus,
      skipIds: new Set([...inFlight].filter((id) => !recoveryIds.includes(id)))
    });
  } finally {
    for (const id of [...waitingIds, ...recoveryIds]) inFlight.delete(id);
    await syncMonitorAlarmFromCurrent().catch(() => {});
  }
}

function recoverPendingInterceptions() {
  if (!recoveryPromise) {
    recoveryPromise = recoverPendingInterceptionsOnce().finally(() => {
      recoveryPromise = null;
    });
  }
  return recoveryPromise;
}

let nativeAutoConnectPromise = null;

/**
 * Background auto-connect only promotes an already authenticated local engine
 * into normal extension settings. It never starts a stopped engine and never
 * runs in manual mode, so existing manual configurations stay untouched.
 */
async function maybeAutoConnectFromNative({ force = false } = {}) {
  if (!chrome.runtime?.sendNativeMessage) return { ok: false, skipped: true, reason: 'unsupported' };
  if (nativeAutoConnectPromise) return nativeAutoConnectPromise;
  nativeAutoConnectPromise = (async () => {
    const current = await loadSettings();
    if (current.connectionMode === 'manual') return { ok: false, skipped: true, reason: 'manual' };
    const sessionStore = chrome.storage?.session;
    if (!force && sessionStore?.get && sessionStore?.set) {
      const stamp = await sessionStore.get({ nativeAutoConnectAt: 0 }).catch(() => ({}));
      if (Date.now() - Number(stamp?.nativeAutoConnectAt || 0) < 20000) return { ok: false, skipped: true, reason: 'throttled' };
      await sessionStore.set({ nativeAutoConnectAt: Date.now() }).catch(() => {});
    }
    const probe = await nativeProbe();
    if (!probe.ok || !probe.installed || !probe.connected || probe.compatible === false) {
      return {
        ok: false,
        state: probe.ok ? (probe.compatible === false ? 'engine_outdated' : 'not_connected') : 'not_installed'
      };
    }
    const connection = await nativeConnect();
    if (!connection.ok) {
      return { ok: false, state: connection.errorCode === 'ENGINE_OUTDATED' ? 'engine_outdated' : 'connect_failed' };
    }
    await saveSettings({ rpcUrl: connection.rpcUrl, rpcSecret: connection.rpcSecret });
    await initializeHistory().catch(() => {});
    ensureHistoryWatcher(await loadSettings());
    return { ok: true, engineVersion: connection.engineVersion || '' };
  })().finally(() => { nativeAutoConnectPromise = null; });
  return nativeAutoConnectPromise;
}

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === ALARM_NAME) recoverPendingInterceptions().catch(() => {});
    if (alarm?.name === ADAPTIVE_ALARM_NAME) runAdaptiveController().catch(() => {});
    if (alarm?.name === HISTORY_ALARM_NAME) syncDownloadHistory().catch(() => {});
  });
}

chrome.permissions.onAdded.addListener(() => {
  ensureDownloadsListener()
    .then(recoverPendingInterceptions)
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'fastdownload:native-auto-connect') {
    maybeAutoConnectFromNative({ force: true })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:register-adaptive-task') {
    registerAdaptiveTask(message.gid)
      .then((registered) => sendResponse({ ok: true, registered }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:sync-adaptive') {
    runAdaptiveController()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (chrome.runtime.getManifest?.().name === 'FastDownloadHandoffE2E' && message.type === 'fastdownload:test-adaptive-tick') {
    runAdaptiveController({ forceProbe: true })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:sync-history') {
    syncDownloadHistory()
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:delete-history') {
    deleteHistoryRecord({ id: message.id || null, gid: message.gid || null })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:clear-history') {
    clearDownloadHistory()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:ping') {
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'fastdownload:refresh-permissions') {
    ensureDownloadsListener()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:mark-submitted') {
    markSubmitted(Array.isArray(message.urls) ? message.urls : [])
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  if (message.type === 'fastdownload:recover') {
    recoverPendingInterceptions()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: redactError(error) }));
    return true;
  }
  return false;
});

ensureMenus().catch(() => {});
ensureDownloadsListener().catch(() => {});
maybeAutoConnectFromNative().catch(() => {});
sanitizeStoredPrivacy()
  .catch(() => {})
  .then(recoverPendingInterceptions)
  .then(() => runAdaptiveController())
  .catch(() => {});
initializeHistory().catch(() => {});
