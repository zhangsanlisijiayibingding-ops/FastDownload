import { redactUrl } from './privacy.js';

export function formatBytes(value, decimals = 1) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const n = bytes / 1024 ** exp;
  const digits = exp === 0 ? 0 : n >= 100 ? 0 : decimals;
  return `${n.toFixed(digits)} ${units[exp]}`;
}

export function formatSpeed(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${formatBytes(n)}/s`;
}

export function formatEta(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1) return '<1 秒';
  if (n < 60) return `${Math.round(n)} 秒`;
  if (n < 3600) return `${Math.floor(n / 60)} 分 ${Math.round(n % 60)} 秒`;
  if (n < 86400) return `${Math.floor(n / 3600)} 小时 ${Math.floor((n % 3600) / 60)} 分`;
  return `${Math.floor(n / 86400)} 天 ${Math.floor((n % 86400) / 3600)} 小时`;
}

export function taskName(task) {
  const torrentName = task?.bittorrent?.info?.name;
  if (torrentName) return torrentName;
  const file = task?.files?.[0];
  if (file?.path) {
    const base = String(file.path).split(/[\\/]/).filter(Boolean).pop();
    if (base && base !== '[METADATA]') return safeDecode(base);
  }
  const uri = file?.uris?.[0]?.uri;
  if (uri) {
    try {
      const u = new URL(uri);
      const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      if (base) return base;
      return u.hostname;
    } catch {
      return redactUrl(uri);
    }
  }
  return task?.gid ? `任务 ${String(task.gid).slice(0, 8)}` : '未命名任务';
}

export function taskProgress(task) {
  const total = Number(task?.totalLength) || 0;
  const completed = Number(task?.completedLength) || 0;
  const speed = Number(task?.downloadSpeed) || 0;
  let percent = total > 0 ? (completed / total) * 100 : 0;
  if (task?.status === 'complete') percent = 100;
  percent = Math.max(0, Math.min(100, percent));
  const eta = speed > 0 && total > completed ? (total - completed) / speed : null;
  return {
    total,
    completed,
    speed,
    percent,
    eta,
    indeterminate: total <= 0 && task?.status === 'active'
  };
}

const STATUS = {
  active: { label: '下载中', tone: 'active' },
  waiting: { label: '等待中', tone: 'waiting' },
  paused: { label: '已暂停', tone: 'paused' },
  complete: { label: '已完成', tone: 'complete' },
  error: { label: '失败', tone: 'error' },
  removed: { label: '已移除', tone: 'muted' }
};

export function statusInfo(status) {
  return STATUS[status] || { label: status || '未知', tone: 'muted' };
}

export function isFinished(task) {
  return task?.status === 'complete' || task?.status === 'error' || task?.status === 'removed';
}

export function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function extractHttpUrls(text) {
  const found = String(text ?? '').match(/https?:\/\/[^\s"'<>]+/gi) || [];
  const urls = [];
  const seen = new Set();
  for (let raw of found) {
    raw = raw.replace(/[),.;，。；）]+$/g, '');
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      url.hash = '';
      const clean = url.toString();
      if (!seen.has(clean)) {
        seen.add(clean);
        urls.push(clean);
      }
    } catch {
      // Ignore malformed candidates rather than guessing.
    }
  }
  return urls;
}
