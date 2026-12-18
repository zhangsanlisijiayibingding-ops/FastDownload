import { contentDispositionFileName, decodedUrlFileName } from './filename.js';

// Optional per-site API authorization for downloads that require a token.
//
// Security invariants (Phase 13.2.1 credential audit):
// - Tokens live only in chrome.storage.local. They are never placed in URLs,
//   download history, status records, error messages or logs. chrome.storage.local
//   is extension-private but NOT an encrypted vault; the OS user account and
//   local malware remain in the trust boundary.
// - Site-auth rules require HTTPS. Plain HTTP is rejected so credentials and
//   signed URLs never travel in clear text.
// - Only Bearer Token (Authorization: Bearer ...) is supported. Custom header
//   mode is intentionally disabled: Edge/Chromium strips Authorization on a
//   cross-origin redirect, but E2E verification showed X-API-Key and other
//   custom headers ARE forwarded to the redirect target. Auto-follow redirects
//   are therefore not safe for custom credential headers.
// - Tokens are sent only by the extension's own fetch preflight, only to the
//   exact origin configured by the user. aria2 never receives the token. When
//   the authorized response is served directly from the configured origin,
//   this module refuses to hand it to aria2 (which would forward custom headers
//   on any future redirect) and returns a browser-fallback result instead. When
//   resolution lands on a different HTTPS origin (for example a signed CDN
//   URL), only that credential-free URL is submitted to aria2.

export const SITE_AUTH_KEY = 'siteAuthRules';
export const MAX_SITE_AUTH_RULES = 32;
const MAX_TOKEN_LENGTH = 4096;
const MIN_TOKEN_LENGTH = 1;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
export const SITE_AUTH_TYPES = Object.freeze(['bearer']);

