import { Aria2Client } from './lib/aria2.js';
import { DEFAULT_SETTINGS, loadSettings, normalizeRpcUrl, saveSettings } from './lib/settings.js';
import { redactText } from './lib/privacy.js';
import { nativeProbe, nativeConnect, nativeFriendlyError } from './lib/native-bridge.js';
import {
  loadSiteAuthRules,
  normalizeSiteOrigin,
  originPermissionPatterns,
  saveSiteAuthRules,
  siteAuthOriginSummary,
  validateSiteAuthRule
} from './lib/site-auth.js';

const $ = (selector) => document.querySelector(selector);
const rpcUrl = $('#rpcUrl');
const rpcSecret = $('#rpcSecret');
const downloadDir = $('#downloadDir');
const split = $('#split');
const maxConnection = $('#maxConnection');
const minSplitSize = $('#minSplitSize');
const autoIntercept = $('#autoIntercept');
const adaptiveConnections = $('#adaptiveConnections');
const preserveRemoteTime = $('#preserveRemoteTime');
const permissionState = $('#permissionState');
const permissionHint = $('#permissionHint');
const heroStatus = $('#heroStatus');
const heroStatusText = $('#heroStatusText');
const testResult = $('#testResult');
const saveHint = $('#saveHint');
const saveButton = $('#saveButton');
const connectionModeAuto = $('#connectionModeAuto');
const connectionModeManual = $('#connectionModeManual');
const autoConnectButton = $('#autoConnectButton');
const autoConnectResult = $('#autoConnectResult');
const autoConnectPill = $('#autoConnectPill');
const advancedConnection = $('#advancedConnection');
const siteAuthOrigin = $('#siteAuthOrigin');
const siteAuthType = $('#siteAuthType');
const siteAuthToken = $('#siteAuthToken');
const siteAuthSubdomains = $('#siteAuthSubdomains');
const siteAuthSave = $('#siteAuthSave');
const siteAuthClearForm = $('#siteAuthClearForm');
const siteAuthMessage = $('#siteAuthMessage');
const siteAuthList = $('#siteAuthList');
const siteAuthCount = $('#siteAuthCount');

let settings = null;
let siteAuthRules = [];
let autoConnectBusy = false;

function setHero(state, text) {
  heroStatus.className = `hero-status ${state}`;
  heroStatusText.textContent = text;
}

function setResult(text, tone = '') {
  testResult.textContent = text;
  testResult.className = `inline-result${tone ? ` is-${tone}` : ''}`;
}

function setSaveHint(text, tone = '') {
  saveHint.textContent = text;
  saveHint.style.color = tone === 'error' ? 'var(--danger)' : tone === 'ok' ? 'var(--ok)' : '';
}

function selectedConnectionMode() {
  return connectionModeManual?.checked ? 'manual' : 'auto';
}

function setAutoResult(text, tone = '') {
  autoConnectResult.textContent = text || '';
  autoConnectResult.className = `inline-result${tone ? ` is-${tone}` : ''}`;
}

function setAutoPill(state, text) {
  autoConnectPill.className = `mini-pill${state ? ` ${state}` : ''}`;
  autoConnectPill.textContent = text;
}

function populate(values) {
  connectionModeAuto.checked = values.connectionMode !== 'manual';
  connectionModeManual.checked = values.connectionMode === 'manual';
  if (values.connectionMode === 'manual') advancedConnection.open = true;
  rpcUrl.value = values.rpcUrl;
  rpcSecret.value = values.rpcSecret;
  downloadDir.value = values.downloadDir;
  split.value = String(values.split);
  maxConnection.value = String(values.maxConnectionPerServer);
  minSplitSize.value = values.minSplitSize;
  autoIntercept.checked = Boolean(values.autoIntercept);
  adaptiveConnections.checked = Boolean(values.adaptiveConnections);
  preserveRemoteTime.checked = values.preserveRemoteTime === true;
}

async function refreshPermissionUi() {
  const granted = await chrome.permissions.contains({ permissions: ['downloads'] }).catch(() => false);
  permissionState.classList.toggle('is-granted', granted);
  permissionState.textContent = granted
    ? 'downloads 权限已授予。自动接管可以在保存后启用。'
    : '尚未获得 downloads 权限。勾选自动接管并保存时，浏览器会请求授权。';
  permissionHint.textContent = granted ? 'downloads 已授权' : '可选权限';
  return granted;
}

