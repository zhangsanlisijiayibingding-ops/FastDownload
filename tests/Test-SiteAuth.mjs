import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SITE_AUTH_KEY,
  buildAuthHeader,
  classifyAria2AuthError,
  findSiteAuthRule,
  loadSiteAuthRules,
  normalizeSiteOrigin,
  originPermissionPatterns,
  resolveAuthorizedDownload,
  saveSiteAuthRules,
  validateSiteAuthRule
} from '../extension/lib/site-auth.js';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('[PASS] ' + name);
  } catch (error) {
    failed += 1;
    console.log('[FAIL] ' + name + ' - ' + error.message);
  }
}

const TOKEN = 'fd-site-token-DO-NOT-LEAK-7f3a9c';
const ORIGIN = 'https://civitai.com';

function response({ status = 200, url = ORIGIN + '/api/download/models/1', contentType = 'application/octet-stream', body = 'abcdef', contentDisposition = '' } = {}) {
  const bytes = new TextEncoder().encode(body);
  const headers = new Headers({ 'content-type': contentType });
  if (contentDisposition) headers.set('content-disposition', contentDisposition);
  return {
    status,
    url,
    headers,
    body: {
      async cancel() {}
    },
    bytes
  };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    return await handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

function fakePermissions(granted = [ORIGIN + '/*'], grantedPermissions = []) {
  const originSet = new Set(granted);
  const permissionSet = new Set(grantedPermissions);
  return {
    async contains({ origins = [], permissions = [] } = {}) {
      return origins.every((origin) => originSet.has(origin)) &&
        permissions.every((permission) => permissionSet.has(permission));
    }
  };
}

function mockStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(defaults) {
      const out = {};
      for (const [key, value] of Object.entries(defaults || {})) {
        out[key] = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : value;
      }
      return out;
    },
    async set(patch) {
      Object.assign(data, patch);
    }
  };
}

function assertNoToken(value) {
  assert.ok(!JSON.stringify(value).includes(TOKEN), 'token leaked: ' + JSON.stringify(value));
}

const RULE = validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: TOKEN });

await test('normalizeSiteOrigin accepts HTTPS only and rejects plaintext HTTP for all hosts', () => {
  assert.equal(normalizeSiteOrigin('https://civitai.com/models/599757?x=1#frag'), 'https://civitai.com');
  assert.equal(normalizeSiteOrigin('  https://CIVITAI.com:443/api  '), 'https://civitai.com');
  assert.equal(normalizeSiteOrigin('https://127.0.0.1:19500/download'), 'https://127.0.0.1:19500');
  assert.equal(normalizeSiteOrigin('https://localhost:19500'), 'https://localhost:19500');
  assert.throws(() => normalizeSiteOrigin('http://127.0.0.1:19500/download'), /HTTPS/);
  assert.throws(() => normalizeSiteOrigin('http://localhost:19500'), /HTTPS/);
  assert.throws(() => normalizeSiteOrigin('http://civitai.com'), /HTTPS/);
  assert.throws(() => normalizeSiteOrigin('ftp://civitai.com'));
  assert.throws(() => normalizeSiteOrigin('https://user:pass@civitai.com'));
  assert.throws(() => normalizeSiteOrigin(''));
});

await test('site auth rules default to exact origin; subdomains require explicit opt-in', () => {
  assert.deepEqual(originPermissionPatterns('https://civitai.com'), ['https://civitai.com/*']);
  assert.deepEqual(originPermissionPatterns('https://civitai.com', { includeSubdomains: true }), [
    'https://civitai.com/*',
    'https://*.civitai.com/*'
  ]);
  assert.deepEqual(originPermissionPatterns('https://civitai.com', { includeSubdomains: false }), ['https://civitai.com/*']);
  assert.deepEqual(originPermissionPatterns('https://127.0.0.1:19500', { includeSubdomains: true }), ['https://127.0.0.1:19500/*']);
  assert.deepEqual(originPermissionPatterns('https://localhost:19500', { includeSubdomains: true }), ['https://localhost:19500/*']);
});