const pendingRedirectObservations = new Map();
let webRequestListeners = null;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentExtensionOrigin() {
  try {
    return String(globalThis.chrome?.runtime?.getURL?.('') || '').replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function canonicalUrlKey(value) {
  try {
    const url = new URL(String(value ?? ''));
    url.hash = '';
    return url.toString();
  } catch {
    return String(value ?? '').trim();
  }
}

function belongsToExtension(details, extensionOrigin) {
  if (!extensionOrigin) return false;
  const initiator = String(details?.initiator || '').replace(/\/+$/, '');
  if (!initiator) return false;
  return initiator === extensionOrigin;
}

function attachObservationKey(observation, value) {
  const key = canonicalUrlKey(value);
  if (!key || observation.keys.has(key)) return;
  observation.keys.add(key);
  let observers = pendingRedirectObservations.get(key);
  if (!observers) {
    observers = new Set();
    pendingRedirectObservations.set(key, observers);
  }
  observers.add(observation);
}

function releaseWebRequestListeners() {
  const listeners = webRequestListeners;
  if (!listeners) return;
  webRequestListeners = null;
  const webRequest = globalThis.chrome?.webRequest;
  try {
    if (listeners.redirect && webRequest?.onBeforeRedirect?.removeListener) {
      webRequest.onBeforeRedirect.removeListener(listeners.redirect);
    }
  } catch {
    // The extension context may be unloading.
  }
  try {
    if (listeners.error && webRequest?.onErrorOccurred?.removeListener) {
      webRequest.onErrorOccurred.removeListener(listeners.error);
    }
  } catch {
    // The extension context may be unloading.
  }
}

function stopObservation(observation) {
  for (const key of observation.keys) {
    const observers = pendingRedirectObservations.get(key);
    if (!observers) continue;
    observers.delete(observation);
    if (observers.size === 0) pendingRedirectObservations.delete(key);
  }
  observation.keys.clear();
  if (pendingRedirectObservations.size === 0) releaseWebRequestListeners();
}

function ensureWebRequestListener() {
  if (webRequestListeners) return true;
  const webRequest = globalThis.chrome?.webRequest;
  if (!webRequest?.onBeforeRedirect?.addListener) return false;
  const redirectListener = (details) => {
    if (!details?.url || !details?.redirectUrl) return;
    const observers = pendingRedirectObservations.get(canonicalUrlKey(details.url));
    if (!observers || observers.size === 0) return;
    const extensionOrigin = currentExtensionOrigin();
    if (!belongsToExtension(details, extensionOrigin)) return;
    for (const observation of [...observers]) {
      const target = String(details.redirectUrl);
      if (!observation.targets.includes(target)) observation.targets.push(target);
      // Keep observing the next hop in a multi-hop redirect chain, for
      // example origin -> same-site CDN -> external object storage.
      attachObservationKey(observation, target);
    }
  };
  const errorListener = (details) => {
    if (!details?.url || !details?.error) return;
    const observers = pendingRedirectObservations.get(canonicalUrlKey(details.url));
    if (!observers || observers.size === 0) return;
    const extensionOrigin = currentExtensionOrigin();
    if (!belongsToExtension(details, extensionOrigin)) return;
    for (const observation of [...observers]) {
      if (!observation.errors.includes(details.error)) observation.errors.push(String(details.error));
    }
  };
  try {
    // Site-auth preflight rules are HTTPS-only. Listeners exist only while a
    // preflight observation is pending and are removed when the last one
    // stops, so unrelated browsing is never monitored at idle.
    webRequest.onBeforeRedirect.addListener(redirectListener, { urls: ['https://*/*'] });
    let installedError = null;
    if (webRequest.onErrorOccurred?.addListener) {
      try {
        webRequest.onErrorOccurred.addListener(errorListener, { urls: ['https://*/*'] });
        installedError = errorListener;
      } catch {
        installedError = null;
      }
    }
    webRequestListeners = { redirect: redirectListener, error: installedError };
    return true;
  } catch {
    return false;
  }
}

function beginRedirectObservation(url) {
  if (!ensureWebRequestListener()) return null;
  const observation = { url, targets: [], errors: [], keys: new Set() };
  attachObservationKey(observation, url);
  return {
    observation,
    stop() {
      stopObservation(observation);
    }
  };
}

async function permissionContains(permissions, request) {
  try {
    if (typeof permissions?.contains !== 'function') return false;
    return Boolean(await permissions.contains(request));
  } catch {
    return false;
  }
}

function patternCoversOrigin(pattern, originUrl) {
  try {
    const raw = String(pattern || '');
    if (raw === '<all_urls>') return originUrl.protocol === 'https:' || originUrl.protocol === 'http:';
    const match = /^(\*|https?|file|ftp):\/\/([^/]+)(\/.*)?$/i.exec(raw);
    if (!match) return false;
    const scheme = match[1].toLowerCase();
    const hostPattern = match[2].toLowerCase();
    if (scheme !== '*' && `${scheme}:` !== originUrl.protocol) return false;
    const hostname = originUrl.hostname.toLowerCase();
    if (hostPattern === '*') return true;
    if (hostPattern.startsWith('*.')) {
      const base = hostPattern.slice(2);
      return hostname === base || hostname.endsWith(`.${base}`);
    }
    const portMatch = /^(.*):(\d+)$/.exec(hostPattern);
    const baseHost = portMatch ? portMatch[1] : hostPattern;
    if (hostname !== baseHost) return false;
    if (!portMatch) return true;
    const originPort = originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80');
    return portMatch[2] === originPort;
  } catch {
    return false;
  }
}

async function originPermissionGranted(permissions, origin) {
  if (await permissionContains(permissions, { origins: [`${origin}/*`] })) return true;
  try {
    if (typeof permissions?.getAll !== 'function') return false;
    const all = await permissions.getAll();
    const originUrl = new URL(origin);
    const patterns = Array.isArray(all?.origins) ? all.origins : [];
    return patterns.some((pattern) => patternCoversOrigin(pattern, originUrl));
  } catch {
    return false;
  }
}

function hasControlChar(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function parseHttpUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw || hasControlChar(raw) || /[\s]/.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  return url;
}

/**
 * Normalize user input to a canonical HTTPS origin. Paths, queries and
 * fragments are discarded; credentials are rejected. Plain HTTP is rejected
 * for all hosts (including loopback) so site credentials and signed URLs are
 * never sent over clear text.
 */
export function normalizeSiteOrigin(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('请填写站点地址，例如 https://civitai.com。');
  if (hasControlChar(raw)) throw new Error('站点地址包含非法字符。');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('站点地址格式不正确。');
  }
  if (url.protocol !== 'https:') {
    throw new Error('站点授权仅支持 HTTPS；禁止通过明文 HTTP 发送凭据。');
  }
  if (url.username || url.password) {
    throw new Error('站点地址不得包含用户名或密码。');
  }
  return url.origin;
}

/**
 * Optional host permission patterns needed to read the final redirect URL in a
 * fetch preflight. The exact origin pattern is always included. Same-site
 * subdomains are OFF by default and requested only when the user explicitly
 * opts in (for example b2.civitai.com). IP literals and loopback hosts never get
 * a wildcard pattern.
 */
export function originPermissionPatterns(origin, { includeSubdomains = false } = {}) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return [];
  }
  const patterns = [`${url.origin}/*`];
  const host = url.hostname.toLowerCase();
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (includeSubdomains && !isIp && !isLoopback && host.includes('.')) {
    patterns.push(`${url.protocol}//*.${host}/*`);
  }
  return [...new Set(patterns)];
}

