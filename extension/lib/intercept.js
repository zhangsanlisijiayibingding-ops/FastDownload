import { redactError, redactText, redactUrl, urlFingerprint } from './privacy.js';
import { COMPLETION_STATES, verifyTaskFiles } from './verification.js';
import { classifyAria2AuthError } from './site-auth.js';
import { withDecodedUrlFileName } from './filename.js';

export const DEFAULT_INTERCEPT_POLICY = Object.freeze({
  // Discovery window: how long to wait for the first byte before giving up and
  // returning control to the browser. Once monitoring starts, the browser copy
  // stays paused until aria2 reports a complete download.
  evidenceTimeoutMs: 20000,
  pollIntervalMs: 250,
  cleanupTimeoutMs: 5000,
  cleanupPollIntervalMs: 100,
  browserCancelAttempts: 20,
  browserCancelPollMs: 100,
  browserRecoveryAttemptsPerPass: 2,
  browserRecoveryMaxAttempts: 6,
  browserRecoveryRetryMs: 250,
  browserRecoveryMaxDelayMs: 2000,
  browserRecoveryVerifyMs: 150,
  recoveryEvidenceTimeoutMs: 5000,
  recoveryMinAgeMs: 0,
  verificationRetryMs: 60000
});

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRANSFER_STATUSES = new Set(['active', 'waiting', 'paused']);
const NO_RESUME_REASONS = new Set(['browser-complete', 'browser-resumed']);
const AUTH_FALLBACK_REASONS = new Set(['auth-required', 'auth-forbidden', 'link-expired']);

function isAuthFallbackReason(reason) {
  return AUTH_FALLBACK_REASONS.has(reason);
}

function authFallbackRecord(reason) {
  if (!isAuthFallbackReason(reason)) return {};
  return { fallbackReason: reason, warning: redactText(failureMessage(reason)) };
}

function policyWith(overrides) {
  return { ...DEFAULT_INTERCEPT_POLICY, ...(overrides || {}) };
}

/**
 * aria2 returning a GID only means the task was queued. It is not proof of a
 * usable download. Only a completed task or an active task with transferred
 * bytes is evidence that aria2 actually started.
 */
export function classifyTask(task) {
  if (!task) return { kind: 'missing' };
  const status = String(task.status || '');
  const completed = Number(task.completedLength) || 0;
  const total = Number(task.totalLength) || 0;
  if (status === 'complete') return { kind: 'evidence', status, completed, total };
  if (status === 'error' || status === 'removed') return { kind: 'failed', status, completed, total };
  if (status === 'active' && completed > 0) return { kind: 'evidence', status, completed, total };
  if (TRANSFER_STATUSES.has(status)) return { kind: 'pending', status, completed, total };
  return { kind: 'failed', status, completed, total };
}

export function isTaskComplete(task, { expectedLength = null } = {}) {
  if (!task || task.status !== 'complete') return false;
  const completed = Number(task.completedLength);
  const total = Number(task.totalLength);
  if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(total)) return false;
  if (total === 0) {
    // A zero total is only complete when the caller independently expects a
    // zero-byte representation. Unknown length is not completeness evidence.
    return expectedLength === 0 && completed === 0;
  }
  return total > 0 && completed === total;
}

/**
 * Poll aria2 and the browser until there is real transfer evidence, the task
 * fails, the browser download changes state, or the deadline expires. Every
 * decision is based on observed state rather than a fixed sleep.
 */
export async function waitForTaskEvidence(client, gid, {
  timeoutMs = DEFAULT_INTERCEPT_POLICY.evidenceTimeoutMs,
  pollIntervalMs = DEFAULT_INTERCEPT_POLICY.pollIntervalMs,
  now = Date.now,
  sleep = defaultSleep,
  checkBrowser = null
} = {}) {
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  let lastTask = null;

  while (true) {
    let task;
    try {
      task = await client.tellStatus(gid);
    } catch (error) {
      return { ok: false, reason: 'rpc-error', error, task: lastTask };
    }
    lastTask = task;
    const state = classifyTask(task);
    let browser = null;
    let browserError = null;

    if (checkBrowser) {
      try {
        browser = await checkBrowser();
      } catch (error) {
        browserError = error;
      }
      if (browser?.state === 'complete') {
        return { ok: false, reason: 'browser-complete', browser, task: lastTask };
      }
      if (browser?.state === 'in_progress' && browser.paused === false) {
        return { ok: false, reason: 'browser-resumed', browser, task: lastTask };
      }
    }

    // Verified transfer evidence outranks a missing/interrupted browser item:
    // the browser copy may already have been cancelled, in which case aria2 is
    // the only surviving copy. A user-resumed browser copy still wins above.
    if (state.kind === 'evidence') return { ok: true, task, state };
    if (state.kind === 'failed') return { ok: false, reason: 'aria2-error', task, state };
    if (state.kind === 'missing') return { ok: false, reason: 'task-missing', task };

    if (browserError) return { ok: false, reason: 'browser-query-error', error: browserError, task: lastTask };
    if (checkBrowser && !browser) return { ok: false, reason: 'browser-missing', task: lastTask };
    if (browser?.state === 'interrupted') return { ok: false, reason: 'browser-interrupted', browser, task: lastTask };
    if (browser && browser.state !== 'in_progress') {
      return { ok: false, reason: 'browser-state', browser, task: lastTask };
    }

    const remaining = deadline - now();
    if (remaining <= 0) return { ok: false, reason: 'timeout', task: lastTask };
    await sleep(Math.min(Math.max(1, Number(pollIntervalMs) || 1), remaining));
  }
}

