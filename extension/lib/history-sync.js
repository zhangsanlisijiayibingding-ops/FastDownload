import { isAria2GoneError } from './aria2.js';
import {
  TERMINAL_HISTORY_STATUSES,
  isValidHistoryFingerprint,
  serverFingerprintForRpcUrl
} from './history.js';

export const HISTORY_ALARM_NAME = 'fastdownload-history';
export const HISTORY_SYNC_PERIOD_MINUTES = 1;
export const HISTORY_PAGE_SIZE = 100;

const NOTIFICATION_METHODS = new Set([
  'aria2.onDownloadStart',
  'aria2.onDownloadPause',
  'aria2.onDownloadStop',
  'aria2.onDownloadComplete',
  'aria2.onDownloadError'
]);

function isTerminal(task) {
  return TERMINAL_HISTORY_STATUSES.includes(String(task?.status || ''));
}

/**
 * Read all stopped results with pagination. Only stopped/terminal records are
 * requested; active and waiting tasks are never added to history by this path.
 */
export async function listStoppedTasks(client, { pageSize = HISTORY_PAGE_SIZE } = {}) {
  const stat = await client.getGlobalStat();
  const count = Math.max(0, Number(stat?.numStopped) || 0);
  if (count === 0) return [];
  const size = Math.max(1, Math.min(1000, Number(pageSize) || HISTORY_PAGE_SIZE));
  const tasks = [];
  for (let offset = 0; offset < count && tasks.length < count; offset += size) {
    const page = await client.tellStopped(offset, Math.min(size, count - offset));
    if (!Array.isArray(page) || page.length === 0) break;
    tasks.push(...page);
    if (page.length < size) break;
  }
  return tasks;
}

/**
 * Backfill terminal browser history from aria2's in-memory stopped results.
 * The repository, not this function, is the single serialized writer.
 */
export async function syncStoppedHistory({ client, repository, now = Date.now(), pageSize = HISTORY_PAGE_SIZE } = {}) {
  const serverFingerprint = await serverFingerprintForRpcUrl(client?.url);
  if (!isValidHistoryFingerprint(serverFingerprint)) {
    throw new Error('无法为当前 aria2 服务端生成稳定的服务端标识。');
  }
  const tasks = await listStoppedTasks(client, { pageSize });
  const terminalTasks = tasks.filter(isTerminal);
  // A terminal GID that disappears from the stopped snapshot is no longer the
  // current result. Marking its instance stale lets a later reused GID become
  // a new task without conflating duplicate notifications.
  await repository.noteStoppedSnapshot(terminalTasks, { serverFingerprint, now });
  if (terminalTasks.length === 0) return { fetched: tasks.length, synced: 0, skipped: 0 };
  const result = await repository.upsertTasks(terminalTasks, { serverFingerprint, now });
  return {
    fetched: tasks.length,
    synced: result.changed,
    skipped: result.skipped
  };
}

/**
 * Confirm one GID's real state before writing it. In particular,
 * aria2.onDownloadStop can mean paused, not finished; paused/active/waiting
 * tasks are deliberately not admitted to history.
 */
export async function syncTaskHistory({ client, repository, gid, now = Date.now() } = {}) {
  if (!gid) return null;
  let task;
  try {
    task = await client.tellStatus(gid);
  } catch (error) {
    if (isAria2GoneError(error)) return null;
    throw error;
  }
  const serverFingerprint = await serverFingerprintForRpcUrl(client?.url);
  if (!isValidHistoryFingerprint(serverFingerprint)) return null;
  if (!isTerminal(task)) {
    // onDownloadStart / a pause notification must register the instance
    // without writing a history record, so a later terminal event can be
    // attached to the same task lifecycle after a Service Worker restart.
    if (["active", "waiting", "paused"].includes(String(task.status || ""))) {
      await repository.observeActiveTasks([task], { serverFingerprint, now });
    }
    return null;
  }
  const result = await repository.upsertTasks([task], { serverFingerprint, now });
  return result.changed > 0 ? task : null;
}

/**
 * Refresh aria2's save-session snapshot after a download reaches a terminal
 * state, but only when no active, waiting, or paused downloads remain. The
 * guard is deliberately conservative: while any unfinished task exists the
 * session file may be required for resume, so it is never rewritten by this
 * path. Once the queue is empty, aria2.saveSession replaces a stale periodic
 * snapshot (which may still contain signed URLs from finished tasks) with an
 * empty session while leaving stopped-task history untouched.
 */