export function validateSiteAuthRule(input, { allowEmptyToken = false } = {}) {
  const origin = normalizeSiteOrigin(input?.origin);
  if (input?.authType === 'header') {
    throw new Error('自定义认证请求头模式因跨域重定向可能转发凭据已暂时禁用；请使用 Bearer Token。');
  }
  const authType = 'bearer';
  const headerName = 'Authorization';
  let token = String(input?.token ?? '').trim();
  if (!token && !allowEmptyToken) {
    throw new Error('请填写站点令牌（Token）。');
  }
  if (token) {
    if (token.length < MIN_TOKEN_LENGTH) throw new Error('站点令牌不能为空。');
    if (token.length > MAX_TOKEN_LENGTH) throw new Error('站点令牌过长。');
    if (hasControlChar(token)) throw new Error('站点令牌不得包含换行或控制字符。');
    if (/\s/.test(token)) {
      throw new Error('Bearer Token 不得包含空白字符。');
    }
  }
  const includeSubdomains = input?.includeSubdomains === true;
  return { origin, authType, headerName, token, includeSubdomains };
}

export async function loadSiteAuthRules(storage = globalThis.chrome?.storage?.local) {
  if (!storage || typeof storage.get !== 'function') return [];
  let stored;
  try {
    stored = await storage.get({ [SITE_AUTH_KEY]: [] });
  } catch {
    return [];
  }
  const rawList = Array.isArray(stored?.[SITE_AUTH_KEY]) ? stored[SITE_AUTH_KEY] : [];
  const rules = [];
  for (const raw of rawList) {
    if (rules.length >= MAX_SITE_AUTH_RULES) break;
    try {
      const rule = validateSiteAuthRule(raw, { allowEmptyToken: true });
      if (!rule.token) continue;
      if (rules.some((item) => item.origin === rule.origin)) continue;
      rules.push(rule);
    } catch {
      // Ignore malformed stored entries rather than breaking the settings page.
    }
  }
  return rules;
}

export async function saveSiteAuthRules(rules, storage = globalThis.chrome?.storage?.local) {
  if (!storage || typeof storage.set !== 'function') {
    throw new Error('当前环境无法保存站点授权。');
  }
  const clean = [];
  for (const raw of Array.isArray(rules) ? rules : []) {
    const rule = validateSiteAuthRule(raw);
    const index = clean.findIndex((item) => item.origin === rule.origin);
    if (index >= 0) clean[index] = rule;
    else clean.push(rule);
  }
  if (clean.length > MAX_SITE_AUTH_RULES) {
    throw new Error(`站点授权最多保存 ${MAX_SITE_AUTH_RULES} 条。`);
  }
  await storage.set({ [SITE_AUTH_KEY]: clean });
  return clean;
}