export async function resumeBrowser(downloads, downloadId) {
  try {
    const item = await downloads.get(downloadId);
    if (item?.state === 'in_progress' && item.paused) {
      await downloads.resume(downloadId);
      return true;
    }
  } catch {
    // A download that is already gone needs no resume.
  }
  return false;
}

async function eraseBrowser(downloads, downloadId) {  try {
    await downloads.erase(downloadId);
  } catch {
    // Download-history cleanup is optional.
  }
}

/**
 * Cancel a browser copy and verify that it actually stopped. This is only used
 * after aria2 has completed, never at first-byte handoff.
 */
export async function cancelBrowserDownload(downloads, downloadId, policy = DEFAULT_INTERCEPT_POLICY) {
  try {
    await downloads.cancel(downloadId);
  } catch (error) {
    const item = await downloads.get(downloadId).catch(() => null);
    if (item && item.state === 'interrupted') {
      await eraseBrowser(downloads, downloadId);
      return;
    }
    if (!item) return;
    if (item.state === 'complete') {
      const completed = new Error('浏览器下载已完成，无法安全取消。');
      completed.code = 'BROWSER_COMPLETE';
      throw completed;
    }
    throw error;
  }

  const attempts = Math.max(1, Number(policy.browserCancelAttempts) || 1);
  for (let i = 0; i < attempts; i += 1) {
    const item = await downloads.get(downloadId);
    if (!item) return;
    if (item.state === 'interrupted') {
      await eraseBrowser(downloads, downloadId);
      return;
    }
    if (item.state === 'complete') {
      const completed = new Error('浏览器下载已完成，无法安全取消。');
      completed.code = 'BROWSER_COMPLETE';
      throw completed;
    }
    if (i < attempts - 1) await defaultSleep(Math.max(1, Number(policy.browserCancelPollMs) || 1));
  }
  const unverified = new Error('浏览器下载取消请求已发送，但未在预期时间内确认。');
  unverified.code = 'BROWSER_CANCEL_UNVERIFIED';
  throw unverified;
}

async function getBrowserItem(downloads, downloadId) {
  if (typeof downloads.search === 'function') {
    const items = await downloads.search({ id: downloadId });
    return Array.isArray(items) ? items[0] || null : null;
  }
  return downloads.get(downloadId);
}

function isUserCanceled(item) {
  return String(item?.error || '').toUpperCase() === 'USER_CANCELED';
}

function browserFailureReason(item) {
  if (!item) return 'browser-missing';
  if (isUserCanceled(item)) return 'browser-user-canceled';
  if (item.state === 'interrupted' && item.canResume !== true) return 'browser-not-resumable';
  return 'browser-interrupted';
}

/**
 * Start one browser fallback and verify that the download really left the
 * paused/interrupted state. A resolved downloads.resume() promise is only a
 * request; it is never treated as proof that the transfer restarted.
 *
 * Interrupted items with canResume=true (for example after a browser restart
 * with ERROR=CRASH) are resumable. The retry budget is persisted by the caller
 * so a permanently failing item cannot loop forever.
 */
export async function recoverBrowserWithRetries(downloads, downloadId, policy = DEFAULT_INTERCEPT_POLICY, {
  attempts = 0,
  now = Date.now,
  sleep = defaultSleep
} = {}) {
  const perPass = Math.max(1, Number(policy.browserRecoveryAttemptsPerPass) || 1);
  const maxAttempts = Math.max(1, Number(policy.browserRecoveryMaxAttempts) || 1);
  const retryMs = Math.max(1, Number(policy.browserRecoveryRetryMs) || 1);
  const maxDelayMs = Math.max(retryMs, Number(policy.browserRecoveryMaxDelayMs) || retryMs);
  const verifyMs = Math.max(0, Number(policy.browserRecoveryVerifyMs) || 0);
  let total = Math.max(0, Number(attempts) || 0);
  let item = null;
  let lastError = null;

  try {
    item = await getBrowserItem(downloads, downloadId);
  } catch (error) {
    return { ok: false, retryable: true, reason: 'browser-query-error', error, attempts: total };
  }
  if (!item) return { ok: false, retryable: false, reason: 'browser-missing', attempts: total };
  if (item.state === 'complete') return { ok: true, completed: true, item, attempts: total };
  if (item.state === 'in_progress' && item.paused === false) {
    return { ok: true, started: true, item, attempts: total };
  }

  for (let i = 0; i < perPass; i += 1) {
    if (total >= maxAttempts) {
      return { ok: false, retryable: false, reason: 'browser-recovery-exhausted', item, error: lastError, attempts: total };
    }

    try {
      item = await getBrowserItem(downloads, downloadId);
    } catch (error) {
      return { ok: false, retryable: true, reason: 'browser-query-error', error, attempts: total };
    }
    if (!item) return { ok: false, retryable: false, reason: 'browser-missing', attempts: total };
    if (item.state === 'complete') return { ok: true, completed: true, item, attempts: total };
    if (item.state === 'in_progress' && item.paused === false) {
      return { ok: true, started: true, item, attempts: total };
    }
    if (item.state === 'interrupted') {
      if (!item.canResume || isUserCanceled(item)) {
        return { ok: false, retryable: false, reason: browserFailureReason(item), item, attempts: total };
      }
    } else if (!(item.state === 'in_progress' && item.paused === true)) {
      return { ok: false, retryable: false, reason: browserFailureReason(item), item, attempts: total };
    }

    total += 1;
    try {
      await downloads.resume(downloadId);
    } catch (error) {
      lastError = error;
    }
    if (verifyMs > 0) await sleep(verifyMs);

    let after;
    try {
      after = await getBrowserItem(downloads, downloadId);
    } catch (error) {
      return { ok: false, retryable: true, reason: 'browser-query-error', error, attempts: total };
    }
    if (!after) return { ok: false, retryable: false, reason: 'browser-missing', attempts: total };
    if (after.state === 'complete') return { ok: true, completed: true, item: after, attempts: total };
    if (after.state === 'in_progress' && after.paused === false) {
      return { ok: true, started: true, item: after, attempts: total };
    }
    if (after.state === 'interrupted' && (!after.canResume || isUserCanceled(after))) {
      return { ok: false, retryable: false, reason: browserFailureReason(after), item: after, error: lastError, attempts: total };
    }
    if (after.state !== 'in_progress' && after.state !== 'interrupted') {
      return { ok: false, retryable: false, reason: browserFailureReason(after), item: after, error: lastError, attempts: total };
    }
    item = after;

    if (total < maxAttempts) {
      const delay = Math.min(maxDelayMs, retryMs * (2 ** Math.min(4, total - 1)));
      await sleep(delay);
    }
  }

  if (total >= maxAttempts) {
    return { ok: false, retryable: false, reason: 'browser-recovery-exhausted', item, error: lastError, attempts: total };
  }
  return { ok: false, retryable: true, reason: 'browser-recovery-pending', item, error: lastError, attempts: total };
}

