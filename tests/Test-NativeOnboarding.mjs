import assert from 'node:assert/strict';
import { classifyOnboarding, ONBOARDING_STATES, NATIVE_DOWNLOAD_LINKS } from '../extension/lib/onboarding.js';
import { nativeProbe, nativeConnect, nativeSend, nativeFriendlyError } from '../extension/lib/native-bridge.js';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../extension/lib/settings.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`[FAIL] ${name} — ${error.message}`);
  }
}

function makeChrome(handler) {
  const local = {};
  return {
    local,
    chrome: {
      runtime: {
        lastError: null,
        sendNativeMessage(host, message, callback) {
          const out = handler(host, message);
          if (out && out.__lastError) this.lastError = out.__lastError;
          else this.lastError = null;
          queueMicrotask(() => callback(out && out.response));
        }
      },
      storage: {
        local: {
          async get(defaults) { return { ...defaults, ...local }; },
          async set(values) { Object.assign(local, structuredClone(values)); }
        }
      }
    }
  };
}

await test('onboarding state covers every required first-run condition', () => {
  assert.equal(classifyOnboarding({ connectionMode: 'auto', probe: { ok: false, errorCode: 'NATIVE_HOST_UNAVAILABLE' } }), ONBOARDING_STATES.NOT_INSTALLED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: false } }), ONBOARDING_STATES.NOT_INSTALLED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: true, engineRunning: false } }), ONBOARDING_STATES.INSTALLED_STOPPED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: true, engineRunning: true, connected: false } }), ONBOARDING_STATES.RUNNING_UNCONNECTED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: true, engineRunning: true, connected: true, compatible: true } }), ONBOARDING_STATES.CONNECTED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: true, engineRunning: true, connected: true, compatible: false } }), ONBOARDING_STATES.ENGINE_OUTDATED);
  assert.equal(classifyOnboarding({ probe: { ok: true, installed: true, engineRunning: false }, lastErrorCode: 'ENGINE_OUTDATED' }), ONBOARDING_STATES.ENGINE_OUTDATED);
  assert.equal(classifyOnboarding({ connectionMode: 'manual', manualConnected: true }), ONBOARDING_STATES.CONNECTED);
  assert.equal(classifyOnboarding({ connectionMode: 'manual' }), ONBOARDING_STATES.MANUAL_SETUP);
  assert.equal(classifyOnboarding({ connectionMode: 'auto', manualConnected: true, probe: null }), ONBOARDING_STATES.CONNECTED);
});

await test('download links use the official Gitee and GitHub release pages', () => {
  assert.match(NATIVE_DOWNLOAD_LINKS.gitee, /^https:\/\/gitee\.com\/zhangsanlis-fourth-operation\/FastDownload\/releases$/);
  assert.match(NATIVE_DOWNLOAD_LINKS.github, /^https:\/\/github\.com\/zhangsanlisijiayibingding-ops\/FastDownload\/releases\/latest$/);
});

await test('native probe fails closed when the bridge is unavailable', async () => {
  const previous = globalThis.chrome;
  delete globalThis.chrome;
  const out = await nativeProbe();
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'NATIVE_HOST_UNAVAILABLE');
  assert.equal(nativeFriendlyError('ENGINE_OUTDATED'), '本机下载引擎版本过旧，需要升级。');
  globalThis.chrome = previous;
});

await test('native probe normalizes public status and never forwards a secret', async () => {
  const prev = globalThis.chrome;
  const mock = makeChrome((host, message) => ({ response: {
    ok: true, installed: true, engineRunning: true, connected: true, compatible: true,
    engineVersion: '1.37.0', rpcSecret: 'must-not-escape-status', command: message.command, host
  } }));
  globalThis.chrome = mock.chrome;
  const out = await nativeProbe();
  assert.equal(out.ok, true);
  assert.equal(out.connected, true);
  assert.equal(out.rpcSecret, undefined);
  assert.equal(out.command, undefined);
  assert.ok(!JSON.stringify(out).includes('must-not-escape-status'));
  globalThis.chrome = prev;
});

await test('native messaging host-not-found and bad responses fail closed', async () => {
  const prev = globalThis.chrome;
  globalThis.chrome = makeChrome(() => ({ __lastError: { message: 'Specified native messaging host not found.' }, response: undefined })).chrome;
  let out = await nativeProbe();
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'NATIVE_HOST_UNAVAILABLE');
  globalThis.chrome = makeChrome(() => ({ response: null })).chrome;
  out = await nativeProbe();
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'BAD_RESPONSE');
  globalThis.chrome = prev;
});

await test('connect validates loopback URL and secret before returning credentials', async () => {
  const prev = globalThis.chrome;
  let reply = { ok: true, rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'a'.repeat(64), engineVersion: '1.37.0' };
  const mock = makeChrome(() => ({ response: reply }));
  globalThis.chrome = mock.chrome;
  let out = await nativeConnect();
  assert.equal(out.ok, true);
  assert.equal(out.rpcUrl, 'http://127.0.0.1:6800/jsonrpc');
  assert.equal(out.rpcSecret.length, 64);
  reply = { ok: true, rpcUrl: 'http://192.168.1.9:6800/jsonrpc', rpcSecret: 'a'.repeat(64) };
  out = await nativeConnect();
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'BAD_RESPONSE');
  reply = { ok: true, rpcUrl: 'https://127.0.0.1:6800/jsonrpc', rpcSecret: 'a'.repeat(64) };
  out = await nativeConnect();
  assert.equal(out.ok, false);
  reply = { ok: true, rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: '' };
  out = await nativeConnect();
  assert.equal(out.ok, false);
  reply = { ok: false, errorCode: 'ENGINE_OUTDATED' };
  out = await nativeConnect();
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'ENGINE_OUTDATED');
  globalThis.chrome = prev;
});

await test('nativeSend rejects unsupported commands without touching the bridge', async () => {
  const prev = globalThis.chrome;
  let calls = 0;
  globalThis.chrome = makeChrome(() => { calls += 1; return { response: { ok: true } }; }).chrome;
  const out = await nativeSend('exec', { command: 'whoami' });
  assert.equal(out.ok, false);
  assert.equal(calls, 0);
  globalThis.chrome = prev;
});

await test('connectionMode defaults to auto, persists manual mode, and preserves legacy secrets', async () => {
  const prev = globalThis.chrome;
  const mock = makeChrome(() => ({ response: null }));
  globalThis.chrome = mock.chrome;
  assert.equal(DEFAULT_SETTINGS.connectionMode, 'auto');
  let settings = await loadSettings();
  assert.equal(settings.connectionMode, 'auto');
  mock.local.rpcSecret = 'legacy-secret-value';
  mock.local.connectionMode = 'invalid';
  settings = await loadSettings();
  assert.equal(settings.connectionMode, 'auto');
  assert.equal(settings.rpcSecret, 'legacy-secret-value');
  settings = await saveSettings({ connectionMode: 'manual', rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'legacy-secret-value' });
  assert.equal(settings.connectionMode, 'manual');
  assert.equal(settings.rpcSecret, 'legacy-secret-value');
  settings = await saveSettings({ connectionMode: 'auto', rpcUrl: 'http://127.0.0.1:6800/jsonrpc', rpcSecret: 'b'.repeat(64) });
  assert.equal(settings.connectionMode, 'auto');
  assert.equal(settings.rpcSecret.length, 64);
  globalThis.chrome = prev;
});

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
