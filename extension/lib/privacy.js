const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
const SECRET_ASSIGNMENT = /((?:token|secret|signature|sig|api[_-]?key|access[_-]?key|password|passwd|session|cookie)\s*[:=]\s*)[^&\s"'<>]+/gi;
const AUTHORIZATION = /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi;
const COOKIE_HEADER = /(cookie\s*[:=]\s*)[^\r\n]+/gi;
const BEARER = /(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_WORDS = /(?:token|secret|signature|sig|auth|credential|password|passwd|session|cookie|key)/i;
const HEX_TOKEN = /^[a-f0-9]{24,}$/i;
const BASE64_TOKEN = /^[A-Za-z0-9_-]{32,}$/;

function decodeForInspection(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function looksSensitiveSegment(value) {
  const segment = decodeForInspection(String(value || ''));
  if (SENSITIVE_WORDS.test(segment) ||
    HEX_TOKEN.test(segment) ||
    BASE64_TOKEN.test(segment) ||
    /^eyJ[A-Za-z0-9_-]{8,}\./.test(segment)) {
    return true;
  }
  const stem = segment.includes('.') ? segment.slice(0, segment.lastIndexOf('.')) : segment;
  if (stem.length < 16 || !/^[A-Za-z0-9_-]+$/.test(stem)) return false;
  // Opaque tokens are usually long hex or mixed-case alphanumeric strings.
  // Ordinary hyphenated filenames such as "my-video-collection-2024-final"
  // remain readable.
  return /^[a-f0-9]{16,}$/i.test(stem) ||
    (/[a-z]/.test(stem) && /[A-Z]/.test(stem) && /\d/.test(stem));
}

function isRedactedDisplayUrl(value) {
  const match = /^https?:\/\/([^/?#@]+)\/…(?:\/([^/?#]+))?$/.exec(value);
  if (!match) return false;
  const basename = match[2] || '';
  return !basename || basename === '[已隐藏文件名]' || !looksSensitiveSegment(basename);
}

/**
 * Produce a display-only URL. Credentials, query values, fragments and
 * token-like path directories are never included. Download requests must keep
 * using the original URL, not this value.
 */
export function redactUrl(value) {
  const text = String(value ?? '').trim();
  // Already-redacted values are stable. Without this, a second pass would
  // percent-encode the display marker and the hidden filename placeholder.
  if (isRedactedDisplayUrl(text)) return text;

  let url;
  try {
    url = new URL(text);
  } catch {
    return '[已隐藏 URL]';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[已隐藏 URL]';

  const segments = url.pathname.split('/').filter(Boolean);
  const basename = segments.length > 0 ? segments[segments.length - 1] : '';
  const safeBasename = basename && !looksSensitiveSegment(basename) && basename.length <= 120
    ? basename
    : (basename ? '[已隐藏文件名]' : '');
  return `${url.origin}/…${safeBasename ? `/${safeBasename}` : ''}`;
}

/**
 * Redact URLs and common credential material from an error/log line.
 */
export function redactText(value) {
  let text = String(value ?? '');
  text = text.replace(URL_PATTERN, (match) => {
    const trailing = match.match(/[)\].,;!?，。；）]+$/)?.[0] || '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    return `${redactUrl(core)}${trailing}`;
  });
  text = text.replace(AUTHORIZATION, '$1[已隐藏]');
  text = text.replace(COOKIE_HEADER, '$1[已隐藏]');
  text = text.replace(BEARER, '$1[已隐藏]');
  text = text.replace(SECRET_ASSIGNMENT, '$1[已隐藏]');
  text = text.replace(JWT, '[已隐藏令牌]');
  return text.slice(0, 600);
}

export function redactError(error, fallback = '未知错误') {
  const message = typeof error === 'string' ? error : error?.message;
  return redactText(message || fallback).slice(0, 300);
}

/**
 * One-way SHA-256 fingerprint used for short-lived in-memory dedupe state.
 * The raw URL never needs to be stored in chrome.storage.session.
 */
export async function urlFingerprint(value) {
  let canonical = String(value ?? '');
  try {
    const url = new URL(canonical);
    url.hash = '';
    canonical = url.toString();
  } catch {
    // Keep the original text; the browser only sends HTTP(S) URLs here.
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持 SHA-256，无法安全记录已提交链接。');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isUrlFingerprint(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/**
 * Normalize a lastAction/lastAutoIntercept record before it is written to
 * chrome.storage.local. Legacy records had a raw `url`; those are replaced by
 * the redacted display form and removed.
 */
export function sanitizeStatusRecord(value) {
  if (!value || typeof value !== 'object') return value;
  const next = { ...value };
  if (Object.prototype.hasOwnProperty.call(next, 'url')) {
    if (!next.displayUrl) next.displayUrl = redactUrl(next.url);
    delete next.url;
  }
  if (typeof next.displayUrl === 'string' && next.displayUrl) {
    next.displayUrl = redactUrl(next.displayUrl);
  }
  for (const field of ['error', 'warning', 'lastError', 'lastRpcError', 'lastBrowserError']) {
    if (typeof next[field] === 'string') next[field] = redactText(next[field]);
  }
  return next;
}

/**
 * Normalize one chrome.storage.session pending entry. Recovery only needs the
 * browser id, gid, stage and a display URL; the signed request URL is never
 * required after the aria2 task has been submitted.
 */
export function sanitizePendingEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const next = { ...entry };
  if (Object.prototype.hasOwnProperty.call(next, 'url')) {
    if (!next.displayUrl) next.displayUrl = redactUrl(next.url);
    delete next.url;
  }
  if (typeof next.displayUrl === 'string' && next.displayUrl) {
    next.displayUrl = redactUrl(next.displayUrl);
  }
  for (const field of ['error', 'warning', 'lastError', 'lastRpcError', 'lastBrowserError']) {
    if (typeof next[field] === 'string') next[field] = redactText(next[field]);
  }
  return next;
}