export async function refreshSessionSnapshotIfIdle({ client } = {}) {
  if (!client ||
      typeof client.getGlobalStat !== 'function' ||
      typeof client.tellActive !== 'function' ||
      typeof client.tellWaiting !== 'function' ||
      typeof client.saveSession !== 'function') {
    return { ok: false, refreshed: false, skipped: true, reason: 'unsupported-client' };
  }
  const stat = await client.getGlobalStat();
  const activeCount = Number(stat?.numActive) || 0;
  const waitingCount = Number(stat?.numWaiting) || 0;
  const pausedCount = Number(stat?.numPaused) || 0;
  if (activeCount > 0 || waitingCount > 0 || pausedCount > 0) {
    return { ok: true, refreshed: false, skipped: true, reason: 'queue-not-empty' };
  }
  const [active, waiting] = await Promise.all([
    client.tellActive(),
    client.tellWaiting(0, 1)
  ]);
  if ((Array.isArray(active) && active.length > 0) ||
      (Array.isArray(waiting) && waiting.length > 0)) {
    return { ok: true, refreshed: false, skipped: true, reason: 'queue-not-empty' };
  }
  const result = await client.saveSession();
  if (String(result ?? '').toUpperCase() !== 'OK') {
    return { ok: false, refreshed: false, skipped: false, reason: 'rpc-rejected' };
  }
  return { ok: true, refreshed: true, skipped: false, reason: 'refreshed' };
}

export function parseAria2HistoryNotification(value) {
  let message = value;
  if (typeof message === 'string') {
    try {
      message = JSON.parse(message);
    } catch {
      return null;
    }
  }
  if (!message || typeof message !== 'object' || !NOTIFICATION_METHODS.has(message.method)) return null;
  if (!Array.isArray(message.params)) return null;
  const gids = [];
  for (const item of message.params) {
    if (typeof item?.gid === 'string' && item.gid) gids.push(item.gid);
  }
  return gids.length > 0 ? { method: message.method, gids } : null;
}

function websocketUrlForRpc(rpcUrl) {
  try {
    const url = new URL(String(rpcUrl || ''));
    if (url.protocol === 'https:') url.protocol = 'wss:';
    else if (url.protocol === 'http:') url.protocol = 'ws:';
    else return '';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase())) return '';
    url.username = '';
    url.password = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

let historySocket = null;
let historySocketUrl = '';
let historySocketStarting = null;

export function closeHistorySocket() {
  const socket = historySocket;
  historySocket = null;
  historySocketUrl = '';
  historySocketStarting = null;
  if (socket) {
    try { socket.close(); } catch { /* Socket may already be closed. */ }
  }
}

/**
 * Open at most one aria2 notification WebSocket for the current Service
 * Worker. There was no existing notification connection in this project;
 * this is the single owner. If it closes, the next alarm/start reconnects,
 * while periodic stopped-task pagination remains the authoritative backfill.
 */
export function ensureHistorySocket({
  rpcUrl,
  onNotification,
  WebSocketImpl = globalThis.WebSocket,
  onOpen = null,
  onClose = null
} = {}) {
  const target = websocketUrlForRpc(rpcUrl);
  if (!target || typeof WebSocketImpl !== 'function') return Promise.resolve(false);
  if (historySocket && historySocketUrl === target &&
      (historySocket.readyState === 0 || historySocket.readyState === 1)) {
    return Promise.resolve(true);
  }
  if (historySocketStarting) return historySocketStarting;

  if (historySocket && historySocketUrl !== target) closeHistorySocket();

  let resolveStart;
  const startPromise = new Promise((resolve) => { resolveStart = resolve; });
  historySocketStarting = startPromise;
  let settled = false;
  const settle = (value) => {
    if (settled) return;
    settled = true;
    if (historySocketStarting === startPromise) historySocketStarting = null;
    resolveStart(value);
  };

  let socket;
  try {
    socket = new WebSocketImpl(target);
  } catch {
    settle(false);
    return startPromise;
  }
  historySocket = socket;
  historySocketUrl = target;

  const handleClose = () => {
    if (historySocket === socket) {
      historySocket = null;
      historySocketUrl = '';
    }
    settle(false);
    try { onClose?.({ url: target }); } catch { /* Notification hooks are best effort. */ }
  };

  socket.onopen = () => {
    settle(true);
    try { onOpen?.({ url: target }); } catch { /* Notification hooks are best effort. */ }
  };
  socket.onerror = () => {
    try { socket.close(); } catch { /* It may already be closed. */ }
    handleClose();
  };
  socket.onclose = handleClose;
  socket.onmessage = (event) => {
    const notification = parseAria2HistoryNotification(event?.data);
    if (!notification) return;
    for (const gid of notification.gids) {
      Promise.resolve()
        .then(() => onNotification?.({ method: notification.method, gid }))
        .catch(() => {});
    }
  };

  return startPromise;
}