await test('validateSiteAuthRule disables custom headers and defaults subdomains off', () => {
  assert.deepEqual(RULE, {
    origin: ORIGIN,
    authType: 'bearer',
    headerName: 'Authorization',
    token: TOKEN,
    includeSubdomains: false
  });
  const explicitSubdomains = validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: TOKEN, includeSubdomains: true });
  assert.equal(explicitSubdomains.includeSubdomains, true);
  assert.throws(() => validateSiteAuthRule({ origin: ORIGIN, authType: 'header', headerName: 'X-API-Key', token: 'abc123' }), /暂时禁用|禁用/);
  assert.throws(() => validateSiteAuthRule({ origin: ORIGIN, authType: 'header', headerName: 'Cookie', token: 'x' }), /禁用/);
  assert.throws(() => validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: 'has space' }));
  assert.throws(() => validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: 'line\nbreak' }));
  assert.throws(() => validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: '' }));
  assert.equal(validateSiteAuthRule({ origin: ORIGIN, authType: 'bearer', token: '' }, { allowEmptyToken: true }).token, '');
});

await test('rules persist only in chrome.storage.local and legacy custom-header rules are dropped', async () => {
  const storage = mockStorage();
  const saved = await saveSiteAuthRules([RULE, { ...RULE, token: 'second' }, { origin: ORIGIN, authType: 'bearer', token: TOKEN }], storage);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].token, TOKEN);
  assert.equal(saved[0].includeSubdomains, false);
  assert.deepEqual(Object.keys(storage.data), [SITE_AUTH_KEY]);
  const loaded = await loadSiteAuthRules(storage);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].origin, ORIGIN);
  storage.data[SITE_AUTH_KEY] = [
    RULE,
    { origin: 'https://legacy.example', authType: 'header', headerName: 'X-API-Key', token: TOKEN, includeSubdomains: true },
    { origin: 'bad', token: 'x' },
    { origin: ORIGIN, token: '' }
  ];
  const cleaned = await loadSiteAuthRules(storage);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].origin, ORIGIN);
  const source = fs.readFileSync(path.join(process.cwd(), 'extension', 'lib', 'site-auth.js'), 'utf8');
  assert.ok(!/storage\.sync/.test(source), 'site-auth must not use storage.sync');
  assert.match(source, /chrome\.storage\.local/);
});

await test('findSiteAuthRule matches only the exact configured HTTPS origin', () => {
  const rules = [RULE, validateSiteAuthRule({ origin: 'https://127.0.0.1:19500', authType: 'bearer', token: TOKEN })];
  assert.equal(findSiteAuthRule(rules, 'https://civitai.com/api/download/models/2620790?type=Model'), RULE);
  assert.equal(findSiteAuthRule(rules, 'https://b2.civitai.com/file/x'), null);
  assert.equal(findSiteAuthRule(rules, 'https://civitai.com.evil.example/api'), null);
  assert.equal(findSiteAuthRule(rules, 'http://civitai.com/api'), null);
  assert.equal(findSiteAuthRule(rules, 'http://127.0.0.1:19500/file'), null);
  assert.equal(findSiteAuthRule(rules, 'https://127.0.0.1:19500/file'), rules[1]);
  assert.equal(findSiteAuthRule(rules, 'https://127.0.0.1:19501/file'), null);
  assert.equal(findSiteAuthRule(rules, 'not-a-url'), null);
});

await test('buildAuthHeader supports only Bearer and rejects legacy custom header rules', () => {
  assert.deepEqual(buildAuthHeader(RULE), { name: 'Authorization', value: 'Bearer ' + TOKEN });
  assert.throws(() => buildAuthHeader({ origin: ORIGIN, authType: 'header', headerName: 'X-API-Key', token: 'abc123' }), /禁用/);
});

await test('legacy custom-header rules fail closed before any network request', async () => {
  const legacy = { origin: ORIGIN, authType: 'header', headerName: 'X-API-Key', token: TOKEN, includeSubdomains: false };
  const fetchImpl = fakeFetch(() => { throw new Error('fetch should not be called'); });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [legacy], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth-invalid-rule');
  assert.equal(result.browserFallback, true);
  assert.equal(fetchImpl.calls.length, 0);
  assertNoToken(result);
});

