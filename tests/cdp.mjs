import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, { timeout = 15000, interval = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  const timeoutError = new Error(`Timed out waiting for ${label}`);
  let lastError = null;
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(timeoutError), Math.max(0, timeout));
  });
  try {
    while (Date.now() < deadline) {
      try {
        const value = await Promise.race([Promise.resolve().then(fn), timeoutPromise]);
        if (value) return value;
      } catch (error) {
        if (error === timeoutError) break;
        lastError = error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        await Promise.race([sleep(Math.min(interval, remaining)), timeoutPromise]);
      } catch (error) {
        if (error === timeoutError) break;
        throw error;
      }
    }
  } finally {
    clearTimeout(timeoutId);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function httpJson(url, options = {}) {
  const { timeoutMs = 5000, signal: callerSignal, ...fetchOptions } = options;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await fetch(url, { ...fetchOptions, signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return await response.json();
  } catch (error) {
    if (timeoutSignal.aborted) {
      throw new Error(`Timed out requesting ${url} after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  }
}

export async function launchChrome({ chrome, extension, profile, port, extraArgs = [] }) {
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    '--window-size=1000,900',
    ...extraArgs,
    'about:blank'
  ];
  const child = spawn(chrome, args, { stdio: 'ignore', windowsHide: true });
  try {
    await waitFor(async () => {
      try {
        await httpJson(`http://127.0.0.1:${port}/json/version`);
        return true;
      } catch {
        return false;
      }
    }, { timeout: 20000, label: 'Chrome DevTools endpoint' });
    return child;
  } catch (error) {
    if (child.pid) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10000
        });
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    throw error;
  }
}

export async function listTargets(port) {
  return httpJson(`http://127.0.0.1:${port}/json/list`);
}

export async function waitForExtensionWorker(port, expectedName = 'FastDownload') {
  const resolved = new Map();
  const failures = new Map();
  const retryAfter = new Map();
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const targets = await listTargets(port);
    for (const target of targets) {
      if (target.type !== 'service_worker' || !target.url.startsWith('chrome-extension://')) continue;
      if (resolved.has(target.id)) continue;
      if ((retryAfter.get(target.id) || 0) > Date.now()) continue;
      let client = null;
      try {
        client = await Cdp.connect(target.webSocketDebuggerUrl);
        const info = await client.eval('({name: chrome.runtime.getManifest().name, id: chrome.runtime.id})');
        resolved.set(target.id, info);
        if (info?.name === expectedName) return target;
      } catch (error) {
        failures.set(target.id, error.message);
        retryAfter.set(target.id, Date.now() + 1000);
      } finally {
        client?.close();
      }
    }
    await sleep(300);
  }
  const names = [
    ...[...resolved.values()].map((item) => `${item.name} (${item.id || '?'})`),
    ...[...failures.values()].map((message) => `retrying: ${message}`)
  ].join(', ');
  throw new Error(`Timed out waiting for extension "${expectedName}". Service workers seen: ${names}`);
}

export function extensionIdFromTarget(target) {
  return new URL(target.url).hostname;
}

export async function openPage(port, url) {
  const version = await httpJson(`http://127.0.0.1:${port}/json/version`);
  const browser = await Cdp.connect(version.webSocketDebuggerUrl);
  let targetId;
  try {
    ({ targetId } = await browser.send('Target.createTarget', { url }));
  } finally {
    browser.close();
  }
  const target = await waitFor(async () => {
    const targets = await listTargets(port);
    return targets.find((item) => item.id === targetId) || null;
  }, { timeout: 10000, label: 'created page target' });
  const client = await Cdp.connect(target.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await waitFor(async () => {
    const state = await client.eval('document.readyState');
    return state === 'complete' || state === 'interactive';
  }, { timeout: 15000, label: 'page load' });
  return { target, client };
}

export async function closeTarget(port, id) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${id}`, {
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    // already gone or the DevTools endpoint did not respond in time
  }
}

export class Cdp {
  static async connect(wsUrl) {
    const client = new Cdp(wsUrl);
    await client.ready;
    return client;
  }

  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.console = [];
    this.exceptions = [];
    this.opened = false;
    this.closed = false;
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        this.closed = true;
        this.rejectPending(error);
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        try { this.ws.close(); } catch {}
        fail(new Error('CDP websocket open timeout'));
      }, 10000);
      this.ws.addEventListener('open', () => {
        this.opened = true;
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve();
        }
      }, { once: true });
      this.ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        fail(new Error(`CDP websocket error: ${event?.message || event?.error?.message || 'unknown'}`));
      });
      this.ws.addEventListener('close', (event) => {
        clearTimeout(timer);
        const reason = event?.reason ? `: ${event.reason}` : '';
        fail(new Error(`CDP websocket closed (code ${event?.code ?? 'unknown'})${reason}`));
      });
    });
    this.ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
        else pending.resolve(message.result);
        return;
      }
      if (message.method === 'Runtime.consoleAPICalled') {
        const text = (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
        this.console.push({ type: message.params.type, text });
      }
      if (message.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(message.params.exceptionDetails?.text || 'unknown exception');
      }
      for (const handler of this.listeners.get(message.method) || []) handler(message.params);
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, { timeout = 15000 } = {}) {
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`Cannot send CDP ${method}: websocket is not open`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async eval(expression, { awaitPromise = true, userGesture = false } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new Error(detail.exception?.description || detail.text || 'evaluation failed');
    }
    return result.result?.value;
  }

  async screenshot(filePath, clip) {
    const params = { format: 'png', captureBeyondViewport: Boolean(clip) };
    if (clip) params.clip = { ...clip, scale: 1 };
    const result = await this.send('Page.captureScreenshot', params);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(result.data, 'base64'));
  }

  close() {
    this.closed = true;
    this.rejectPending(new Error('CDP websocket closed by client'));
    try {
      if (this.ws.readyState !== 3) this.ws.close();
    } catch {
      // ignore
    }
  }
}
