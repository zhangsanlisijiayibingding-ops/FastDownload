import { normalizeRpcUrl } from './settings.js';
import { redactText, urlFingerprint } from './privacy.js';

export class Aria2Error extends Error {
  constructor(message, code = null) {
    super(redactText(message));
    this.name = 'Aria2Error';
    this.code = code;
  }
}

export function isAria2GoneError(error) {
  const message = String(error?.message || '');
  return /not found|cannot be found|cannot remove|not be removed|does not exist/i.test(message);
}

function rpcErrorMessage(error) {
  const raw = error?.message || '未知 RPC 错误';
  if (error?.code === 1 && /unauthor|forbidden|secret|token|authorization|auth/i.test(raw)) {
    return 'RPC Secret 不正确，或请求未获得授权。';
  }
  return raw;
}

export class Aria2Client {
  constructor({ rpcUrl, rpcSecret, timeoutMs = 8000 }) {
    this.url = normalizeRpcUrl(rpcUrl);
    this.secret = String(rpcSecret ?? '');
    this.timeoutMs = timeoutMs;
    this.requestId = 0;
  }

  async call(method, params = [], { timeoutMs } = {}) {
    if (!this.secret) {
      throw new Aria2Error('尚未配置 RPC Secret，请先在设置页填写。', 'NO_SECRET');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs || this.timeoutMs);
    const payload = {
      jsonrpc: '2.0',
      id: `fastdownload-${Date.now()}-${++this.requestId}`,
      method,
      params: [`token:${this.secret}`, ...params]
    };
    let response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new Aria2Error('连接 aria2 超时。请确认服务已启动，且 RPC 地址为 127.0.0.1:6800。');
      }
      throw new Aria2Error('无法连接 aria2。请先运行 FastDownload 启动脚本，并检查 RPC 设置。');
    } finally {
      clearTimeout(timeout);
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      if (!response.ok) throw new Aria2Error(`aria2 RPC 返回 HTTP ${response.status}`);
      throw new Aria2Error('aria2 RPC 返回了无法解析的响应。');
    }
    if (!response.ok) {
      if (data?.error) {
        const code = data.error.code ?? null;
        const message = rpcErrorMessage(data.error);
        throw new Aria2Error(message, code);
      }
      throw new Aria2Error(`aria2 RPC 返回 HTTP ${response.status}`);
    }
    if (data?.error) {
      const code = data.error.code ?? null;
      const message = rpcErrorMessage(data.error);
      throw new Aria2Error(message, code);
    }
    return data?.result;
  }

  async getVersion() {
    return this.call('aria2.getVersion');
  }

  async getGlobalStat() {
    return this.call('aria2.getGlobalStat');
  }

  async tellActive() {
    return this.call('aria2.tellActive');
  }

  async tellWaiting(offset = 0, num = 200) {
    return this.call('aria2.tellWaiting', [offset, num]);
  }

  async tellStopped(offset = 0, num = 30) {
    return this.call('aria2.tellStopped', [offset, num]);
  }

  async tellStatus(gid) {
    return this.call('aria2.tellStatus', [gid]);
  }

  async getFiles(gid) {
    return this.call('aria2.getFiles', [gid]);
  }

  async changeUri(gid, fileIndex, delUris, addUris) {
    return this.call('aria2.changeUri', [gid, fileIndex, delUris, addUris]);
  }

  async getOption(gid) {
    return this.call('aria2.getOption', [gid]);
  }

  async changeOption(gid, options = {}) {
    const cleanOptions = {};
    for (const [key, value] of Object.entries(options)) {
      if (value === '' || value === null || value === undefined) continue;
      cleanOptions[key] = String(value);
    }
    if (Object.keys(cleanOptions).length === 0) {
      throw new Aria2Error('没有可应用的下载选项。', 'EMPTY_OPTIONS');
    }
    return this.call('aria2.changeOption', [gid, cleanOptions]);
  }

  async getDashboard({ stoppedLimit = 30 } = {}) {
    const [version, globalStat, active, waiting] = await Promise.all([
      this.getVersion(),
      this.getGlobalStat(),
      this.tellActive(),
      this.tellWaiting(0, 200)
    ]);
    let stopped = [];
    const stoppedCount = Number(globalStat?.numStopped) || 0;
    if (stoppedCount > 0 && stoppedLimit > 0) {
      const offset = Math.max(0, stoppedCount - stoppedLimit);
      stopped = await this.tellStopped(offset, Math.min(stoppedLimit, stoppedCount));
      stopped = [...stopped].reverse();
    }
    return {
      version: version?.version || '',
      globalStat,
      active,
      waiting,
      stopped,
      tasks: [...active, ...waiting, ...stopped]
    };
  }

  async addUri(urls, options = {}) {
    const list = Array.isArray(urls) ? urls : [urls];
    const cleanOptions = {};
    for (const [key, value] of Object.entries(options)) {
      if (value === '' || value === null || value === undefined) continue;
      cleanOptions[key] = String(value);
    }
    return this.call('aria2.addUri', [list, cleanOptions]);
  }

  async findByUrl(url) {
    const [active, waiting] = await Promise.all([this.tellActive(), this.tellWaiting(0, 200)]);
    const tasks = [...active, ...waiting];
    for (const task of tasks) {
      for (const file of task.files || []) {
        for (const item of file.uris || []) {
          if (item.uri === url) return task;
        }
      }
    }
    return null;
  }

  /**
   * Find a task by the SHA-256 fingerprint of one of its URIs. Used after an
   * addUri timeout, when the GID may not have been persisted yet. Raw URIs are
   * hashed in memory and never logged or stored.
   */
  async findByUrlHash(urlHash, { stoppedLimit = 500 } = {}) {
    if (!urlHash) return null;
    const [active, waiting] = await Promise.all([this.tellActive(), this.tellWaiting(0, 200)]);
    let stopped = [];
    try {
      const stat = await this.getGlobalStat();
      const count = Number(stat?.numStopped) || 0;
      if (count > 0 && stoppedLimit > 0) {
        const offset = Math.max(0, count - stoppedLimit);
        stopped = await this.tellStopped(offset, Math.min(stoppedLimit, count));
      }
    } catch {
      // Active/waiting coverage is still useful if the stopped list is unavailable.
    }
    const seen = new Set();
    for (const task of [...active, ...waiting, ...stopped]) {
      for (const file of task.files || []) {
        for (const item of file.uris || []) {
          if (!item.uri || seen.has(item.uri)) continue;
          seen.add(item.uri);
          if (await urlFingerprint(item.uri) === urlHash) return task;
        }
      }
    }
    return null;
  }

  async pause(gid) {
    return this.call('aria2.pause', [gid]);
  }

  async unpause(gid) {
    return this.call('aria2.unpause', [gid]);
  }

  async remove(gid) {
    return this.call('aria2.remove', [gid]);
  }

  async forceRemove(gid) {
    return this.call('aria2.forceRemove', [gid]);
  }

  async removeDownloadResult(gid) {
    return this.call('aria2.removeDownloadResult', [gid]);
  }

  async saveSession() {
    return this.call('aria2.saveSession');
  }

  async pauseAll() {
    return this.call('aria2.pauseAll');
  }

  async unpauseAll() {
    return this.call('aria2.unpauseAll');
  }

  async cancelTask(gid, { timeoutMs = 5000, pollIntervalMs = 100 } = {}) {
    if (!gid) return;
    let forceError = null;
    try {
      await this.forceRemove(gid);
    } catch (error) {
      if (!isAria2GoneError(error)) forceError = error;
    }

    // Active/waiting tasks leave the queue after forceRemove. A task that has
    // already failed (for example HTTP 401/403) is a stopped result, which is
    // removed with removeDownloadResult instead. Try both operations; one of
    // them is a no-op for the other task state.
    const removeResult = async () => {
      try {
        await this.removeDownloadResult(gid);
        return true;
      } catch {
        // It may still be active, or already gone; the status check below
        // decides. Returning false keeps a final cleanup attempt available.
        return false;
      }
    };
    let resultRemoved = await removeResult();

    let gone = false;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      try {
        const task = await this.tellStatus(gid);
        if (!task || task.status === 'removed') {
          gone = true;
          break;
        }
      } catch (error) {
        if (isAria2GoneError(error)) {
          gone = true;
          break;
        }
        // A connection/auth failure cannot be fixed by polling; report the
        // original removal failure instead of spinning for the full timeout.
        if (forceError && !resultRemoved) throw forceError;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    if (!gone) {
      // A stopped result may need one more removal after forceRemove settles.
      resultRemoved = await removeResult();
      try {
        const task = await this.tellStatus(gid);
        if (!task || task.status === 'removed') gone = true;
      } catch (error) {
        if (isAria2GoneError(error)) gone = true;
      }
    }

    if (!gone) {
      throw forceError || new Aria2Error('aria2 任务未能确认移除，浏览器下载保持暂停。', 'TASK_NOT_REMOVED');
    }
    if (!resultRemoved) {
      try {
        await this.removeDownloadResult(gid);
      } catch {
        // The task is already gone from the active/waiting queues. Removing its
        // stopped-history record is optional and must not block browser recovery.
      }
    }
  }

  async testConnection() {
    const version = await this.getVersion();
    const stat = await this.getGlobalStat();
    return {
      version: version?.version || '',
      active: Number(stat?.numActive) || 0,
      waiting: Number(stat?.numWaiting) || 0
    };
  }
}
