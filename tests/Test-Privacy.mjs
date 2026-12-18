import assert from 'node:assert/strict';
import {
  isUrlFingerprint,
  redactError,
  redactText,
  redactUrl,
  sanitizePendingEntry,
  sanitizeStatusRecord,
  urlFingerprint
} from '../extension/lib/privacy.js';
import { markSubmitted, wasRecentlySubmitted } from '../extension/lib/settings.js';
import { Aria2Client } from '../extension/lib/aria2.js';

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
async function test(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail || '');
  } catch (error) {
    record(name, false, error.message);
  }
}

function assertHidden(value, secrets) {
  const text = String(value);
  for (const secret of secrets) assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
}

await test('redactUrl removes credentials, query, fragment and token-like path', async () => {
  const raw = 'https://user:password@example.com/private-token-dir/eyJhbGciOiJIUzI1NiJ9.payload.signature/file.zip?X-Amz-Signature=deadbeef&token=SUPERSECRET#fragment';
  const display = redactUrl(raw);
  assert.match(display, /^https:\/\/example\.com\//);
  assert.match(display, /file\.zip$/);
  assertHidden(display, ['user', 'password', 'private-token-dir', 'eyJhbGci', 'deadbeef', 'SUPERSECRET', 'fragment']);
  return display;
});

await test('redactUrl hides a token-like basename', async () => {
  const display = redactUrl('https://example.com/download/0123456789abcdef0123456789abcdef0123456789abcdef');
  assert.equal(display, 'https://example.com/…/[已隐藏文件名]');
});

await test('redactUrl hides short opaque token stems with a file extension', async () => {
  const display = redactUrl('https://example.com/download/AbCdEf1234567890abcd.zip');
  assert.equal(display, 'https://example.com/…/[已隐藏文件名]');
  assert.ok(!display.includes('AbCdEf'));
});

await test('redactUrl keeps ordinary hyphenated filenames readable', async () => {
  for (const name of [
    'my-video-collection-2024-final.mp4',
    'holiday-photos-part2.zip',
    'FastDownload-1.0.0-setup.exe'
  ]) {
    assert.equal(redactUrl(`https://example.com/download/${name}`), `https://example.com/…/${name}`);
  }
});

await test('redaction is idempotent for persisted display URLs', async () => {
  const values = [
    'https://example.com/…/[已隐藏文件名]',
    'https://example.com/…',
    'https://example.com/…/file.zip'
  ];
  for (const value of values) {
    assert.equal(redactUrl(value), value);
    assert.equal(sanitizeStatusRecord({ displayUrl: value }).displayUrl, value);
    assert.equal(sanitizePendingEntry({ displayUrl: value }).displayUrl, value);
  }
});

await test('a literal ellipsis path in a raw URL is still redacted', async () => {
  const text = redactText('HTTP 403 for https://cdn.example.com/…/secret-dir/file.zip');
  assert.ok(!text.includes('secret-dir'), text);
  assert.match(text, /cdn\.example\.com/);
});

await test('redactUrl is safe for malformed and non-HTTP values', async () => {
  assert.equal(redactUrl('not a url'), '[已隐藏 URL]');
  assert.equal(redactUrl('file:///C:/private/secret.zip'), '[已隐藏 URL]');
});

await test('redactText removes URLs and credential headers from errors', async () => {
  const raw = 'HTTP 403 for https://example.com/a/b/file.bin?token=SUPERSECRET; Authorization: Bearer TOPSECRET; Cookie: session=COOKIESECRET';
  const text = redactText(raw);
  assert.match(text, /example\.com/);
  assertHidden(text, ['SUPERSECRET', 'TOPSECRET', 'COOKIESECRET', 'token=']);
  return text;
});

await test('redactText removes standalone JWTs', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123';
  const text = redactError(new Error(`download failed: ${jwt}`));
  assertHidden(text, [jwt]);
});

await test('persisted status and pending sanitizers never keep a raw URL', async () => {
  const raw = 'https://example.com/private-token-dir/file.bin?token=SUPERSECRET';
  const status = sanitizeStatusRecord({
    ok: false,
    url: raw,
    error: `HTTP 403 ${raw}`,
    warning: `retry ${raw}`
  });
  const pending = sanitizePendingEntry({
    stage: 'submitted',
    gid: 'gid',
    url: raw,
    lastRpcError: `RPC failed for ${raw}`,
    lastBrowserError: `browser failed for ${raw}`
  });
  const rawDisplay = sanitizeStatusRecord({ ok: true, displayUrl: raw });
  assert.ok(!('url' in status));
  assert.ok(!('url' in pending));
  assert.ok(status.displayUrl);
  assert.ok(pending.displayUrl);
  assert.ok(!('url' in rawDisplay));
  assert.ok(rawDisplay.displayUrl);
  assertHidden(JSON.stringify({ status, pending, rawDisplay }), ['SUPERSECRET', 'token=', 'private-token-dir']);
});

await test('urlFingerprint is deterministic, fragment-insensitive and one-way', async () => {
  const a = await urlFingerprint('https://example.com/file.bin?token=SUPERSECRET#one');
  const b = await urlFingerprint('https://example.com/file.bin?token=SUPERSECRET#two');
  const c = await urlFingerprint('https://example.com/file.bin?token=OTHERSECRET');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(isUrlFingerprint(a));
  assertHidden(a, ['SUPERSECRET', 'example.com', 'file.bin']);
  return a;
});