export function findSiteAuthRule(rules, url) {
  const parsed = parseHttpUrl(url);
  if (!parsed) return null;
  const origin = parsed.origin;
  return (Array.isArray(rules) ? rules : []).find((rule) => rule?.origin === origin) || null;
}

export function buildAuthHeader(rule) {
  if (!rule || typeof rule !== 'object') throw new Error('站点授权规则无效。');
  if (rule.authType && rule.authType !== 'bearer') {
    throw new Error('自定义认证请求头模式已禁用；仅支持经过验证的 Bearer Token。');
  }
  const token = String(rule.token ?? '');
  if (!token || hasControlChar(token)) throw new Error('站点令牌无效。');
  return { name: 'Authorization', value: `Bearer ${token}` };
}

function looksLikeLoginUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.toLowerCase();
    const host = url.hostname.toLowerCase();
    if (/\/(?:login|signin|sign-in|auth|oauth|authorize|account)(?:\/|$)/.test(path)) return true;
    if (host.startsWith('auth.') || host.includes('.auth.')) return true;
    return false;
  } catch {
    return true;
  }
}

function isHtmlContentType(contentType) {
  const value = String(contentType || '').toLowerCase();
  return value.includes('text/html') || value.includes('application/xhtml');
}

function failure(reason, message, extra = {}) {
  return {
    ok: false,
    reason,
    browserFallback: true,
    message,
    ...extra
  };
}

function statusFailure(status) {
  if (status === 401) {
    return failure('auth-required', '站点要求登录或授权（HTTP 401）。请检查站点授权令牌，或使用浏览器原生下载。', { status });
  }
  if (status === 403) {
    return failure('auth-forbidden', '站点拒绝访问（HTTP 403）。令牌可能无效或过期、无权下载该资源，或临时链接已失效；可使用浏览器原生下载。', { status });
  }
  if (status === 404 || status === 410) {
    return failure('link-expired', `下载链接不存在或已失效（HTTP ${status}）。请重新获取下载链接，或使用浏览器原生下载。`, { status });
  }
  if (!status) {
    return failure('auth-response-unreadable', '无法读取站点响应（可能缺少站点访问权限或被跨域策略阻止）。未提交 aria2；可使用浏览器原生下载。', { status });
  }
  return failure('auth-http-error', `站点授权预检返回 HTTP ${status}。未提交 aria2；可使用浏览器原生下载。`, { status });
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // The response is intentionally abandoned after headers are inspected.
  }
}

async function readPreflight(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 15000));
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      credentials: 'omit',
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal
    });
    const info = {
      status: Number(response?.status) || 0,
      finalUrl: String(response?.url || url),
      contentType: String(response?.headers?.get?.('content-type') || ''),
      contentDisposition: String(response?.headers?.get?.('content-disposition') || '')
    };
    await cancelBody(response);
    return { response: info };
  } catch (error) {
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

function dispositionField(info) {
  const header = String(info?.contentDisposition || '');
  return contentDispositionFileName(header) ? { contentDisposition: header } : {};
}

async function probePublicContentDisposition(url, { fetchImpl, permissions, timeoutMs }) {
  if (typeof fetchImpl !== 'function' || !decodedUrlFileName(url)) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!(await originPermissionGranted(permissions, parsed.origin))) return '';
  const limit = Math.min(Math.max(1000, Number(timeoutMs) || 6000), 6000);
  const result = await readPreflight(fetchImpl, url, { Accept: '*/*', Range: 'bytes=0-0' }, limit);
  if (result.error) return '';
  const info = result.response;
  if (!info || info.status < 200 || info.status >= 300) return '';
  if (isHtmlContentType(info.contentType) || looksLikeLoginUrl(info.finalUrl)) return '';
  const header = String(info.contentDisposition || '');
  return contentDispositionFileName(header) ? header : '';
}