await test('public URLs bypass all site-auth preflight work', async () => {
  const fetchImpl = fakeFetch(() => { throw new Error('fetch should not be called'); });
  const result = await resolveAuthorizedDownload('https://example.com/file.bin', { rules: [RULE], fetchImpl, permissions: fakePermissions([]) });
  assert.deepEqual(result, { ok: true, url: 'https://example.com/file.bin', options: {}, mode: 'public' });
  assert.equal(fetchImpl.calls.length, 0);
  assertNoToken(result);
});

await test('public URLs on permitted origins honor server Content-Disposition before URL filenames', async () => {
  const encodedUrl = 'https://example.com/files/%E6%B5%8B%E8%AF%95.txt';
  const fetchImpl = fakeFetch((url) => {
    assert.equal(url, encodedUrl);
    return response({
      status: 206,
      url: encodedUrl,
      contentDisposition: 'attachment; filename="server-name.txt"'
    });
  });
  const bypassed = await resolveAuthorizedDownload(encodedUrl, {
    rules: [RULE], fetchImpl, permissions: fakePermissions([]), checkContentDisposition: true
  });
  assert.deepEqual(bypassed, { ok: true, url: encodedUrl, options: {}, mode: 'public' });
  assert.equal(fetchImpl.calls.length, 0);

  const found = await resolveAuthorizedDownload(encodedUrl, {
    rules: [RULE], fetchImpl, permissions: fakePermissions(['https://example.com/*']), checkContentDisposition: true
  });
  assert.equal(found.ok, true);
  assert.equal(found.url, encodedUrl);
  assert.equal(found.contentDisposition, 'attachment; filename="server-name.txt"');
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].init.credentials, 'omit');
  assert.equal(fetchImpl.calls[0].init.headers.Range, 'bytes=0-0');

  const plainUrl = 'https://example.com/files/plain.txt';
  const plain = await resolveAuthorizedDownload(plainUrl, {
    rules: [RULE], fetchImpl, permissions: fakePermissions(['https://example.com/*']), checkContentDisposition: true
  });
  assert.deepEqual(plain, { ok: true, url: plainUrl, options: {}, mode: 'public' });
  assert.equal(fetchImpl.calls.length, 1, 'no extra probe when URL does not need decoded filename');
});

await test('auth preflight propagates server Content-Disposition filename header', async () => {
  const header = "attachment; filename*=UTF-8''%E6%9C%8D%E5%8A%A1%E5%99%A8.txt";
  const fetchImpl = fakeFetch((url) => response({
    status: 206,
    url,
    contentType: 'application/octet-stream',
    contentDisposition: header
  }));
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, true);
  assert.equal(result.contentDisposition, header);
  assert.equal(fetchImpl.calls.length, 1);
});

await test('missing optional host permission fails before any network request', async () => {
  const fetchImpl = fakeFetch(() => { throw new Error('fetch should not be called'); });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl, permissions: fakePermissions([])
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth-permission-required');
  assert.equal(result.browserFallback, true);
  assert.equal(fetchImpl.calls.length, 0);
  assertNoToken(result);
});

await test('401 and 403 responses return explicit browser fallback without leaking token', async () => {
  for (const status of [401, 403]) {
    const fetchImpl = fakeFetch(() => response({ status, url: 'https://civitai.com/api/download/models/1', contentType: 'application/json' }));
    const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
      rules: [RULE], fetchImpl, permissions: fakePermissions()
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.equal(result.browserFallback, true);
    assert.ok(result.message.includes(String(status)));
    assert.equal(fetchImpl.calls.length, 2);
    assert.equal(fetchImpl.calls[0].init.headers.Authorization, undefined);
    assert.equal(fetchImpl.calls[1].init.headers.Authorization, 'Bearer ' + TOKEN);
    for (const call of fetchImpl.calls) {
      assert.equal(call.init.credentials, 'omit');
      assert.equal(call.init.redirect, 'follow');
      assert.equal(call.init.headers.Range, 'bytes=0-0');
    }
    assertNoToken(result);
  }
});

