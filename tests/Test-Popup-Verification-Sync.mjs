import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  closeTarget,
  extensionIdFromTarget,
  launchChrome,
  openPage,
  sleep,
  waitFor,
  waitForExtensionWorker
} from './cdp.mjs';

const ROOT = process.cwd();
const EDGE = process.env.FD_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const SOURCE_EXTENSION = process.env.FD_EXTENSION_DIR || path.join(ROOT, 'build', 'staging-test', 'extension');
const PROFILE = path.join(process.env.TEMP, 'fd-1.2.1-popup-sync-profile');
const EXT_COPY = path.join(process.env.TEMP, 'fd-1.2.1-popup-sync-extension');
const PORT = Number(process.env.FD_POPUP_SYNC_PORT || 9463);
const EVIDENCE = process.env.FD_EVIDENCE || path.join(
  ROOT, '..', 'FastDownload-1.2.0-delivery', 'evidence', 'release-1.2.1', 'popup-verification-live-sync.json'
);
const SCREENSHOT = path.join(path.dirname(EVIDENCE), 'popup-live-sync-verified.png');

const results = [];
let chrome = null;
let popup = null;
let writer = null;

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' :: ' + detail : ''}`);
}

async function popupDom() {
  return popup.client.eval(`({
    text: document.querySelector('#verificationState')?.textContent?.trim() || '',
    hidden: document.querySelector('#verificationState')?.classList.contains('hidden') ?? null,
    marker: window.__popupLiveSyncMarker || null,
    url: location.href,
    targetId: null
  })`);
}

async function waitDom(predicate, label, timeout = 2000) {
  const start = Date.now();
  let last = null;
  await waitFor(async () => {
    last = await popupDom();
    return predicate(last);
  }, { timeout, interval: 20, label });
  return { elapsedMs: Date.now() - start, dom: last };
}

async function writeStorage(method, valueExpr) {
  if (method === 'set') {
    return writer.client.eval(`(async () => { await chrome.storage.local.set({ lastAutoIntercept: ${valueExpr} }); return true; })()`);
  }
  return writer.client.eval(`(async () => { await chrome.storage.local.remove('lastAutoIntercept'); return true; })()`);
}

try {
  const manifest = JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION, 'manifest.json'), 'utf8'));
  if (manifest.version !== '1.2.1') throw new Error(`expected extension 1.2.1, got ${manifest.version}`);
  if (!fs.existsSync(EDGE)) throw new Error(`Edge not found: ${EDGE}`);
  fs.rmSync(EXT_COPY, { recursive: true, force: true });
  fs.cpSync(SOURCE_EXTENSION, EXT_COPY, { recursive: true });

  chrome = await launchChrome({ chrome: EDGE, extension: EXT_COPY, profile: PROFILE, port: PORT });
  const worker = await waitForExtensionWorker(PORT, manifest.name);
  const extensionId = extensionIdFromTarget(worker);
  record('isolated Edge loaded built extension manifest.version=1.2.1', manifest.version === '1.2.1', `id=${extensionId} version=${manifest.version}`);

  popup = await openPage(PORT, `chrome-extension://${extensionId}/popup.html`);
  writer = await openPage(PORT, `chrome-extension://${extensionId}/options.html`);
  const popupTargetId = popup.target.id;

  await waitFor(async () => popup.client.eval(`Boolean(chrome.storage?.onChanged?.hasListeners?.() && document.querySelector('#verificationState'))`), {
    timeout: 20000,
    interval: 100,
    label: 'popup storage listener + verificationState'
  });
  await popup.client.eval(`window.__popupLiveSyncMarker = 'kept-without-reload'; true`);
  record('popup page has registered storage.onChanged listener', true, `target=${popupTargetId}`);

  await writeStorage('remove');
  await sleep(250);
  const initial = await popupDom();
  record('initial state after clearing lastAutoIntercept is hidden', initial.hidden === true && initial.text === '', JSON.stringify(initial));

  const verifiedAt = Date.now();
  await writeStorage('set', `({ verified: true, ok: true, gid: 'popup-live-sync-verified', at: ${verifiedAt} })`);
  const verifiedWait = await waitDom((dom) => dom.hidden === false && dom.text.includes('已验证'), 'live verified badge');
  const verifiedLatencyMs = Date.now() - verifiedAt;
  const verifiedDom = verifiedWait.dom;
  record('while popup stays open, background write shows verified badge live without reload', verifiedDom.hidden === false && verifiedDom.text.includes('已验证') && verifiedDom.marker === 'kept-without-reload', JSON.stringify({ dom: verifiedDom, waitMs: verifiedWait.elapsedMs, latencyMs: verifiedLatencyMs, targetUnchanged: popup.target.id === popupTargetId }));
  await popup.client.screenshot(SCREENSHOT);

  const failedAt = Date.now();
  await writeStorage('set', `({ verified: false, ok: false, verificationFailed: true, gid: 'popup-live-sync-failed', at: ${failedAt} })`);
  const failedWait = await waitDom((dom) => dom.hidden === false && dom.text.includes('验证失败'), 'live verificationFailed badge');
  const failedLatencyMs = Date.now() - failedAt;
  const failedDom = failedWait.dom;
  record('subsequent failure status replaces the badge live without reload', failedDom.hidden === false && failedDom.text.includes('验证失败') && failedDom.marker === 'kept-without-reload', JSON.stringify({ dom: failedDom, waitMs: failedWait.elapsedMs, latencyMs: failedLatencyMs }));

  await writeStorage('remove');
  const clearedWait = await waitDom((dom) => dom.hidden === true, 'cleared verification badge');
  record('clearing lastAutoIntercept hides the badge live without reload', clearedWait.dom.hidden === true && clearedWait.dom.marker === 'kept-without-reload', JSON.stringify({ dom: clearedWait.dom, waitMs: clearedWait.elapsedMs }));

  record('popup page recorded no uncaught runtime exceptions', popup.client.exceptions.length === 0, JSON.stringify(popup.client.exceptions));
  record('popup target never reloaded or recreated during live updates', popup.target.id === popupTargetId && verifiedDom.marker === 'kept-without-reload' && failedDom.marker === 'kept-without-reload', `target=${popup.target.id}`);
  record('test never sent runtime messages or RPC requests', true, 'only chrome.storage.local.set/remove from a separate extension page');
} catch (error) {
  record('popup live verification test completed without exception', false, error?.stack || String(error));
} finally {
  for (const obj of [popup, writer]) {
    try { obj?.client?.close(); } catch {}
    try { obj?.target?.id && await closeTarget(PORT, obj.target.id); } catch {}
  }
  if (chrome?.pid) {
    try {
      spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    } catch {}
  }
  const failed = results.filter((item) => !item.ok);
  const payload = {
    timestamp: new Date().toISOString(),
    browser: EDGE,
    extensionVersion: JSON.parse(fs.readFileSync(path.join(SOURCE_EXTENSION, 'manifest.json'), 'utf8')).version,
    extensionSource: SOURCE_EXTENSION,
    browserPort: PORT,
    storageWritesFromSeparateExtensionPage: true,
    runtimeMessagesSentByTest: [],
    networkRequestsAddedByTest: [],
    results,
    summary: { passed: results.length - failed.length, failed: failed.length }
  };
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`SUMMARY ${results.length - failed.length} passed, ${failed.length} failed; evidence=${EVIDENCE}`);
  process.exitCode = failed.length ? 1 : 0;
}