async function testConnection({ quiet = false } = {}) {
  const value = rpcSecret.value.trim();
  if (!value) {
    setHero('is-offline', '未配置 Secret');
    if (!quiet) setResult('请先填写 RPC Secret。', 'error');
    return false;
  }
  let url;
  try {
    url = normalizeRpcUrl(rpcUrl.value);
  } catch (error) {
    setHero('is-offline', '地址无效');
    if (!quiet) setResult(error.message, 'error');
    return false;
  }
  setHero('is-checking', '正在连接…');
  if (!quiet) setResult('正在测试连接…');
  try {
    const client = new Aria2Client({ rpcUrl: url, rpcSecret: value, timeoutMs: 5000 });
    const result = await client.testConnection();
    setHero('is-online', `aria2 ${result.version} 在线`);
    setResult(`连接成功：aria2 ${result.version}，活动 ${result.active}，等待 ${result.waiting}。`, 'ok');
    return true;
  } catch (error) {
    setHero('is-offline', '连接失败');
    setResult(redactText(error.message), 'error');
    return false;
  }
}

async function autoConnectNow({ quiet = false } = {}) {
  if (autoConnectBusy) return false;
  autoConnectBusy = true;
  autoConnectButton.disabled = true;
  if (!quiet) setAutoResult('正在连接本机服务…');
  try {
    const connection = await nativeConnect();
    if (connection.ok) {
      settings = await saveSettings({
        connectionMode: 'auto',
        rpcUrl: connection.rpcUrl,
        rpcSecret: connection.rpcSecret
      });
      const wasOpen = advancedConnection.open;
      populate(settings);
      advancedConnection.open = wasOpen && settings.connectionMode === 'manual';
      setHero('is-online', `aria2 ${connection.engineVersion || ''} 在线`);
      setAutoPill('is-online', '已连接');
      setAutoResult('已连接到本机下载服务，无需手动填写密钥。', 'ok');
      return true;
    }
    const label = connection.errorCode === 'ENGINE_OUTDATED' ? '需要升级'
      : (connection.errorCode === 'ENGINE_NOT_INSTALLED' ? '未安装' : '未连接');
    setAutoPill('is-offline', label);
    setHero('is-offline', '未连接');
    setAutoResult(nativeFriendlyError(connection.errorCode), 'error');
    return false;
  } catch {
    setAutoPill('is-offline', '未连接');
    setAutoResult('本机下载服务暂时不可用，请重试。', 'error');
    return false;
  } finally {
    autoConnectBusy = false;
    autoConnectButton.disabled = false;
  }
}

async function refreshAutoConnectionUi() {
  const mode = selectedConnectionMode();
  autoConnectButton.classList.toggle('hidden', mode !== 'auto');
  if (mode === 'manual') {
    setAutoPill('', '手动模式');
    setAutoResult('当前为手动连接模式，请在下方高级设置中填写连接信息。');
    return;
  }
  setAutoPill('', '正在检测…');
  let probe;
  try { probe = await nativeProbe(); }
  catch { probe = { ok: false, errorCode: 'NATIVE_HOST_UNAVAILABLE' }; }
  if (!probe.ok) {
    if (settings?.rpcSecret && await testConnection({ quiet: true })) {
      setAutoPill('is-online', '已连接');
      setAutoResult('已通过已保存的连接信息连接到本机服务。', 'ok');
      return;
    }
    setAutoPill('is-offline', '未检测到');
    setHero('is-offline', '未检测到本机服务');
    setAutoResult('自动连接暂不可用。请确认已安装 FastDownload 1.2.1，或切换到手动连接。');
    return;
  }
  if (!probe.installed) {
    setAutoPill('is-offline', '未安装');
    setHero('is-offline', '未安装本机服务');
    setAutoResult('尚未安装 FastDownload 1.2.1 Windows 配套程序。');
    return;
  }
  if (probe.compatible === false) {
    setAutoPill('is-offline', '需要升级');
    setHero('is-offline', '需要升级');
    setAutoResult('本机下载引擎版本过旧，请运行 FastDownload 1.2.1 安装程序升级。');
    return;
  }
  if (!probe.engineRunning) {
    setAutoPill('is-offline', '服务未运行');
    setHero('is-offline', '服务未运行');
    setAutoResult('下载服务尚未启动，请在扩展弹窗中启动或修复本地服务。');
    return;
  }
  if (!probe.connected) {
    setAutoPill('', '需要连接');
    setHero('is-offline', '等待连接');
    setAutoResult('点击“立即连接”完成自动连接。');
    return;
  }
  setAutoPill('is-online', '已连接');
  setHero('is-online', `aria2 ${probe.engineVersion || ''} 在线`);
  setAutoResult('已连接到本机下载服务，无需手动填写密钥。', 'ok');
}