await test('public file on an auth-configured site is verified anonymously and avoids sending token', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    assert.equal(init.headers.Authorization, undefined);
    return response({ status: 206, url: 'https://civitai.com/public.bin', contentType: 'application/octet-stream' });
  });
  const result = await resolveAuthorizedDownload('https://civitai.com/public.bin', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://civitai.com/public.bin');
  assert.deepEqual(result.options, {});
  assert.equal(result.mode, 'public');
  assert.equal(fetchImpl.calls.length, 1);
  assertNoToken(result);
});

await test('404/410 expired links return link-expired guidance', async () => {
  for (const status of [404, 410]) {
    const fetchImpl = fakeFetch(() => response({ status, contentType: 'text/plain' }));
    const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
      rules: [RULE], fetchImpl, permissions: fakePermissions()
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'link-expired');
    assert.equal(result.browserFallback, true);
    assertNoToken(result);
  }
});

await test('cross-origin signed redirect yields credential-free final URL for aria2', async () => {
  const signedUrl = 'https://b2.civitai.com/file/model.safetensors?X-Amz-Signature=abc123';
  const fetchImpl = fakeFetch((url, init) => {
    if (init.headers.Authorization === undefined) {
      return response({ status: 401, url, contentType: 'application/json' });
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + TOKEN);
    return response({ status: 200, url: signedUrl, contentType: 'application/octet-stream' });
  });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/2620790', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, signedUrl);
  assert.deepEqual(result.options, {});
  assert.equal(result.mode, 'redirect');
  assert.equal(result.finalOrigin, 'https://b2.civitai.com');
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, undefined);
  assert.equal(fetchImpl.calls[1].init.headers.Authorization, 'Bearer ' + TOKEN);
  assertNoToken(result);
});

await test('plaintext HTTP redirect target is rejected before aria2 submission', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    if (init.headers.Authorization === undefined) {
      return response({ status: 401, url, contentType: 'application/json' });
    }
    return response({
      status: 200,
      url: 'http://cdn.example/file.bin?sig=simulated',
      contentType: 'application/octet-stream'
    });
  });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth-insecure-redirect');
  assert.equal(result.browserFallback, true);
  assert.equal(fetchImpl.calls.length, 2);
  assertNoToken(result);
});

await test('login HTML redirect is rejected instead of downloading a login page', async () => {
  const fetchImpl = fakeFetch(() => response({
    status: 200,
    url: 'https://auth.civitai.com/login?returnUrl=abc',
    contentType: 'text/html; charset=utf-8',
    body: '<html>login</html>'
  }));
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/2620790', {
    rules: [RULE], fetchImpl, permissions: fakePermissions([ORIGIN + '/*'])
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth-login-required');
  assert.equal(result.browserFallback, true);
  assertNoToken(result);

  const htmlError = fakeFetch(() => response({
    status: 200,
    url: 'https://cdn.other.example/error',
    contentType: 'text/html'
  }));
  const second = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl: htmlError, permissions: fakePermissions()
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'auth-login-required');
});

await test('same-origin direct authorized response is never handed to aria2 with token', async () => {
  const fetchImpl = fakeFetch((url, init) => {
    if (init.headers.Authorization === undefined) {
      return response({ status: 401, url, contentType: 'application/json' });
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + TOKEN);
    return response({ status: 206, url: ORIGIN + '/api/download/models/1', contentType: 'application/octet-stream' });
  });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'auth-direct-not-interceptable');
  assert.equal(result.browserFallback, true);
  assert.equal(fetchImpl.calls.length, 2);
  assertNoToken(result);
});