async function readTaskFiles(client, gid, task) {
  if (client && typeof client.getFiles === 'function') {
    return await client.getFiles(gid);
  }
  return Array.isArray(task?.files) ? task.files : null;
}

async function verifyCompletedTask({ client, gid, task, entry, options = {}, verifyCompletion = verifyTaskFiles, verificationAdapters = {} }) {
  let files;
  try {
    files = await readTaskFiles(client, gid, task);
  } catch (error) {
    return {
      status: COMPLETION_STATES.COMPLETE_UNVERIFIED,
      verified: false,
      reason: 'file-metadata-query-failed',
      error: redactError(error)
    };
  }
  let aria2Checksum = null;
  if (client && typeof client.getOption === 'function') {
    try {
      const taskOptions = await client.getOption(gid);
      aria2Checksum = taskOptions?.checksum || null;
    } catch {
      // Missing option evidence only makes verification weaker.
    }
  }
  const checksumDigest = typeof aria2Checksum === 'string' && /^sha-256=[a-f0-9]{64}$/i.test(aria2Checksum.trim())
    ? aria2Checksum.trim().slice('sha-256='.length).toLowerCase()
    : null;
  try {
    const result = await verifyCompletion({
      task,
      files,
      aria2Checksum,
      expectedLength: verificationAdapters.expectedLength ?? entry?.expectedLength ?? null,
      expectedSha256: verificationAdapters.expectedSha256 || entry?.expectedSha256 || options.expectedSha256 || checksumDigest || null,
      validatorEvidence: verificationAdapters.validatorEvidence || entry?.validatorEvidence || null,
      targetDir: options.dir || options.targetDir || null,
      statFile: verificationAdapters.statFile || null,
      hashFile: verificationAdapters.hashFile || null
    });
    return result && typeof result === 'object'
      ? result
      : { status: COMPLETION_STATES.COMPLETE_UNVERIFIED, verified: false, reason: 'verification-no-result' };
  } catch (error) {
    return {
      status: COMPLETION_STATES.COMPLETE_UNVERIFIED,
      verified: false,
      reason: 'verification-failed',
      error: redactError(error)
    };
  }
}

async function markUnverified({ pending, downloadId, entry, gid, verification, recordStatus, displayUrl, now, retryMs = 60000 }) {
  await pending.set(downloadId, {
    stage: 'complete-unverified',
    completionState: verification.status || COMPLETION_STATES.COMPLETE_UNVERIFIED,
    transportComplete: true,
    gid,
    expectedLength: entry?.expectedLength ?? null,
    targetDir: entry?.targetDir ?? null,
    verificationReason: verification.reason || 'unknown',
    verifiedAt: null,
    lastVerifiedLength: null,
    nextVerificationAt: now() + Math.max(1000, Number(retryMs) || 60000)
  });
  await record(recordStatus, {
    ok: false,
    completionState: verification.status || COMPLETION_STATES.COMPLETE_UNVERIFIED,
    partialVerified: verification.status === COMPLETION_STATES.PARTIAL_VERIFIED,
    notResumable: verification.status === COMPLETION_STATES.NOT_RESUMABLE,
    completeUnverified: verification.status !== COMPLETION_STATES.PARTIAL_VERIFIED &&
      verification.status !== COMPLETION_STATES.NOT_RESUMABLE,
    displayUrl,
    gid,
    warning: redactText(verification.status === COMPLETION_STATES.PARTIAL_VERIFIED
      ? '部分验证通过（资源标识与长度匹配），尚未完成完整 SHA-256 校验。'
      : (verification.status === COMPLETION_STATES.NOT_RESUMABLE
        ? '服务器不支持安全续传，已保留现有任务状态。'
        : 'aria2 传输已结束，但文件验证结果不确定；浏览器备用下载已保留。')),
    verificationReason: verification.reason || 'unknown',
    at: now(),
    source: 'auto-intercept'
  });
}

async function retireBrowserDownload(downloads, downloadId, policy) {
  const item = await downloads.get(downloadId).catch(() => null);
  if (!item) return { ok: true };
  if (item.state === 'in_progress' && item.paused === false) {
    return { ok: false, reason: 'browser-resumed' };
  }
  if (item.state === 'complete') {
    // A completed browser download is a user-visible artifact; never erase its
    // history record merely because aria2 also completed.
    return { ok: true, completed: true };
  }
  try {
    await cancelBrowserDownload(downloads, downloadId, policy);
    return { ok: true };
  } catch (error) {
    if (error.code === 'BROWSER_COMPLETE') {
      return { ok: true, completed: true };
    }
    if (error.code === 'BROWSER_CANCEL_UNVERIFIED') {
      return { ok: false, reason: 'retire-unverified', error };
    }
    return { ok: false, reason: 'retire-failed', error };
  }
}