async function onSave() {
  const wantsAuto = autoIntercept.checked;
  const mode = selectedConnectionMode();
  const secret = rpcSecret.value.trim();
  if (mode === 'manual' && !secret) {
    advancedConnection.open = true;
    setSaveHint('手动连接需要填写 RPC Secret。', 'error');
    rpcSecret.focus();
    return;
  }
  saveButton.disabled = true;
  saveButton.textContent = '保存中…';
  setSaveHint('正在保存…');
  let granted = false;
  try {
    if (wantsAuto) {
      // This is deliberately the first awaited action: the click is still the user gesture
      // Chrome requires for an optional-permission prompt.
      granted = await chrome.permissions.request({ permissions: ['downloads'] });
      if (!granted) {
        setSaveHint('没有获得 downloads 权限，自动接管未开启；其他设置也尚未保存。', 'error');
        return;
      }
    }
    const next = await saveSettings({
      connectionMode: mode,
      rpcUrl: rpcUrl.value,
      rpcSecret: secret,
      downloadDir: downloadDir.value.trim(),
      split: Number(split.value),
      maxConnectionPerServer: Number(maxConnection.value),
      minSplitSize: minSplitSize.value,
      autoIntercept: wantsAuto,
      adaptiveConnections: adaptiveConnections.checked,
      preserveRemoteTime: preserveRemoteTime.checked
    });
    settings = next;
    populate(next);
    const adaptiveSync = await chrome.runtime.sendMessage({ type: 'fastdownload:sync-adaptive' }).catch(() => null);
    if (!wantsAuto) {
      await chrome.permissions.remove({ permissions: ['downloads'] }).catch(() => {});
      await chrome.runtime.sendMessage({ type: 'fastdownload:refresh-permissions' }).catch(() => {});
    } else {
      await chrome.runtime.sendMessage({ type: 'fastdownload:refresh-permissions' }).catch(() => {});
    }
    await refreshPermissionUi();
    let autoConnected = false;
    if (mode === 'auto') {
      autoConnected = await autoConnectNow({ quiet: true });
      if (!autoConnected) {
        setSaveHint('其他设置已保存；自动连接暂未成功，请在扩展弹窗中完成首次引导。', 'error');
        return;
      }
    }
    if (!adaptiveSync?.ok || (!next.adaptiveConnections && adaptiveSync.tracked > 0)) {
      setSaveHint('设置已保存；部分任务的连接数恢复将在后台重试。', 'error');
    } else {
      setSaveHint(`已保存 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`, 'ok');
    }
    if (mode === 'manual') await testConnection({ quiet: true });
  } catch (error) {
    setSaveHint(redactText(error.message), 'error');
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = '保存设置';
  }
}

function setSiteAuthMessage(text, tone = '') {
  siteAuthMessage.textContent = text;
  siteAuthMessage.className = `inline-result${tone ? ` is-${tone}` : ''}`;
}

function clearSiteAuthForm() {
  siteAuthOrigin.value = '';
  siteAuthType.value = 'bearer';
  siteAuthToken.value = '';
  siteAuthSubdomains.checked = false;
  setSiteAuthMessage('');
}

async function siteAuthPermissionState(rule) {
  const patterns = originPermissionPatterns(rule.origin, { includeSubdomains: rule.includeSubdomains });
  let origins = true;
  let webRequest = false;
  try {
    for (const pattern of patterns) {
      const granted = await chrome.permissions.contains({ origins: [pattern] });
      if (!granted) {
        origins = false;
        break;
      }
    }
    webRequest = await chrome.permissions.contains({ permissions: ['webRequest'] });
  } catch {
    origins = false;
    webRequest = false;
  }
  return { origins, webRequest };
}