function describeNetworkError(errors = []) {
  const code = errors.find((item) => /^net::ERR_[A-Z0-9_]+$/.test(String(item || '')));
  if (!code) return '';
  const text = String(code);
  if (text.includes('NAME_NOT_RESOLVED') || text.includes('NAME_RESOLUTION_FAILED')) return `DNS 解析失败（${text}）`;
  if (text.includes('PROXY_CONNECTION_FAILED') || text.includes('TUNNEL_CONNECTION_FAILED')) return `代理连接失败（${text}）`;
  if (text.includes('CERT_') || text.includes('SSL_')) return `TLS 证书或安全连接失败（${text}）`;
  if (text.includes('TIMED_OUT')) return `连接超时（${text}）`;
  if (text.includes('CONNECTION_')) return `网络连接失败（${text}）`;
  if (text.includes('BLOCKED_BY_CLIENT') || text.includes('BLOCKED_BY_RESPONSE')) return `请求被拦截（${text}）`;
  return `网络请求失败（${text}）`;
}

async function classifyPreflightFailure({ targets = [], errors = [], rule, permissions, canObserve }) {
  const seenOrigins = new Set();
  const missingOrigins = [];
  for (const target of targets) {
    const parsed = parseHttpUrl(target);
    if (!parsed) continue;
    if (parsed.protocol !== 'https:') {
      return failure('auth-insecure-redirect', '站点重定向到明文 HTTP，已拒绝提交 aria2；请使用浏览器原生下载。');
    }
    if (looksLikeLoginUrl(target)) {
      return failure('auth-login-required', '站点跳转到登录/认证页面而不是文件（可能需要登录授权或令牌无效）。未提交 aria2；可使用浏览器原生下载。');
    }
    if (parsed.origin === rule.origin || seenOrigins.has(parsed.origin)) continue;
    seenOrigins.add(parsed.origin);
    if (!(await originPermissionGranted(permissions, parsed.origin))) {
      missingOrigins.push(parsed.origin);
    }
  }
  if (missingOrigins.length > 0) {
    const cdnOrigin = missingOrigins[0];
    let cdnHost = cdnOrigin;
    try { cdnHost = new URL(cdnOrigin).hostname; } catch {}
    return failure(
      'cdn-permission-required',
      `站点跳转到 CDN 域名 ${cdnHost}，但扩展尚未获得该域名的访问权限。请点击“允许访问 CDN 域名”并确认浏览器授权后重试；未提交 aria2。`,
      { cdnOrigin, cdnHost, missingOrigins }
    );
  }
  if (!canObserve) {
    return failure(
      'cdn-permission-discovery-required',
      '站点授权预检失败：无法确认是否因跳转到其他 CDN 域名而被跨域策略阻止。请点击“启用 CDN 域名检测”并确认浏览器授权后重试；未提交 aria2；也可使用浏览器原生下载。',
      { needsWebRequestPermission: true }
    );
  }
  const networkDetail = describeNetworkError(errors);
  return failure(
    'auth-network-error',
    `站点授权预检网络请求失败${networkDetail ? `：${networkDetail}` : '（可能为 DNS、TLS、代理、连接中断或站点跨域策略）'}。未提交 aria2；可使用浏览器原生下载。`
  );
}

/**
 * Resolve a URL that matches a configured site-auth rule into a submission
 * decision for aria2.
 *
 * Returns { ok: true, url, options, mode } when it is safe to submit `url`
 * (always without any credential header) or { ok: false, reason, message,
 * browserFallback: true } when the caller must keep/use browser-native
 * download instead.
 */