async function cleanupOwnedTask(client, gid, policy) {
  if (!gid) return { ok: true };
  try {
    await client.cancelTask(gid, {
      timeoutMs: policy.cleanupTimeoutMs,
      pollIntervalMs: policy.cleanupPollIntervalMs
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

async function record(recordStatus, payload) {
  try {
    await recordStatus(payload);
  } catch {
    // Status display is not allowed to break download safety.
  }
}

function failureMessage(reason) {
  switch (reason) {
    case 'browser-complete':
      return '浏览器下载已完成，已清理 aria2 副本。';
    case 'browser-interrupted':
      return '浏览器下载已中断，正在尝试恢复。';
    case 'browser-user-canceled':
      return '浏览器下载已被用户取消，无法自动恢复。';
    case 'browser-not-resumable':
      return '浏览器下载不可断点续传，无法自动恢复。';
    case 'browser-recovering':
      return '浏览器下载已重新开始传输，继续监控至完成或明确错误。';
    case 'browser-recovery-pending':
      return '浏览器恢复请求尚未确认，保留状态并等待有限次重试。';
    case 'browser-recovery-exhausted':
      return '浏览器恢复重试次数已用尽，保留失败状态。';
    case 'browser-missing':
      return '浏览器下载记录已消失，无法恢复浏览器副本。';
    case 'browser-state':
      return '浏览器下载状态不再受暂停控制，已停止接管。';
    case 'browser-resumed':
      return '浏览器下载已被恢复，已停止接管并清理 aria2 副本。';
    case 'aria2-error':
      return 'aria2 下载失败，已尝试恢复浏览器下载。';
    case 'auth-required':
      return '站点要求登录授权（HTTP 401），aria2 无法使用浏览器登录态；已恢复浏览器原生下载。';
    case 'auth-forbidden':
      return '站点拒绝访问（HTTP 403），aria2 无法下载；已恢复浏览器原生下载。';
    case 'link-expired':
      return '下载链接已失效，aria2 无法下载；已恢复浏览器原生下载。';
    case 'aria2-incomplete':
      return 'aria2 报告完成但长度不完整，已尝试恢复浏览器下载。';
    case 'rpc-error':
      return 'aria2 RPC 暂时不可用，保留下载状态并等待重试。';
    case 'timeout':
      return 'aria2 在超时前没有开始传输，已恢复浏览器下载。';
    case 'submit-failed':
      return '提交 aria2 失败，已恢复浏览器下载。';
    case 'submit-unconfirmed':
      return '无法确认 aria2 是否已创建任务，未再次提交，已恢复浏览器下载。';
    case 'cancel-failed':
      return '取消浏览器下载失败，已清理 aria2 任务并恢复浏览器下载。';
    case 'cancel-unverified':
      return '浏览器下载取消尚未确认，浏览器备用任务保持暂停。';
    case 'retire-unverified':
      return 'aria2 已完成，但浏览器备用任务尚未确认清理，等待重试。';
    case 'restore-failed':
      return '无法恢复浏览器下载，已保留状态并等待人工处理。';
    case 'pause-failed':
      return '无法暂停浏览器下载，未提交 aria2 任务。';
    case 'cleanup-failed':
      return '清理 aria2 任务失败，浏览器下载保持暂停以避免重复下载。';
    default:
      return '自动接管失败，已保留可恢复状态。';
  }
}

/**
 * Start aria2 interception. The browser copy remains paused after aria2 starts;
 * it is only retired after aria2 reports a complete file. A separate monitor
 * (alarm-driven) owns the post-handoff lifecycle.
 */
export async function interceptDownload({
  downloadId,
  url,
  client,
  options = {},
  contentDisposition = '',
  downloads,
  pending,
  markSubmitted = async () => {},
  recordStatus = async () => {},
  policy: policyOverrides,
  now = Date.now,
  sleep = defaultSleep,
  verifyCompletion = verifyTaskFiles,
  verificationAdapters = {}
}) {
  const policy = policyWith(policyOverrides);
  const displayUrl = redactUrl(url);
  const urlHash = await urlFingerprint(url);
  const startedAt = now();
  let gid = null;
  let taskCleaned = false;

  const clear = async () => {
    try {
      await pending.clear(downloadId);
    } catch {
      // A stale pending entry is recoverable on the next alarm.
    }
  };

  const fail = async (reason, message, extra = {}) => {
    const error = redactText(message || failureMessage(reason));
    await record(recordStatus, {
      ok: false,
      reason,
      displayUrl,
      gid,
      error,
      at: now(),
      source: 'auto-intercept',
      ...extra
    });
    return { outcome: 'failed', reason, displayUrl, gid, error };
  };

  const recover = async (reason, attempts = 0) => {
    const result = await recoverBrowserWithRetries(downloads, downloadId, policy, { attempts, now, sleep });
    const isAuthReason = reason === 'auth-required' || reason === 'auth-forbidden' || reason === 'link-expired';
    const authNotice = isAuthReason ? failureMessage(reason) : '';
    if (result.ok && result.completed) {
      await clear();
      await record(recordStatus, {
        ok: true,
        reason: 'browser-recovered',
        fallbackReason: reason,
        ...(authNotice ? { warning: redactText(authNotice) } : {}),
        displayUrl,
        gid,
        at: now(),
        source: 'auto-intercept'
      });
      return { outcome: 'browser-complete', displayUrl, gid };
    }
    if (result.ok) {
      await pending.set(downloadId, {
        stage: 'browser-recovering',
        completionState: COMPLETION_STATES.BROWSER_RECOVERING,
        gid,
        fallbackReason: reason,
        browserRecoveryAttempts: result.attempts,
        browserRecoveryStartedAt: now(),
        lastBrowserError: null,
        lastCanResume: result.item?.canResume === true
      });
      await record(recordStatus, {
        ok: true,
        monitoring: true,
        fallbackReason: reason,
        warning: redactText(isAuthReason
          ? `${authNotice} ${failureMessage('browser-recovering')}`
          : failureMessage('browser-recovering')),
        displayUrl,
        gid,
        at: now(),
        source: 'auto-intercept'
      });
      return { outcome: 'browser-recovering', displayUrl, gid };
    }
    if (result.retryable) {
      await pending.set(downloadId, {
        stage: 'browser-recovering',
        completionState: COMPLETION_STATES.BROWSER_RECOVERING,
        gid,
        fallbackReason: reason,
        browserRecoveryAttempts: result.attempts,
        browserRecoveryStartedAt: now(),
        lastBrowserError: redactError(result.error || result.reason),
        lastCanResume: result.item?.canResume === true
      });
      await record(recordStatus, {
        ok: true,
        monitoring: true,
        fallbackReason: reason,
        warning: redactText(isAuthReason
          ? `${authNotice} ${failureMessage('browser-recovery-pending')}`
          : failureMessage('browser-recovery-pending')),
        displayUrl,
        gid,
        at: now(),
        source: 'auto-intercept'
      });
      return { outcome: 'browser-recovering', displayUrl, gid };
    }
    await pending.set(downloadId, {
      stage: 'restore-failed',
      completionState: COMPLETION_STATES.FAILED,
      gid,
      fallbackReason: reason,
      browserRecoveryAttempts: result.attempts,
      lastBrowserError: redactError(result.error || result.reason),
      lastCanResume: result.item?.canResume === true
    });
    return fail('restore-failed', `${failureMessage(reason)} ${redactError(result.error || result.reason)}`);
  };

  try {
    await pending.set(downloadId, {
      stage: 'pausing',
      completionState: COMPLETION_STATES.DOWNLOADING,
      displayUrl,
      expectedSha256: options.expectedSha256 || null,
      targetDir: options.dir || null,
      urlHash,
      gid: null,
      ts: startedAt,
      startedAt
    });

    try {
      await downloads.pause(downloadId);
    } catch {
      // The state check below decides whether pausing worked.
    }

    let current = await downloads.get(downloadId);
    if (!current) {
      await clear();
      return { outcome: 'browser-missing', displayUrl };
    }
    if (current.state === 'complete') {
      await clear();
      return { outcome: 'browser-complete', displayUrl };
    }
    if (current.state !== 'in_progress') {
      await clear();
      return { outcome: 'browser-interrupted', displayUrl };
    }
    if (!current.paused) {
      try {
        await downloads.pause(downloadId);
      } catch {
        // Retry once; a second failure means we must not submit a duplicate.
      }
      current = await downloads.get(downloadId);
      if (!current || current.state !== 'in_progress') {
        await clear();
        return { outcome: current?.state === 'complete' ? 'browser-complete' : 'browser-interrupted', displayUrl };
      }
      if (!current.paused) {
        await resumeBrowser(downloads, downloadId);
        await clear();
        return fail('pause-failed', failureMessage('pause-failed'));
      }
    }

    let existing;
    try {
      existing = await client.findByUrl(url);
    } catch (error) {
      return recover('rpc-error');
    }

    if (existing?.gid) {
      gid = existing.gid;
      await pending.set(downloadId, { stage: 'submitted', completionState: COMPLETION_STATES.QUEUED, gid, startedAt });
    } else {
      let submitError = null;
      await pending.set(downloadId, { stage: 'submitting', completionState: COMPLETION_STATES.QUEUED, urlHash, gid: null });
      try {
        gid = await client.addUri([url], withDecodedUrlFileName(url, options, { contentDisposition }));
      } catch (error) {
        submitError = error;
      }

      // A timeout/connection reset can abort the client request after aria2
      // has already queued the task. Check by raw URL and by its hash before
      // ever resuming the browser copy or submitting again.
      if (!gid && submitError) {
        let spawned = null;
        try {
          spawned = await client.findByUrl(url);
        } catch {
          // Try the hash lookup below.
        }
        if (!spawned?.gid) {
          try {
            spawned = await client.findByUrlHash(urlHash);
          } catch {
            // The task remains unconfirmed; do not submit again.
          }
        }
        if (spawned?.gid) gid = spawned.gid;
      }

      if (!gid) {
        return recover('submit-failed');
      }
      await pending.set(downloadId, { stage: 'submitted', completionState: COMPLETION_STATES.QUEUED, gid, startedAt });
    }

    const evidence = await waitForTaskEvidence(client, gid, {
      timeoutMs: policy.evidenceTimeoutMs,
      pollIntervalMs: policy.pollIntervalMs,
      now,
      sleep,
      checkBrowser: () => downloads.get(downloadId)
    });

    if (!evidence.ok) {
      const authError = evidence.reason === 'aria2-error' ? classifyAria2AuthError(evidence.task) : null;
      const failureReason = authError?.kind || evidence.reason;
      const cleanup = await cleanupOwnedTask(client, gid, policy);
      taskCleaned = cleanup.ok;
      if (!cleanup.ok) {
        await pending.set(downloadId, { stage: 'cleanup-pending', gid });
        return fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
      }
      if (!NO_RESUME_REASONS.has(failureReason)) {
        return recover(failureReason);
      }
      await clear();
      const detail = failureReason === 'aria2-error'
        ? `${failureMessage('aria2-error')} ${redactError(evidence.task?.errorMessage || '')}`
        : failureMessage(failureReason);
      return fail(failureReason, detail);
    }

    // Transport completion is not file verification. Verify the actual files
    // first, and never retire the browser copy while the result is uncertain.
    if (evidence.task?.status === 'complete') {
      const expectedLength = Number(evidence.task.totalLength) > 0
        ? Number(evidence.task.totalLength)
        : null;
      await pending.set(downloadId, {
        stage: 'verifying',
        completionState: COMPLETION_STATES.VERIFYING,
        transportComplete: true,
        transportCompletedAt: now(),
        gid,
        expectedLength,
        startedAt
      });
      const verification = await verifyCompletedTask({
        client,
        gid,
        task: evidence.task,
        entry: { expectedLength },
        options,
        verifyCompletion,
        verificationAdapters
      });
      if (verification.status === COMPLETION_STATES.SHA256_VERIFIED) {
        await pending.set(downloadId, {
          stage: 'verified',
          completionState: COMPLETION_STATES.SHA256_VERIFIED,
          gid,
          expectedLength,
          verifiedAt: now(),
          lastVerifiedLength: expectedLength
        });
        const retired = await retireBrowserDownload(downloads, downloadId, policy);
        if (!retired.ok && retired.reason === 'browser-resumed') {
          await clear();
          return fail('browser-resumed', failureMessage('browser-resumed'));
        }
        if (!retired.ok) {
          await pending.set(downloadId, { stage: 'retiring', completionState: COMPLETION_STATES.SHA256_VERIFIED, gid });
          await record(recordStatus, {
            ok: true,
            monitoring: true,
            retiring: true,
            verified: true,
            displayUrl,
            gid,
            warning: redactText(failureMessage('retire-unverified')),
            at: now(),
            source: 'auto-intercept'
          });
          return { outcome: 'retiring', displayUrl, gid };
        }
        await clear();
        await markSubmitted([url]).catch(() => {});
        await record(recordStatus, { ok: true, verified: true, displayUrl, gid, at: now(), source: 'auto-intercept' });
        return { outcome: 'intercepted', displayUrl, gid };
      }
      if (verification.status !== COMPLETION_STATES.FAILED) {
        await markUnverified({ pending, downloadId, entry: { stage: 'complete-unverified', expectedLength }, gid, verification, recordStatus, displayUrl, now, retryMs: policy.verificationRetryMs });
        return { outcome: 'complete-unverified', displayUrl, gid, verification };
      }
      await pending.set(downloadId, {
        stage: 'verification-failed',
        completionState: COMPLETION_STATES.FAILED,
        gid,
        expectedLength,
        verificationReason: verification.reason || 'verification-failed'
      });
      await record(recordStatus, {
        ok: false,
        verificationFailed: true,
        displayUrl,
        gid,
        error: redactText('文件验证失败；浏览器备用下载已保留。'),
        verificationReason: verification.reason || 'verification-failed',
        at: now(),
        source: 'auto-intercept'
      });
      return recover('verification-failed');
    }

    await pending.set(downloadId, {
      stage: 'monitoring',
      completionState: COMPLETION_STATES.DOWNLOADING,
      gid,
      expectedLength: Number(evidence.task.totalLength) > 0 ? Number(evidence.task.totalLength) : null,
      startedAt
    });
    await markSubmitted([url]).catch(() => {});
    await record(recordStatus, {
      ok: true,
      monitoring: true,
      displayUrl,
      gid,
      at: now(),
      source: 'auto-intercept'
    });
    return { outcome: 'monitoring', displayUrl, gid };
  } catch (error) {
    if (!taskCleaned && gid) {
      const cleanup = await cleanupOwnedTask(client, gid, policy);
      taskCleaned = cleanup.ok;
      if (!cleanup.ok) {
        await pending.set(downloadId, { stage: 'cleanup-pending', gid });
        return fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
      }
    }
    return recover('error');
  }
}

async function applyBrowserRecovery({
  downloads,
  downloadId,
  pending,
  entry,
  policy,
  now,
  recordStatus,
  displayUrl,
  gid,
  fail,
  reason,
  sleep
}) {
  const result = await recoverBrowserWithRetries(downloads, downloadId, policy, {
    attempts: Number(entry?.browserRecoveryAttempts) || 0,
    now,
    sleep
  });
  if (result.ok && result.completed) {
    await pending.clear(downloadId);
    await record(recordStatus, {
      ok: true,
      reason: 'browser-recovered',
      displayUrl,
      gid,
      at: now(),
      source: 'recovery'
    });
    return { status: 'completed', result };
  }
  if (result.ok) {
    await pending.set(downloadId, {
      stage: 'browser-recovering',
      completionState: COMPLETION_STATES.BROWSER_RECOVERING,
      gid,
      fallbackReason: reason,
      browserRecoveryAttempts: result.attempts,
      browserRecoveryStartedAt: now(),
      lastBrowserError: null,
      lastCanResume: result.item?.canResume === true
    });
    await record(recordStatus, {
      ok: true,
      monitoring: true,
      fallbackReason: reason,
      warning: redactText(isAuthFallbackReason(reason)
        ? `${failureMessage(reason)} ${failureMessage('browser-recovering')}`
        : failureMessage('browser-recovering')),
      displayUrl,
      gid,
      at: now(),
      source: 'recovery'
    });
    return { status: 'recovering', result };
  }
  if (result.retryable) {
    await pending.set(downloadId, {
      stage: 'browser-recovering',
      completionState: COMPLETION_STATES.BROWSER_RECOVERING,
      gid,
      fallbackReason: reason,
      browserRecoveryAttempts: result.attempts,
      browserRecoveryStartedAt: now(),
      lastBrowserError: redactError(result.error || result.reason),
      lastCanResume: result.item?.canResume === true
    });
    await record(recordStatus, {
      ok: true,
      monitoring: true,
      fallbackReason: reason,
      warning: redactText(isAuthFallbackReason(reason)
        ? `${failureMessage(reason)} ${failureMessage('browser-recovery-pending')}`
        : failureMessage('browser-recovery-pending')),
      displayUrl,
      gid,
      at: now(),
      source: 'recovery'
    });
    return { status: 'recovering', result };
  }
  await pending.set(downloadId, {
    stage: 'restore-failed',
    completionState: COMPLETION_STATES.FAILED,
    gid,
    fallbackReason: reason,
    browserRecoveryAttempts: result.attempts,
    lastBrowserError: redactError(result.error || result.reason),
    lastCanResume: result.item?.canResume === true
  });
  await fail(
    'restore-failed',
    `${failureMessage(reason || 'restore-failed')} ${redactError(result.error || result.reason)}`
  );
  return { status: 'failed', result };
}

async function monitorEntry({
  downloadId,
  entry,
  client,
  downloads,
  pending,
  recordStatus,
  policy,
  now,
  sleep,
  verifyCompletion = verifyTaskFiles,
  verificationAdapters = {}
}) {
  const displayUrl = entry.displayUrl || '[已隐藏 URL]';
  let gid = entry.gid || null;
  if (entry.stage === 'complete-unverified' && Number(entry.nextVerificationAt) > now()) {
    return;
  }
  const startedAt = Number(entry.startedAt || entry.ts || now());

  const setStage = async (stage, patch = {}) => {
    await pending.set(downloadId, { stage, ...patch });
  };

  const fail = async (reason, message, extra = {}) => {
    await record(recordStatus, {
      ok: false,
      reason,
      displayUrl,
      gid,
      error: redactText(message || failureMessage(reason)),
      at: now(),
      source: 'recovery',
      ...extra
    });
  };

  if (entry.stage === 'browser-recovering') {
    const item = await getBrowserItem(downloads, downloadId).catch(() => null);
    if (!item) {
      await setStage('restore-failed', { lastBrowserError: 'browser-missing', lastCanResume: false });
      await fail('restore-failed', failureMessage('browser-missing'));
      return;
    }
    if (item.state === 'complete') {
      await pending.clear(downloadId);
      await record(recordStatus, {
        ok: true,
        reason: 'browser-recovered',
        fallbackReason: entry.fallbackReason || null,
        ...authFallbackRecord(entry.fallbackReason),
        displayUrl,
        gid,
        at: now(),
        source: 'recovery'
      });
      return;
    }
    if (item.state === 'in_progress' && item.paused === false) {
      // The browser copy is active. Keep pending so a later interruption or
      // completion is observed; this is not success yet.
      return;
    }
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: isAuthFallbackReason(entry.fallbackReason) ? entry.fallbackReason : 'browser-recovery-pending'
    });
    return;
  }

  if (entry.stage === 'pausing' && !gid) {
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: 'pausing-recovery'
    });
    return;
  }

  if (entry.stage === 'cleanup-pending') {
    if (gid) {
      const cleanup = await cleanupOwnedTask(client, gid, policy);
      if (!cleanup.ok) return;
    }
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: 'cleanup-failed'
    });
    return;
  }

  if (entry.stage === 'submitting' || (!gid && entry.urlHash)) {
    let found = null;
    try {
      found = await client.findByUrlHash(entry.urlHash, { stoppedLimit: 500 });
    } catch (error) {
      await setStage('submitting', { lastRpcError: redactError(error) });
      await record(recordStatus, {
        ok: true,
        monitoring: true,
        warning: redactText(failureMessage('rpc-error')),
        displayUrl,
        at: now(),
        source: 'recovery'
      });
      return;
    }
    if (!found?.gid) {
      // RPC is healthy and no matching task exists. Do not call addUri again;
      // give the browser copy back and keep monitoring it until complete.
      await applyBrowserRecovery({
        downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
        reason: 'submit-unconfirmed'
      });
      return;
    }
    gid = found.gid;
    await setStage('submitted', { gid, startedAt });
    entry = { ...entry, gid, stage: 'submitted' };
  }

  if (!gid) {
    if (entry.stage === 'restore-failed') return;
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: 'browser-recovery-pending'
    });
    return;
  }

  const item = await downloads.get(downloadId).catch(() => null);
  if (item?.state === 'complete') {
    const cleanup = await cleanupOwnedTask(client, gid, policy);
    if (!cleanup.ok) {
      await setStage('cleanup-pending');
      await fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
      return;
    }
    await pending.clear(downloadId);
    await record(recordStatus, { ok: true, displayUrl, gid, at: now(), source: 'recovery' });
    return;
  }
  if (item?.state === 'in_progress' && item.paused === false) {
    const cleanup = await cleanupOwnedTask(client, gid, policy);
    if (!cleanup.ok) {
      await setStage('cleanup-pending');
      await fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
      return;
    }
    await pending.clear(downloadId);
    await fail('browser-resumed', failureMessage('browser-resumed'));
    return;
  }

  let task;
  try {
    task = await client.tellStatus(gid);
  } catch (error) {
    await setStage(entry.stage || 'monitoring', { lastRpcError: redactError(error) });
    await record(recordStatus, {
      ok: true,
      monitoring: true,
      warning: redactText(failureMessage('rpc-error')),
      displayUrl,
      gid,
      at: now(),
      source: 'recovery'
    });
    return;
  }

  if (!task || task.status === 'removed' || task.status === 'error') {
    // A failed/removed task: clean aria2 first, then attempt the browser
    // fallback. Never cancel or erase the browser copy here.
    const cleanup = await cleanupOwnedTask(client, gid, policy);
    if (!cleanup.ok) {
      await setStage('cleanup-pending');
      await fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
      return;
    }
    const authError = task?.status === 'error' ? classifyAria2AuthError(task) : null;
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: authError?.kind || 'aria2-error'
    });
    return;
  }

  if (task.status === 'complete') {
    await setStage('verifying', {
      completionState: COMPLETION_STATES.VERIFYING,
      transportComplete: true,
      transportCompletedAt: now(),
      expectedLength: entry.expectedLength ?? (Number(task.totalLength) > 0 ? Number(task.totalLength) : null)
    });
    const verification = await verifyCompletedTask({
      client,
      gid,
      task,
      entry,
      options: { dir: entry.targetDir || null },
      verifyCompletion,
      verificationAdapters
    });
    if (verification.status === COMPLETION_STATES.SHA256_VERIFIED) {
      await setStage('verified', {
        completionState: COMPLETION_STATES.SHA256_VERIFIED,
        lastVerifiedLength: Number(task.totalLength),
        verifiedAt: now()
      });
      const retired = await retireBrowserDownload(downloads, downloadId, policy);
      if (!retired.ok && retired.reason === 'browser-resumed') {
        await pending.clear(downloadId);
        await fail('browser-resumed', failureMessage('browser-resumed'));
        return;
      }
      if (!retired.ok) {
        await setStage('retiring', { completionState: COMPLETION_STATES.SHA256_VERIFIED });
        await fail('retire-unverified', failureMessage('retire-unverified'));
        return;
      }
      await pending.clear(downloadId);
      await record(recordStatus, { ok: true, verified: true, displayUrl, gid, at: now(), source: 'recovery' });
      return;
    }
    if (verification.status !== COMPLETION_STATES.FAILED) {
      await markUnverified({ pending, downloadId, entry, gid, verification, recordStatus, displayUrl, now, retryMs: policy.verificationRetryMs });
      return;
    }
    await setStage('verification-failed', {
      completionState: COMPLETION_STATES.FAILED,
      verificationReason: verification.reason || 'verification-failed'
    });
    await fail('verification-failed', '文件验证失败；浏览器备用下载已保留。');
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: 'verification-failed'
    });
    return;
  }

  if (task.status === 'active' && Number(task.completedLength) > 0) {
    if (entry.stage !== 'monitoring') {
      await setStage('monitoring', { gid });
      await record(recordStatus, { ok: true, monitoring: true, displayUrl, gid, at: now(), source: 'recovery' });
    }
    return;
  }

  if (entry.stage === 'submitted' || entry.stage === 'adopted') {
    if (now() - startedAt >= policy.evidenceTimeoutMs) {
      const cleanup = await cleanupOwnedTask(client, gid, policy);
      if (!cleanup.ok) {
        await setStage('cleanup-pending');
        await fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
        return;
      }
      await applyBrowserRecovery({
        downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
        reason: 'timeout'
      });
    }
    return;
  }

  if (entry.stage === 'restore-failed' || entry.stage === 'restoring') {
    if (gid) {
      const cleanup = await cleanupOwnedTask(client, gid, policy);
      if (!cleanup.ok) {
        await setStage('cleanup-pending');
        await fail('cleanup-failed', `${failureMessage('cleanup-failed')} ${redactError(cleanup.error)}`);
        return;
      }
    }
    await applyBrowserRecovery({
      downloads, downloadId, pending, entry, policy, now, sleep, recordStatus, displayUrl, gid, fail,
      reason: 'restore-failed'
    });
    return;
  }

  if (entry.stage === 'retiring') {
    // A legacy or corrupted retiring entry must not be allowed to erase the
    // browser copy unless this lifecycle recorded a verified completion.
    if (entry.completionState !== COMPLETION_STATES.SHA256_VERIFIED) {
      await setStage('monitoring', { completionState: COMPLETION_STATES.DOWNLOADING });
      return;
    }
    if (task.status === 'complete') {
      const retired = await retireBrowserDownload(downloads, downloadId, policy);
      if (retired.ok) {
        await pending.clear(downloadId);
        await record(recordStatus, { ok: true, verified: true, displayUrl, gid, at: now(), source: 'recovery' });
      }
    }
  }
}

