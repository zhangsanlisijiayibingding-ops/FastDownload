import { isUrlFingerprint, urlFingerprint } from './privacy.js';

export const DEFAULT_SETTINGS = Object.freeze({
  connectionMode: 'auto',
  rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
  rpcSecret: '',
  downloadDir: '',
  split: 8,
  maxConnectionPerServer: 8,
  minSplitSize: '10M',
  autoIntercept: false,
  adaptiveConnections: false,
  autoInterceptThresholdBytes: 524288,
  autoInterceptWaitMs: 120000,
  autoInterceptExpectedSha256: '',
  preserveRemoteTime: false,
  pollIntervalMs: 1200
});

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function normalizeRpcUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('请填写 RPC 地址');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('RPC 地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('RPC 地址只允许 http:// 或 https://');
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error('为保护 RPC Secret，只允许连接本机地址（127.0.0.1 / localhost / ::1）');
  }
  if (url.username || url.password) {
    throw new Error('RPC 地址不能包含用户名或密码');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/jsonrpc';
  return url.toString();
}

export async function loadSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  merged.connectionMode = stored.connectionMode === 'manual' ? 'manual' : 'auto';
  try {
    merged.rpcUrl = normalizeRpcUrl(merged.rpcUrl);
  } catch {
    merged.rpcUrl = DEFAULT_SETTINGS.rpcUrl;
  }
  merged.split = clampInt(merged.split, 1, 16, 8);
  merged.maxConnectionPerServer = clampInt(merged.maxConnectionPerServer, 1, 16, 8);
  merged.pollIntervalMs = clampInt(merged.pollIntervalMs, 700, 10000, 1200);
  merged.minSplitSize = String(merged.minSplitSize || '10M').toUpperCase();
  if (!/^\d+[KMG]$/.test(merged.minSplitSize)) merged.minSplitSize = '10M';
  merged.autoIntercept = Boolean(merged.autoIntercept);
  merged.adaptiveConnections = Boolean(merged.adaptiveConnections);
  merged.preserveRemoteTime = merged.preserveRemoteTime === true;
  if (!isValidMinSplitSize(merged.minSplitSize)) merged.minSplitSize = DEFAULT_SETTINGS.minSplitSize;
  merged.autoInterceptThresholdBytes = clampInt(merged.autoInterceptThresholdBytes, 0, 64 * 1024 * 1024, 524288);
  merged.autoInterceptWaitMs = clampInt(merged.autoInterceptWaitMs, 5000, 3600000, 120000);
  const expectedSha = String(merged.autoInterceptExpectedSha256 || '').trim().toLowerCase();
  merged.autoInterceptExpectedSha256 = /^[a-f0-9]{64}$/.test(expectedSha) ? expectedSha : '';
  return merged;
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  next.connectionMode = next.connectionMode === 'manual' ? 'manual' : 'auto';
  next.rpcSecret = String(next.rpcSecret ?? '').trim();
  next.rpcUrl = normalizeRpcUrl(next.rpcUrl);
  next.split = clampInt(next.split, 1, 16, 8);
  next.maxConnectionPerServer = clampInt(next.maxConnectionPerServer, 1, 16, 8);
  next.pollIntervalMs = clampInt(next.pollIntervalMs, 700, 10000, 1200);
  next.minSplitSize = String(next.minSplitSize || '10M').toUpperCase();
  if (!isValidMinSplitSize(next.minSplitSize)) throw new Error('最小分片大小必须至少为 1M，例如 1M、10M 或 1G');
  next.adaptiveConnections = Boolean(next.adaptiveConnections);
  next.preserveRemoteTime = next.preserveRemoteTime === true;
  await chrome.storage.local.set(next);
  return next;
}

// A checksum belongs to a single, specifically identified file, not a URL batch.
export function checksumOptions(value, urlCount) {
  const digest = String(value ?? '').trim();
  if (!digest) return {};
  if (!/^[a-fA-F0-9]{64}$/.test(digest)) {
    throw new Error('SHA-256 必须为 64 位十六进制字符');
  }
  if (urlCount !== 1) throw new Error('填写 SHA-256 时只能添加一个下载链接');
  return { checksum: 'sha-256=' + digest.toLowerCase() };
}

export function downloadOptions(settings, extra = {}) {
  const options = {
    split: settings.adaptiveConnections ? 1 : settings.split,
    'max-connection-per-server': settings.adaptiveConnections ? 1 : settings.maxConnectionPerServer,
    'min-split-size': settings.minSplitSize,
    'remote-time': settings.preserveRemoteTime === true ? 'true' : 'false'
  };
  const dir = String(settings.downloadDir || '').trim();
  if (dir) options.dir = dir;
  return { ...options, ...extra };
}

/**
 * Options for browser auto-intercept only. The automatic expected digest has a
 * single-file scope and must never leak into context-menu or popup downloads.
 */
export function autoInterceptDownloadOptions(settings) {
  const options = downloadOptions(settings);
  if (settings.autoInterceptExpectedSha256) {
    options.checksum = 'sha-256=' + settings.autoInterceptExpectedSha256;
  }
  return options;
}

export async function markSubmitted(urls) {
  const now = Date.now();
  const existing = (await chrome.storage.session.get({ submittedUrls: {} })).submittedUrls || {};
  const next = {};
  for (const [key, ts] of Object.entries(existing)) {
    // Drop legacy raw-URL keys as well as expired entries. Session state must
    // never retain a signed URL, even for the lifetime of the worker.
    if (isUrlFingerprint(key) && now - Number(ts) < 120000) next[key] = ts;
  }
  for (const url of urls) {
    if (typeof url !== 'string' || !url) continue;
    next[await urlFingerprint(url)] = now;
  }
  await chrome.storage.session.set({ submittedUrls: next });
}

export async function wasRecentlySubmitted(url) {
  if (typeof url !== 'string' || !url) return false;
  const existing = (await chrome.storage.session.get({ submittedUrls: {} })).submittedUrls || {};
  const key = await urlFingerprint(url);
  const ts = Number(existing[key] || 0);
  return ts > 0 && Date.now() - ts < 120000;
}

function isValidMinSplitSize(value) {
  const match = new RegExp('^(\\d+)([KMG])$').exec(String(value || '').toUpperCase());
  if (!match) return false;
  const multiplier = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2]];
  const bytes = Number(match[1]) * multiplier;
  return Number.isSafeInteger(bytes) && bytes >= 1024 * 1024;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