export async function resolveAuthorizedDownload(url, {
  rules = null,
  fetchImpl = globalThis.fetch,
  permissions = globalThis.chrome?.permissions,
  timeoutMs = 15000,
  checkContentDisposition = false
} = {}) {
  const parsed = parseHttpUrl(url);
  if (!parsed) {
    return failure('invalid-url', '下载链接格式不正确。未提交 aria2。');
  }
  const activeRules = rules ?? await loadSiteAuthRules();
  const rule = findSiteAuthRule(activeRules, url);
  if (!rule) {
    if (checkContentDisposition) {
      const header = await probePublicContentDisposition(url, { fetchImpl, permissions, timeoutMs });
      if (header) return { ok: true, url, options: {}, mode: 'public', contentDisposition: header };
    }
    return { ok: true, url, options: {}, mode: 'public' };
  }
  if (typeof fetchImpl !== 'function') {
    return failure('auth-unavailable', '当前环境无法执行站点授权预检。未提交 aria2；可使用浏览器原生下载。');
  }

  const permissionGranted = await originPermissionGranted(permissions, rule.origin);
  if (!permissionGranted) {
    return failure('auth-permission-required', '尚未授予该站点的访问权限。请在设置页重新保存站点授权并允许访问该站点；未提交 aria2。');
  }

  let auth;
  try {
    auth = buildAuthHeader(rule);
  } catch {
    return failure('auth-invalid-rule', '站点授权规则无效。请在设置页重新保存站点授权；未提交 aria2。');
  }

  const canObserve = await permissionContains(permissions, { permissions: ['webRequest'] });
  const runPreflight = async (headers) => {
    const watcher = canObserve ? beginRedirectObservation(url) : null;
    const result = await readPreflight(fetchImpl, url, headers, timeoutMs);
    let targets = [];
    let errors = [];
    if (watcher) {
      if (result.error) await delay(250);
      targets = [...watcher.observation.targets];
      errors = [...watcher.observation.errors];
      watcher.stop();
    }
    return { result, targets, errors };
  };

  const originalPath = parsed.pathname || '/';
  const acceptableForAria2 = (info) => {
    if (!info || info.status < 200 || info.status >= 300) return null;
    const final = parseHttpUrl(info.finalUrl);
    if (!final || final.protocol !== 'https:') return null;
    if (looksLikeLoginUrl(info.finalUrl)) return null;
    const html = isHtmlContentType(info.contentType);
    if (html && (final.origin !== rule.origin || !/\.html?$/i.test(originalPath))) return null;
    return final;
  };

  // Try without any credential first. This keeps public downloads on an
  // auth-configured site on aria2 and avoids sending the token when the server
  // does not need it. Login pages and HTML error pages are never accepted.
  const anonymous = await runPreflight({
    Accept: '*/*',
    Range: 'bytes=0-0'
  });
  if (!anonymous.result.error) {
    const anonymousFinal = acceptableForAria2(anonymous.result.response);
    if (anonymousFinal) {
      return {
        ok: true,
        url: anonymous.result.response.finalUrl,
        options: {},
        mode: anonymousFinal.origin === rule.origin ? 'public' : 'public-redirect',
        finalOrigin: anonymousFinal.origin,
        status: anonymous.result.response.status,
        ...dispositionField(anonymous.result.response)
      };
    }
  }

  const headers = { Accept: '*/*', Range: 'bytes=0-0' };
  headers[auth.name] = auth.value;
  const authorized = await runPreflight(headers);
  if (authorized.result.error) {
    if (authorized.result.error?.name === 'AbortError') {
      return failure('auth-timeout', '站点授权预检超时。未提交 aria2；可使用浏览器原生下载。');
    }
    return classifyPreflightFailure({
      targets: authorized.targets,
      errors: authorized.errors,
      rule,
      permissions,
      canObserve
    });
  }

  const first = authorized.result.response;
  const firstFinal = parseHttpUrl(first.finalUrl);
  if (!firstFinal) {
    return failure('auth-response-unreadable', '站点授权预检返回了无法识别的地址。未提交 aria2；可使用浏览器原生下载。', { status: first.status });
  }
  if (firstFinal.protocol !== 'https:') {
    return failure('auth-insecure-redirect', '站点重定向到明文 HTTP，已拒绝提交 aria2；请使用浏览器原生下载。', { status: first.status });
  }
  const firstOrigin = firstFinal.origin;
  const crossOrigin = firstOrigin !== rule.origin;
  if (first.status < 200 || first.status >= 300) {
    if (looksLikeLoginUrl(first.finalUrl) || (isHtmlContentType(first.contentType) && crossOrigin)) {
      return failure('auth-login-required', '站点返回登录/错误页面而不是文件（可能需要登录授权或令牌无效）。未提交 aria2；可使用浏览器原生下载。', { status: first.status });
    }
    if ((first.status === 401 || first.status === 403) && crossOrigin) {
      return failure(
        'signed-link-expired',
        `CDN 签名下载地址被拒绝（HTTP ${first.status}）：签名可能已过期或无效，或该 CDN 需要额外授权。请重新获取下载链接，或使用浏览器原生下载。未提交 aria2。`,
        { status: first.status, finalOrigin: firstOrigin }
      );
    }
    return statusFailure(first.status);
  }
  if (isHtmlContentType(first.contentType) && crossOrigin) {
    return failure('auth-login-required', '站点返回 HTML 登录/错误页面而不是文件（可能需要登录授权或令牌无效）。未提交 aria2；可使用浏览器原生下载。', { status: first.status });
  }
  if (looksLikeLoginUrl(first.finalUrl)) {
    return failure('auth-login-required', '站点跳转到登录页面而不是文件（需要登录授权或令牌无效）。未提交 aria2；可使用浏览器原生下载。', { status: first.status });
  }

  if (firstOrigin !== rule.origin) {
    // Fetch follows redirects with Authorization only on the configured origin
    // and strips it on cross-origin hops. The target was therefore already
    // fetched anonymously, so aria2 can receive this credential-free URL.
    return {
      ok: true,
      url: first.finalUrl,
      options: {},
      mode: 'redirect',
      finalOrigin: firstOrigin,
      status: first.status,
      ...dispositionField(first)
    };
  }

  // Same-origin response. If the authorized request redirected to a different
  // path on the same origin, check whether that final URL works anonymously.
  if (first.finalUrl !== parsed.toString()) {
    const recheck = await readPreflight(fetchImpl, first.finalUrl, {
      Accept: '*/*',
      Range: 'bytes=0-0'
    }, timeoutMs);
    if (!recheck.error) {
      const secondFinal = acceptableForAria2(recheck.response);
      if (secondFinal) {
        return {
          ok: true,
          url: recheck.response.finalUrl,
          options: {},
          mode: secondFinal.origin === rule.origin ? 'anonymous-same-origin' : 'redirect',
          finalOrigin: secondFinal.origin,
          status: recheck.response.status,
          ...dispositionField(recheck.response)
        };
      }
    }
  }

  return failure(
    'auth-direct-not-interceptable',
    '该站点直接从原站点返回需要认证的文件；为避免把授权令牌转发给可能的跨域重定向目标，FastDownload 不会将令牌交给 aria2。请使用浏览器原生下载，或使用站点提供的临时签名下载地址。',
    { status: first.status, finalOrigin: firstOrigin }
  );
}