async function renderSiteAuthRules() {
  siteAuthList.replaceChildren();
  siteAuthCount.textContent = `${siteAuthRules.length} 条`;
  if (siteAuthRules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'site-auth-empty';
    empty.textContent = '尚未配置站点授权。公开下载无需配置；需要登录或 API Token 的站点可在此添加。';
    siteAuthList.append(empty);
    return;
  }
  for (const rule of siteAuthRules) {
    const permission = await siteAuthPermissionState(rule);
    const item = document.createElement('div');
    item.className = 'site-auth-item';
    const meta = document.createElement('div');
    meta.className = 'site-auth-meta';
    const title = document.createElement('strong');
    title.textContent = siteAuthOriginSummary(rule) || rule.origin;
    const detail = document.createElement('span');
    detail.textContent = `${rule.includeSubdomains ? '已手动允许同站子域名（CDN 跳转解析）' : '仅精确 origin（默认）'} · ${permission.origins ? '站点访问权限已授予' : '缺少站点访问权限，请编辑并重新保存'} · ${permission.webRequest ? 'CDN 域名检测已启用' : '未启用 CDN 域名检测，请编辑并重新保存'}`;
    meta.append(title, detail);
    const actions = document.createElement('div');
    actions.className = 'site-auth-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'btn';
    edit.dataset.action = 'edit';
    edit.dataset.origin = rule.origin;
    edit.textContent = '编辑';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-ghost';
    remove.dataset.action = 'delete';
    remove.dataset.origin = rule.origin;
    remove.textContent = '删除';
    actions.append(edit, remove);
    item.append(meta, actions);
    siteAuthList.append(item);
  }
}

async function reloadSiteAuthRules() {
  siteAuthRules = await loadSiteAuthRules();
  await renderSiteAuthRules();
}

async function onSaveSiteAuth() {
  const rawToken = siteAuthToken.value.trim();
  let candidate;
  try {
    const origin = normalizeSiteOrigin(siteAuthOrigin.value);
    const existing = siteAuthRules.find((rule) => rule.origin === origin) || null;
    candidate = validateSiteAuthRule({
      origin,
      authType: 'bearer',
      token: rawToken || existing?.token || '',
      includeSubdomains: siteAuthSubdomains.checked
    });
  } catch (error) {
    setSiteAuthMessage(error.message, 'error');
    return;
  }
  const patterns = originPermissionPatterns(candidate.origin, { includeSubdomains: candidate.includeSubdomains });
  let granted = false;
  try {
    // This must be the first awaited action: the click is still the user
    // gesture required for the optional permission prompt. webRequest is
    // requested only so the extension can observe the redirect host of its own
    // preflight fetch and then ask for the actual CDN origin (never all sites).
    granted = await chrome.permissions.request({ permissions: ['webRequest'], origins: patterns });
  } catch (error) {
    setSiteAuthMessage(redactText(error.message), 'error');
    return;
  }
  if (!granted) {
    setSiteAuthMessage('未授予站点访问权限，站点授权未保存。请允许访问该站点后重试。', 'error');
    return;
  }
  try {
    const next = siteAuthRules.filter((rule) => rule.origin !== candidate.origin);
    next.push(candidate);
    siteAuthRules = await saveSiteAuthRules(next);
    siteAuthToken.value = '';
    setSiteAuthMessage('站点授权已保存；Token 只保存在本机 chrome.storage.local（非加密存储）。', 'ok');
    await renderSiteAuthRules();
    setSaveHint('站点授权已更新');
  } catch (error) {
    setSiteAuthMessage(redactText(error.message), 'error');
  }
}

async function onSiteAuthListClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const origin = button.dataset.origin;
  const rule = siteAuthRules.find((item) => item.origin === origin);
  if (!rule) return;
  if (button.dataset.action === 'edit') {
    siteAuthOrigin.value = rule.origin;
    siteAuthType.value = 'bearer';
    siteAuthToken.value = '';
    siteAuthSubdomains.checked = rule.includeSubdomains === true;
    siteAuthToken.placeholder = '留空则保留已保存的 Token';
    setSiteAuthMessage('正在编辑已保存规则；Token 留空将保留原值。');
    siteAuthToken.focus();
    return;
  }
  if (button.dataset.action === 'delete') {
    if (!window.confirm('删除该站点的授权配置？不会删除已下载文件；之后需要重新填写 Token。')) return;
    try {
      siteAuthRules = await saveSiteAuthRules(siteAuthRules.filter((item) => item.origin !== origin));
      let formOrigin = '';
      try {
        formOrigin = siteAuthOrigin.value.trim() ? normalizeSiteOrigin(siteAuthOrigin.value) : '';
      } catch {
        formOrigin = '';
      }
      if (formOrigin === origin) clearSiteAuthForm();
      setSiteAuthMessage('站点授权已删除。', 'ok');
      await renderSiteAuthRules();
    } catch (error) {
      setSiteAuthMessage(redactText(error.message), 'error');
    }
  }
}