const sessionStore = {};
globalThis.chrome = {
  storage: {
    session: {
      async get(defaults) {
        return { ...(defaults || {}), ...sessionStore };
      },
      async set(values) {
        Object.assign(sessionStore, values);
      }
    }
  }
};

await test('markSubmitted stores only SHA-256 fingerprints in session storage', async () => {
  const url = 'https://example.com/private/file.bin?token=SUPERSECRET';
  sessionStore.submittedUrls = {
    'https://legacy.example.com/raw?token=LEGACY': Date.now()
  };
  await markSubmitted([url]);
  const submitted = sessionStore.submittedUrls;
  const keys = Object.keys(submitted);
  assert.ok(keys.length >= 1);
  for (const key of keys) assert.ok(isUrlFingerprint(key), `non-fingerprint key: ${key}`);
  assertHidden(JSON.stringify(submitted), ['SUPERSECRET', 'LEGACY', 'https://']);
  assert.equal(await wasRecentlySubmitted(url), true);
  assert.equal(await wasRecentlySubmitted(`${url}&different=1`), false);
  return `${keys.length} fingerprint key(s)`;
});

await test('Aria2Client sanitizes URL-bearing RPC errors', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 'test',
    error: {
      code: 22,
      message: 'HTTP 403 for https://example.com/private/file.bin?token=SUPERSECRET'
    }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try {
    const client = new Aria2Client({
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret'
    });
    await assert.rejects(
      () => client.getVersion(),
      (error) => {
        assertHidden(error.message, ['SUPERSECRET', 'token=']);
        assert.match(error.message, /example\.com/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('Aria2Client reads and changes per-download connection options', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const result = body.method === 'aria2.getOption'
      ? { split: '8', 'max-connection-per-server': '8' }
      : 'OK';
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const client = new Aria2Client({
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret'
    });
    const current = await client.getOption('gid-boost');
    assert.equal(current.split, '8');
    const changed = await client.changeOption('gid-boost', {
      split: 12,
      'max-connection-per-server': 12,
      ignored: null
    });
    assert.equal(changed, 'OK');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'aria2.getOption');
    assert.deepEqual(calls[0].params.slice(1), ['gid-boost']);
    assert.equal(calls[1].method, 'aria2.changeOption');
    assert.deepEqual(calls[1].params.slice(1), [
      'gid-boost',
      { split: '12', 'max-connection-per-server': '12' }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test('findByUrlHash scans active, waiting and stopped tasks without exposing URIs', async () => {
  const client = new Aria2Client({
    rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
    rpcSecret: 'test-secret'
  });
  const signed = 'https://example.com/private/file.bin?token=SUPERSECRET';
  const hash = await urlFingerprint(signed);
  client.tellActive = async () => [{ gid: 'active-gid', files: [{ uris: [{ uri: signed }] }] }];
  client.tellWaiting = async () => [];
  client.getGlobalStat = async () => ({ numStopped: '1' });
  client.tellStopped = async () => [{ gid: 'stopped-gid', files: [{ uris: [{ uri: 'https://example.com/other' }] }] }];
  const found = await client.findByUrlHash(hash);
  assert.equal(found.gid, 'active-gid');
  client.tellActive = async () => [];
  client.tellWaiting = async () => [];
  client.tellStopped = async () => [{ gid: 'stopped-gid', files: [{ uris: [{ uri: signed }] }] }];
  const stopped = await client.findByUrlHash(hash);
  assert.equal(stopped.gid, 'stopped-gid');
  const missing = await client.findByUrlHash('0'.repeat(64));
  assert.equal(missing, null);
});

await test('cancelTask removes an already-stopped aria2 error result', async () => {
  const originalFetch = globalThis.fetch;
  const methods = [];
  let resultRemoved = false;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    methods.push(body.method);
    const reply = (payload) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...payload }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    if (body.method === 'aria2.forceRemove') {
      return reply({ error: { code: 3, message: 'GID gid-stopped is not found' } });
    }
    if (body.method === 'aria2.removeDownloadResult') {
      resultRemoved = true;
      return reply({ result: 'OK' });
    }
    if (body.method === 'aria2.tellStatus') {
      if (resultRemoved) return reply({ error: { code: 3, message: 'GID gid-stopped is not found' } });
      return reply({ result: { gid: 'gid-stopped', status: 'error', errorCode: '22' } });
    }
    return reply({ error: { code: 3, message: 'not found' } });
  };
  try {
    const client = new Aria2Client({
      rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
      rpcSecret: 'test-secret'
    });
    const started = Date.now();
    await client.cancelTask('gid-stopped', { timeoutMs: 500, pollIntervalMs: 10 });
    assert.ok(Date.now() - started < 500, 'stopped-result cleanup should be immediate');
    assert.ok(methods.includes('aria2.removeDownloadResult'));
    assert.ok(resultRemoved);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const failed = results.filter((result) => !result.ok);
console.log('');
console.log(`Summary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