await test('same-origin redirect is rechecked anonymously before submission', async () => {
  const finalUrl = 'https://civitai.com/cdn/model.safetensors?X-Amz-Signature=abc123';
  const fetchImpl = fakeFetch((url, init, call) => {
    if (call === 1) {
      assert.equal(init.headers.Authorization, undefined);
      return response({ status: 401, url, contentType: 'application/json' });
    }
    if (call === 2) {
      assert.equal(init.headers.Authorization, 'Bearer ' + TOKEN);
      return response({ status: 200, url: finalUrl, contentType: 'application/octet-stream' });
    }
    assert.equal(url, finalUrl);
    assert.equal(init.headers.Authorization, undefined);
    return response({ status: 206, url: finalUrl, contentType: 'application/octet-stream' });
  });
  const result = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl, permissions: fakePermissions()
  });
  assert.equal(result.ok, true);
  assert.equal(result.url, finalUrl);
  assert.deepEqual(result.options, {});
  assert.equal(result.mode, 'anonymous-same-origin');
  assert.equal(fetchImpl.calls.length, 3);
  assertNoToken(result);
});

await test('preflight transport failure distinguishes missing discovery permission, network error and timeout', async () => {
  const network = fakeFetch(() => { throw new TypeError('Failed to fetch'); });
  const noDiscovery = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl: network, permissions: fakePermissions()
  });
  assert.equal(noDiscovery.ok, false);
  assert.equal(noDiscovery.reason, 'cdn-permission-discovery-required');
  assert.equal(noDiscovery.needsWebRequestPermission, true);
  assert.equal(noDiscovery.browserFallback, true);
  assertNoToken(noDiscovery);

  const withDiscovery = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl: network, permissions: fakePermissions([ORIGIN + '/*'], ['webRequest'])
  });
  assert.equal(withDiscovery.ok, false);
  assert.equal(withDiscovery.reason, 'auth-network-error');
  assert.equal(withDiscovery.browserFallback, true);
  assertNoToken(withDiscovery);

  const timeout = fakeFetch(() => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  });
  const timedOut = await resolveAuthorizedDownload('https://civitai.com/api/download/models/1', {
    rules: [RULE], fetchImpl: timeout, permissions: fakePermissions([ORIGIN + '/*'], ['webRequest']), timeoutMs: 1000
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'auth-timeout');
  assert.equal(timedOut.browserFallback, true);
});