/**
 * Classify aria2 task failures that indicate missing/invalid site authorization
 * so UI and auto-intercept can explain the failure and fall back to the browser.
 */
export function classifyAria2AuthError(task) {
  const code = String(task?.errorCode ?? '').trim();
  const message = String(task?.errorMessage ?? '');
  const statusMatch = /\bstatus=(\d{3})\b/i.exec(message);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
  if (code === '24' || httpStatus === 401 || /authorization failed|\b401\b|unauthor/i.test(message)) {
    return {
      kind: 'auth-required',
      status: 401,
      message: '站点要求登录或授权（HTTP 401）。请配置站点授权令牌，或使用浏览器原生下载。'
    };
  }
  if (httpStatus === 403 || /\bforbidden\b|\b403\b/i.test(message)) {
    return {
      kind: 'auth-forbidden',
      status: 403,
      message: '站点拒绝访问（HTTP 403）：令牌可能无效或过期、无权下载该资源，或临时下载链接已失效；可使用浏览器原生下载。'
    };
  }
  if (httpStatus === 404 || httpStatus === 410 || code === '3') {
    return {
      kind: 'link-expired',
      status: httpStatus || 404,
      message: '下载链接不存在或已失效（HTTP 404/410）。请重新获取下载链接，或使用浏览器原生下载。'
    };
  }
  return null;
}

export function siteAuthOriginSummary(rule) {
  if (!rule || typeof rule !== 'object') return '';
  try {
    const origin = normalizeSiteOrigin(rule.origin);
    return `${origin} · Bearer Token`;
  } catch {
    return '';
  }
}