/**
 * Recover all persisted interception states. This is intentionally one-shot:
 * the background alarm calls it periodically, so RPC outages never destroy
 * state or force a browser resume.
 */
export async function recoverInterceptions({
  client,
  downloads,
  pending,
  recordStatus = async () => {},
  policy: policyOverrides,
  now = Date.now,
  sleep = defaultSleep,
  verifyCompletion = verifyTaskFiles,
  verificationAdapters = {},
  skipIds = null
}) {
  const policy = policyWith(policyOverrides);
  const entries = await pending.entries();
  const skipped = skipIds instanceof Set ? skipIds : new Set(skipIds || []);

  for (const [key, entry] of Object.entries(entries || {})) {
    if (!entry) continue;
    const downloadId = Number(key);
    if (!Number.isInteger(downloadId)) continue;
    if (skipped.has(downloadId)) continue;
    if (now() - Number(entry.updatedAt || entry.ts || 0) < Math.max(0, Number(policy.recoveryMinAgeMs) || 0)) continue;
    try {
      await monitorEntry({
        downloadId,
        entry,
        client,
        downloads,
        pending,
        recordStatus,
        policy,
        now,
        sleep,
        verifyCompletion,
        verificationAdapters
      });
    } catch {
      // Leave the entry intact for the next alarm; never guess about an RPC
      // failure or a browser item that is still changing.
    }
  }
}