await test('webRequest listener is lazy, HTTPS-filtered, extension-initiator-only and removed after preflight', async () => {
  const events = { added: [], removed: [] };
  let redirectListener = null;
  let errorListener = null;
  globalThis.chrome = {
    runtime: { getURL: () => 'chrome-extension://unit-test/' },
    webRequest: {
      onBeforeRedirect: {
        addListener: (fn, filter) => { redirectListener = fn; events.added.push(['redirect', filter]); },
        removeListener: (fn) => { if (fn === redirectListener) { redirectListener = null; events.removed.push('redirect'); } }
      },
      onErrorOccurred: {
        addListener: (fn, filter) => { errorListener = fn; events.added.push(['error', filter]); },
        removeListener: (fn) => { if (fn === errorListener) { errorListener = null; events.removed.push('error'); } }
      }
    }
  };
  try {
    const requestUrl = 'https://civitai.com/api/download/models/1';
    const sign = 'https://cdn.example/file.bin?sig=secret-own-target';
    const publicResult = await resolveAuthorizedDownload('https://example.com/file.bin', {
      rules: [RULE],
      fetchImpl: fakeFetch(() => { throw new Error('public URL must not fetch'); }),
      permissions: fakePermissions()
    });
    assert.equal(publicResult.ok, true);
    assert.equal(events.added.length, 0, 'public URL must not install webRequest listeners');

    const noDiscovery = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE],
      fetchImpl: fakeFetch(() => { throw new TypeError('Failed to fetch'); }),
      permissions: fakePermissions([ORIGIN + '/*'])
    });
    assert.equal(noDiscovery.reason, 'cdn-permission-discovery-required');
    assert.equal(events.added.length, 0, 'preflight without webRequest permission must not install listeners');

    let preflightCalls = 0;
    const fetchImpl = fakeFetch((url) => {
      preflightCalls += 1;
      assert.equal(typeof redirectListener, 'function');
      assert.equal(typeof errorListener, 'function');
      assert.equal(events.removed.length, (preflightCalls - 1) * 2, 'listeners must be released after each preflight');
      // Same URL but a page/unrelated initiator (or missing initiator) is ignored.
      redirectListener({ url, redirectUrl: 'https://page-target.example/x?sig=ignore-page', initiator: 'https://unrelated.example', tabId: 9 });
      redirectListener({ url, redirectUrl: 'https://no-initiator.example/x?sig=ignore-missing', initiator: '', tabId: 9 });
      errorListener({ url, error: 'net::ERR_BLOCKED_BY_CLIENT', initiator: 'https://unrelated.example', tabId: 9 });
      // Only the extension's own preflight request is accepted.
      redirectListener({ url, redirectUrl: sign, initiator: 'chrome-extension://unit-test', tabId: -1 });
      throw new TypeError('Failed to fetch');
    });
    const denied = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE],
      fetchImpl,
      permissions: fakePermissions([ORIGIN + '/*'], ['webRequest'])
    });
    assert.equal(denied.reason, 'cdn-permission-required');
    assert.equal(denied.cdnOrigin, 'https://cdn.example');
    assert.deepEqual(denied.missingOrigins, ['https://cdn.example']);
    assert.ok(!JSON.stringify(denied).includes('ignore-page'));
    assert.ok(!JSON.stringify(denied).includes('ignore-missing'));
    assert.ok(!JSON.stringify(denied).includes('page-target.example'));
    assert.ok(!JSON.stringify(denied).includes('no-initiator.example'));
    assert.ok(!JSON.stringify(denied).includes('secret-own-target'));
    assert.equal(preflightCalls, 2, 'anonymous + authorized preflight only');
    assert.equal(events.added.length, 4, 'two listeners per preflight, installed lazily');
    for (const [kind, filter] of events.added) {
      assert.ok(kind === 'redirect' || kind === 'error');
      assert.deepEqual(filter, { urls: ['https://*/*'] });
    }
    assert.equal(events.removed.length, 4, 'every listener is removed when observations finish');
    assert.equal(redirectListener, null);
    assert.equal(errorListener, null);
    assert.ok(!JSON.stringify(denied).includes(TOKEN));
  } finally {
    delete globalThis.chrome;
  }
});