async function init() {
  settings = await loadSettings();
  populate(settings);
  await refreshPermissionUi();
  await reloadSiteAuthRules();
  await refreshAutoConnectionUi();
  siteAuthToken.placeholder = '粘贴个人 API Token';
  siteAuthSave.addEventListener('click', () => onSaveSiteAuth());
  siteAuthClearForm.addEventListener('click', () => {
    clearSiteAuthForm();
    siteAuthToken.placeholder = '粘贴个人 API Token';
  });
  siteAuthList.addEventListener('click', (event) => onSiteAuthListClick(event));
  siteAuthToken.addEventListener('input', () => setSiteAuthMessage(''));
  $('#toggleSiteAuthToken').addEventListener('click', (event) => {
    const showing = siteAuthToken.type === 'text';
    siteAuthToken.type = showing ? 'password' : 'text';
    event.target.textContent = showing ? '显示' : '隐藏';
  });
  siteAuthOrigin.addEventListener('input', () => {
    siteAuthToken.placeholder = '粘贴个人 API Token';
    setSiteAuthMessage('');
  });
  for (const input of [rpcUrl, rpcSecret, downloadDir, split, maxConnection, minSplitSize, adaptiveConnections, preserveRemoteTime]) {
    input.addEventListener('input', () => setSaveHint('有未保存的修改'));
    input.addEventListener('change', () => setSaveHint('有未保存的修改'));
  }
  adaptiveConnections.addEventListener('change', () => setSaveHint(adaptiveConnections.checked
    ? '启用后，新任务从 1 个连接起步，由后台自动探测并发数'
     : '保存后停止自动调节，并恢复已登记任务的原始连接上限'));
  autoIntercept.addEventListener('change', () => {
    setSaveHint(autoIntercept.checked
      ? '保存时会请求 downloads 权限'
      : '保存时会移除 downloads 可选权限');
  });
  $('#toggleSecret').addEventListener('click', (event) => {
    const showing = rpcSecret.type === 'text';
    rpcSecret.type = showing ? 'password' : 'text';
    event.target.textContent = showing ? '显示' : '隐藏';
  });
  $('#testButton').addEventListener('click', () => testConnection());
  $('#resetParams').addEventListener('click', () => {
    downloadDir.value = '';
    split.value = String(DEFAULT_SETTINGS.split);
    maxConnection.value = String(DEFAULT_SETTINGS.maxConnectionPerServer);
    minSplitSize.value = DEFAULT_SETTINGS.minSplitSize;
    preserveRemoteTime.checked = DEFAULT_SETTINGS.preserveRemoteTime === true;
    setSaveHint('已恢复参数默认值，点击保存后生效');
  });
  for (const radio of [connectionModeAuto, connectionModeManual]) {
    radio.addEventListener('change', () => {
      if (radio.checked) {
        const manual = selectedConnectionMode() === 'manual';
        advancedConnection.open = manual;
        autoConnectButton.classList.toggle('hidden', manual);
        setAutoPill('', manual ? '手动模式' : '等待保存');
        setAutoResult(manual
          ? '手动连接已选择，请在高级设置中填写连接信息并测试。'
          : '自动连接已选择，保存设置或点击“立即连接”完成连接。');
        setSaveHint('有未保存的修改');
      }
    });
  }
  autoConnectButton.addEventListener('click', () => autoConnectNow());
  saveButton.addEventListener('click', () => onSave());
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      onSave();
    }
  });
  if (selectedConnectionMode() === 'manual') {
    if (settings.rpcSecret) {
      await testConnection({ quiet: true });
    } else {
      setHero('is-offline', '未配置 Secret');
      setResult('请填写本机 RPC Secret，或切换为自动连接。');
    }
  }
}

init().catch((error) => {
  setHero('is-offline', '设置加载失败');
  setSaveHint(redactText(error.message), 'error');
});
