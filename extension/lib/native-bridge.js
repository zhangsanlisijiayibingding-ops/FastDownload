import { NATIVE_API_VERSION, NATIVE_HOST_NAME } from '../native-config.js';
import { normalizeRpcUrl } from './settings.js';

const HOST_LABEL = 'FastDownload 本机服务';

function nativeAvailable() {
  return Boolean(globalThis.chrome?.runtime?.sendNativeMessage);
}

export function nativeFriendlyError(code) {
  switch (String(code || '')) {
    case 'NATIVE_HOST_UNAVAILABLE':
      return '尚未检测到 FastDownload 本机服务。';
    case 'ENGINE_NOT_INSTALLED':
      return '本机下载引擎尚未安装。';
    case 'ENGINE_OUTDATED':
      return '本机下载引擎版本过旧，需要升级。';
    case 'ENGINE_BINARY_INVALID':
      return '本机下载引擎文件不完整，请使用修复功能。';
    case 'SECRET_MISSING':
    case 'RPC_AUTH_MISMATCH':
    case 'RPC_PORT_CONFLICT':
    case 'NEEDS_REPAIR':
      return '本机下载服务需要修复。';
    case 'RPC_AUTH_MISMATCH_OR_PORT':
      return '本机下载服务未正确连接，请尝试修复。';
    case 'ENGINE_START_FAILED':
      return '本机下载服务未能启动，请点击“修复本地服务”。';
    case 'REPAIR_FAILED':
      return '自动修复没有成功，请重新运行 FastDownload 安装程序。';
    case 'BAD_RESPONSE':
      return '本机服务返回了无法识别的结果，请重新安装或修复。';
    default:
      return '本机下载服务暂时不可用，请重试。';
  }
}

function unavailable(code = 'NATIVE_HOST_UNAVAILABLE') {
  return { ok: false, errorCode: code, message: nativeFriendlyError(code) };
}

/**
 * Send one small, typed request to the allow-listed native host. Never log the
 * raw response: only the `connect` response carries the local RPC secret.
 */
export function nativeSend(command, payload = {}) {
  const allowed = new Set(['status', 'connect', 'start', 'repair']);
  if (!allowed.has(command)) return Promise.resolve(unavailable('BAD_RESPONSE'));
  if (!nativeAvailable()) return Promise.resolve(unavailable());
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        { v: NATIVE_API_VERSION, command, ...payload },
        (response) => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            done(unavailable());
            return;
          }
          if (!response || typeof response !== 'object' || Array.isArray(response)) {
            done(unavailable('BAD_RESPONSE'));
            return;
          }
          done(response);
        }
      );
    } catch {
      done(unavailable());
    }
  });
}

export function normalizeNativeStatus(response) {
  if (!response || typeof response !== 'object') return unavailable('BAD_RESPONSE');
  if (response.ok === false) {
    return {
      ok: false,
      errorCode: String(response.errorCode || 'UNKNOWN'),
      message: nativeFriendlyError(response.errorCode)
    };
  }
  return {
    ok: true,
    installed: response.installed === true,
    engineRunning: response.engineRunning === true,
    connected: response.connected === true,
    compatible: response.compatible !== false,
    needsRepair: response.needsRepair === true,
    engineVersion: typeof response.engineVersion === 'string' ? response.engineVersion : '',
    minEngineVersion: typeof response.minEngineVersion === 'string' ? response.minEngineVersion : '',
    appVersion: typeof response.appVersion === 'string' ? response.appVersion : '',
    errorCode: typeof response.errorCode === 'string' ? response.errorCode : ''
  };
}

export async function nativeProbe() {
  const response = await nativeSend('status');
  return normalizeNativeStatus(response);
}

export async function nativeStart() {
  return normalizeNativeStatus(await nativeSend('start'));
}

export async function nativeRepair() {
  return normalizeNativeStatus(await nativeSend('repair'));
}

export async function nativeConnect() {
  const response = await nativeSend('connect');
  if (!response || response.ok !== true) {
    const code = response && typeof response === 'object' ? String(response.errorCode || 'UNKNOWN') : 'BAD_RESPONSE';
    return { ok: false, errorCode: code, message: nativeFriendlyError(code) };
  }
  if (typeof response.rpcSecret !== 'string' || !response.rpcSecret || response.rpcSecret.length > 512) {
    return unavailable('BAD_RESPONSE');
  }
  let rpcUrl;
  try {
    if (new URL(String(response.rpcUrl || '')).protocol !== 'http:') return unavailable('BAD_RESPONSE');
    rpcUrl = normalizeRpcUrl(response.rpcUrl);
  } catch {
    return unavailable('BAD_RESPONSE');
  }
  return {
    ok: true,
    rpcUrl,
    rpcSecret: response.rpcSecret,
    engineVersion: typeof response.engineVersion === 'string' ? response.engineVersion : '',
    appVersion: typeof response.appVersion === 'string' ? response.appVersion : ''
  };
}