await test('observed cross-origin CDN redirect requests exact CDN origin permission without leaking signed URL', async () => {
  let redirectListener = null;
  let errorListener = null;
  globalThis.chrome = {
    runtime: { getURL: () => 'chrome-extension://unit-test/' },
    webRequest: {
      onBeforeRedirect: { addListener: (fn) => { redirectListener = fn; } },
      onErrorOccurred: { addListener: (fn) => { errorListener = fn; } }
    }
  };
  try {
    const requestUrl = 'https://civitai.com/api/download/models/1?fileId=2503211';
    const sign = 'https://cdn.example/file.bin?sig=secret-should-not-leak';
    const fetchImpl = fakeFetch((url) => {
      redirectListener?.({ url, redirectUrl: sign, initiator: 'chrome-extension://unit-test' });
      throw new TypeError('Failed to fetch');
    });
    const denied = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE], fetchImpl, permissions: fakePermissions([ORIGIN + '/*'], ['webRequest'])
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'cdn-permission-required');
    assert.equal(denied.cdnOrigin, 'https://cdn.example');
    assert.equal(denied.cdnHost, 'cdn.example');
    assert.ok(denied.message.includes('cdn.example'));
    assert.ok(!JSON.stringify(denied).includes('secret-should-not-leak'));
    assertNoToken(denied);

    const allowed = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE],
      fetchImpl: fakeFetch(() => response({ status: 200, url: sign, contentType: 'application/octet-stream' })),
      permissions: fakePermissions([ORIGIN + '/*', 'https://cdn.example/*'], ['webRequest'])
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.url, sign);
    assert.deepEqual(allowed.options, {});
    assert.equal(allowed.mode, 'public-redirect');
    assertNoToken(allowed);

    const hop1 = 'https://edge-a.example/redirect?sig=secret-hop-one';
    const hop2 = 'https://edge-b.example/file.bin?sig=secret-hop-two';
    const chainFetch = fakeFetch((url) => {
      redirectListener?.({ url, redirectUrl: hop1, initiator: 'chrome-extension://unit-test' });
      redirectListener?.({ url: hop1, redirectUrl: hop2, initiator: 'chrome-extension://unit-test' });
      throw new TypeError('Failed to fetch');
    });
    const chainDenied = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE], fetchImpl: chainFetch,
      permissions: fakePermissions([ORIGIN + '/*', 'https://edge-a.example/*'], ['webRequest'])
    });
    assert.equal(chainDenied.ok, false);
    assert.equal(chainDenied.reason, 'cdn-permission-required');
    assert.equal(chainDenied.cdnOrigin, 'https://edge-b.example');
    assert.deepEqual(chainDenied.missingOrigins, ['https://edge-b.example']);
    assert.ok(!JSON.stringify(chainDenied).includes('secret-hop'));
    assertNoToken(chainDenied);

    const loginTarget = 'https://auth.example/login?returnUrl=secret-return';
    const loginFetch = fakeFetch((url) => {
      redirectListener?.({ url, redirectUrl: loginTarget, initiator: 'chrome-extension://unit-test' });
      throw new TypeError('Failed to fetch');
    });
    const loginRedirect = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE], fetchImpl: loginFetch, permissions: fakePermissions([ORIGIN + '/*'], ['webRequest'])
    });
    assert.equal(loginRedirect.ok, false);
    assert.equal(loginRedirect.reason, 'auth-login-required');
    assert.equal(loginRedirect.cdnOrigin, undefined);
    assert.ok(!JSON.stringify(loginRedirect).includes('secret-return'));
    assertNoToken(loginRedirect);

    const networkFetch = fakeFetch((url) => {
      errorListener?.({ url, error: 'net::ERR_NAME_NOT_RESOLVED', initiator: 'chrome-extension://unit-test' });
      throw new TypeError('Failed to fetch');
    });
    const network = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE], fetchImpl: networkFetch, permissions: fakePermissions([ORIGIN + '/*'], ['webRequest'])
    });
    assert.equal(network.ok, false);
    assert.equal(network.reason, 'auth-network-error');
    assert.ok(network.message.includes('DNS 解析失败'));
    assert.ok(network.message.includes('net::ERR_NAME_NOT_RESOLVED'));
    assertNoToken(network);

    const crossOrigin403 = 'https://cdn.example/file.bin?X-Amz-Signature=expired-signature';
    const expiredFetch = fakeFetch((url, init) => response({
      status: 403,
      url: crossOrigin403,
      contentType: 'application/xml'
    }));
    const expired = await resolveAuthorizedDownload(requestUrl, {
      rules: [RULE], fetchImpl: expiredFetch,
      permissions: fakePermissions([ORIGIN + '/*', 'https://cdn.example/*'], ['webRequest'])
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'signed-link-expired');
    assert.ok(expired.message.includes('签名可能已过期或无效'));
    assert.equal(expiredFetch.calls.length, 2);
    assertNoToken(expired);
    assert.ok(!JSON.stringify(expired).includes('expired-signature'));
  } finally {
    delete globalThis.chrome;
  }
});

await test('aria2 auth failures are classified for UI and auto-intercept fallback', () => {
  assert.equal(classifyAria2AuthError({ errorCode: '24', errorMessage: 'Authorization failed.' })?.kind, 'auth-required');
  assert.equal(classifyAria2AuthError({ errorCode: '22', errorMessage: 'The response status is not successful. status=403' })?.kind, 'auth-forbidden');
  assert.equal(classifyAria2AuthError({ errorCode: '22', errorMessage: 'The response status is not successful. status=410' })?.kind, 'link-expired');
  assert.equal(classifyAria2AuthError({ errorCode: '3', errorMessage: 'Resource not found' })?.kind, 'link-expired');
  assert.equal(classifyAria2AuthError({ errorCode: '22', errorMessage: 'status=500' }), null);
});

console.log('');
console.log(`Summary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
