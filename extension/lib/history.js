import { redactError, redactUrl, isUrlFingerprint, urlFingerprint } from './privacy.js';

export const HISTORY_KEY = 'fastDownloadHistory';
export const HISTORY_CORRUPT_KEY = 'fastDownloadHistoryCorrupt';
export const HISTORY_SCHEMA_VERSION = 2;
export const MAX_HISTORY_RECORDS = 1000;
export const MAX_HISTORY_TOMBSTONES = 1000;
export const MAX_TASK_INSTANCES = 1000;
// Leave headroom in chrome.storage.local's 10 MB quota for settings and
// future non-history keys. This is deliberately conservative.
export const MAX_HISTORY_BYTES = 4 * 1024 * 1024;

export const TERMINAL_HISTORY_STATUSES = Object.freeze(['complete', 'error', 'removed']);

const GID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;
const RECORD_FIELDS = Object.freeze([
  'id',
  'gid',
  'serverFingerprint',
  'instanceId',
  'fileName',
  'displayUrl',
  'urlFingerprint',
  'totalLength',
  'completedLength',
  'status',
  'errorCode',
  'errorMessage',
  'startedAt',
  'finishedAt',
  'observedAt'
]);

function byteLength(value) {
  const text = JSON.stringify(value);
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(text, 'utf8');
  return new TextEncoder().encode(text).length;
}

function nonNegativeInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function finiteTimestamp(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function safeRandomId() {
  try {
    if (globalThis.crypto?.randomUUID) return 'legacy-' + globalThis.crypto.randomUUID();
  } catch {
    // Fall through to a deterministic fallback below.
  }
  return 'legacy-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

async function sha256Hex(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持 SHA-256，无法建立下载历史。');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isValidHistoryGid(value) {
  return typeof value === 'string' && GID_PATTERN.test(value);
}

export function isValidHistoryFingerprint(value) {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value);
}

export function createEmptyHistoryState() {
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    records: [],
    tombstones: [],
    instances: {},
    pendingClear: false,
    pendingClearAt: 0
  };
}

/**
 * Hash the RPC endpoint, not the RPC secret. A server fingerprint keeps
 * records from different aria2 instances separate when the extension is
 * pointed at another loopback endpoint.
 */
export async function serverFingerprintForRpcUrl(rpcUrl) {
  try {
    const url = new URL(String(rpcUrl ?? '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return await urlFingerprint(url.toString());
  } catch {
    return '';
  }
}

export async function historyIdFor(serverFingerprint, gid, urlHash, totalLength, instanceId = '') {
  const parts = [serverFingerprint, gid, urlHash || '', nonNegativeInt(totalLength)];
  if (instanceId) parts.push(String(instanceId));
  return sha256Hex(parts.join('|'));
}

function makeInstanceId() {
  try {
    if (globalThis.crypto?.randomUUID) return 'instance-' + globalThis.crypto.randomUUID();
  } catch {
    // Fall through to a random fallback below.
  }
  return 'instance-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function safeBaseName(value) {
  const raw = String(value ?? '').replace(/[\\/]+$/, '');
  const base = raw.split(/[\\/]/).filter(Boolean).pop() || '';
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function sanitizeFileName(value) {
  let name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  name = name.split(/[\\/]/).pop() || name;
  if (name.length > 180) name = name.slice(0, 180);
  return name || '未命名文件';
}

function firstTaskUri(task) {
  for (const file of Array.isArray(task?.files) ? task.files : []) {
    for (const item of Array.isArray(file?.uris) ? file.uris : []) {
      if (typeof item?.uri === 'string' && item.uri) return item.uri;
    }
  }
  return '';
}

async function taskContentSignature(task) {
  const gid = String(task?.gid || '');
  const uri = firstTaskUri(task);
  const urlHash = uri ? await urlFingerprint(uri) : null;
  const totalLength = nonNegativeInt(task?.totalLength);
  const fileName = historyFileName(task, uri, gid);
  return {
    uri,
    urlHash,
    totalLength,
    fileName,
    signature: [urlHash || '', totalLength, fileName].join('|')
  };
}

function historyFileName(task, uri, gid) {
  const filePath = Array.isArray(task?.files)
    ? task.files.find((file) => typeof file?.path === 'string' && file.path)?.path
    : '';
  let name = safeBaseName(filePath);
  const urlBase = uri ? safeBaseName((() => { try { return new URL(uri).pathname; } catch { return ''; } })()) : '';
  if (!name) name = urlBase || (gid ? `任务 ${String(gid).slice(0, 8)}` : '未命名文件');
  if (urlBase && name === urlBase && uri && redactUrl(uri).includes('[已隐藏文件名]')) {
    name = '[已隐藏文件名]';
  }
  return sanitizeFileName(name);
}

/**
 * Convert an aria2 task into a history record. Only terminal states are
 * admitted; raw URLs and unsanitized errors are never copied into the record.
 */
export async function historyRecordFromTask(task, {
  serverFingerprint,
  instanceId = null,
  recordId = null,
  now = Date.now()
} = {}) {
  if (!task || typeof task !== 'object') return null;
  const status = String(task.status || '');
  if (!TERMINAL_HISTORY_STATUSES.includes(status)) return null;
  if (!isValidHistoryFingerprint(serverFingerprint) || !isValidHistoryGid(String(task.gid || ''))) return null;

  const gid = String(task.gid);
  const uri = firstTaskUri(task);
  const urlHash = uri ? await urlFingerprint(uri) : null;
  const totalLength = nonNegativeInt(task.totalLength);
  const completedLength = nonNegativeInt(task.completedLength);
  const safeInstanceId = typeof instanceId === 'string' && ID_PATTERN.test(instanceId) ? instanceId : null;
  const id = typeof recordId === 'string' && ID_PATTERN.test(recordId)
    ? recordId
    : await historyIdFor(serverFingerprint, gid, urlHash, totalLength, safeInstanceId || '');
  const observedAt = finiteTimestamp(now, Date.now());
  const errorCode = task.errorCode === undefined || task.errorCode === null || task.errorCode === ''
    ? null
    : String(task.errorCode).slice(0, 64);
  const errorMessage = status === 'error' && typeof task.errorMessage === 'string' && task.errorMessage
    ? redactError(task.errorMessage)
    : null;

  return {
    id,
    gid,
    serverFingerprint,
    instanceId: safeInstanceId,
    fileName: historyFileName(task, uri, gid),
    displayUrl: uri ? redactUrl(uri) : '',
    urlFingerprint: urlHash,
    totalLength,
    completedLength,
    status,
    errorCode,
    errorMessage,
    startedAt: 0,
    finishedAt: observedAt,
    observedAt
  };
}

function stableRecordId(raw, now) {
  if (typeof raw?.id === 'string' && ID_PATTERN.test(raw.id)) return raw.id;
  return safeRandomId();
}

/**
 * Whitelist persisted records. Legacy raw `url`/`dir` fields are deliberately
 * dropped; a displayed URL is always routed through redactUrl.
 */
export function normalizeHistoryRecord(raw, { allowMissingId = false, now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const gid = String(raw.gid || '');
  const serverFingerprint = String(raw.serverFingerprint || '');
  if (!isValidHistoryGid(gid) || !isValidHistoryFingerprint(serverFingerprint)) return null;
  const status = String(raw.status || '');
  if (!TERMINAL_HISTORY_STATUSES.includes(status)) return null;

  let id = typeof raw.id === 'string' ? raw.id : '';
  if (!ID_PATTERN.test(id)) {
    if (!allowMissingId) return null;
    id = stableRecordId(raw, now);
  }

  let displayUrl = typeof raw.displayUrl === 'string' ? raw.displayUrl : '';
  if (!displayUrl && typeof raw.url === 'string') displayUrl = raw.url;
  displayUrl = displayUrl ? redactUrl(displayUrl) : '';
  if (displayUrl.length > 600) displayUrl = displayUrl.slice(0, 600);

  let urlHash = typeof raw.urlFingerprint === 'string' && isUrlFingerprint(raw.urlFingerprint)
    ? raw.urlFingerprint
    : null;

  const observedAt = finiteTimestamp(raw.observedAt, finiteTimestamp(now, Date.now()));
  const finishedAt = finiteTimestamp(raw.finishedAt, observedAt);
  const startedAt = finiteTimestamp(raw.startedAt, 0);
  const errorMessage = typeof raw.errorMessage === 'string' && raw.errorMessage
    ? redactError(raw.errorMessage)
    : null;
  const errorCode = raw.errorCode === undefined || raw.errorCode === null || raw.errorCode === ''
    ? null
    : String(raw.errorCode).slice(0, 64);

  const instanceId = typeof raw.instanceId === 'string' && ID_PATTERN.test(raw.instanceId)
    ? raw.instanceId
    // Phase 12.3 records had no instance id; their record id is the only
    // stable identity available and is retained for migration.
    : (allowMissingId ? id : id);
  const record = {
    id,
    gid,
    serverFingerprint,
    instanceId,
    fileName: sanitizeFileName(raw.fileName || `任务 ${gid.slice(0, 8)}`),
    displayUrl,
    urlFingerprint: urlHash,
    totalLength: nonNegativeInt(raw.totalLength),
    completedLength: nonNegativeInt(raw.completedLength),
    status,
    errorCode,
    errorMessage,
    startedAt,
    finishedAt,
    observedAt
  };
  return record;
}

function normalizeTombstone(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : '';
  const gid = String(raw.gid || '');
  const serverFingerprint = String(raw.serverFingerprint || '');
  if (!id || !isValidHistoryGid(gid) || !isValidHistoryFingerprint(serverFingerprint)) return null;
  return {
    id,
    gid,
    serverFingerprint,
    instanceId: typeof raw.instanceId === 'string' && ID_PATTERN.test(raw.instanceId)
      ? raw.instanceId
      : null,
    urlFingerprint: typeof raw.urlFingerprint === 'string' && isUrlFingerprint(raw.urlFingerprint)
      ? raw.urlFingerprint
      : null,
    totalLength: nonNegativeInt(raw.totalLength),
    deletedAt: finiteTimestamp(raw.deletedAt, finiteTimestamp(now, Date.now()))
  };
}

function dedupeById(items) {
  const map = new Map();
  for (const item of items) {
    if (item && !map.has(item.id)) map.set(item.id, item);
  }
  return [...map.values()];
}

const INSTANCE_STATUSES = new Set(['active', 'waiting', 'paused', 'terminal', 'stale']);

function instanceKey(serverFingerprint, gid) {
  return `${serverFingerprint}|${gid}`;
}

function contentSignature(record) {
  return [record?.urlFingerprint || '', nonNegativeInt(record?.totalLength), record?.fileName || ''].join('|');
}

function normalizeInstance(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const instanceId = typeof raw.instanceId === 'string' && ID_PATTERN.test(raw.instanceId) ? raw.instanceId : '';
  if (!instanceId) return null;
  const status = String(raw.status || '');
  if (!INSTANCE_STATUSES.has(status)) return null;
  return {
    instanceId,
    status,
    observedAt: finiteTimestamp(raw.observedAt, finiteTimestamp(now, Date.now())),
    urlFingerprint: typeof raw.urlFingerprint === 'string' && isUrlFingerprint(raw.urlFingerprint)
      ? raw.urlFingerprint
      : null,
    totalLength: nonNegativeInt(raw.totalLength),
    fileName: sanitizeFileName(raw.fileName || ''),
    contentSignature: typeof raw.contentSignature === 'string' && raw.contentSignature
      ? raw.contentSignature
      : [typeof raw.urlFingerprint === 'string' && isUrlFingerprint(raw.urlFingerprint) ? raw.urlFingerprint : '', nonNegativeInt(raw.totalLength), sanitizeFileName(raw.fileName || '')].join('|'),
    presentInStopped: raw.presentInStopped === true
  };
}

function deriveInstances(records, existing = {}) {
  const instances = { ...existing };
  const sorted = [...records].sort((a, b) =>
    (b.observedAt || b.finishedAt || 0) - (a.observedAt || a.finishedAt || 0)
  );
  for (const record of sorted) {
    const key = instanceKey(record.serverFingerprint, record.gid);
    if (instances[key]) continue;
    instances[key] = {
      instanceId: record.instanceId || record.id,
      status: 'terminal',
      observedAt: record.observedAt || record.finishedAt || 0,
      urlFingerprint: record.urlFingerprint || null,
      totalLength: record.totalLength || 0,
      fileName: record.fileName || '',
      contentSignature: contentSignature(record),
      // An old record may still be present in aria2; absence will be
      // established by the next successful stopped snapshot.
      presentInStopped: true
    };
  }
  return instances;
}

/**
 * Normalize a v1 or legacy state without touching storage. Unsupported future
 * schema versions are reported instead of being silently rewritten.
 */
export function normalizeHistoryState(raw, { now = Date.now() } = {}) {
  if (raw === undefined || raw === null) {
    return { state: createEmptyHistoryState(), corrupt: false, unsupported: false, migrated: false };
  }

  let body;
  let migrated = false;
  if (Array.isArray(raw)) {
    body = { schemaVersion: 0, records: raw, tombstones: [] };
    migrated = true;
  } else if (typeof raw === 'object') {
    body = raw;
    const version = body.schemaVersion;
    if (version !== undefined && version !== null && !Number.isInteger(Number(version))) {
      return { state: createEmptyHistoryState(), corrupt: true, unsupported: false, migrated: false };
    }
    const numericVersion = version === undefined || version === null ? 0 : Number(version);
    if (numericVersion > HISTORY_SCHEMA_VERSION) {
      return { state: createEmptyHistoryState(), corrupt: false, unsupported: true, migrated: false };
    }
    migrated = numericVersion !== HISTORY_SCHEMA_VERSION;
  } else {
    return { state: createEmptyHistoryState(), corrupt: true, unsupported: false, migrated: false };
  }

  if (!Array.isArray(body.records)) {
    return { state: createEmptyHistoryState(), corrupt: true, unsupported: false, migrated: false };
  }
  if (body.tombstones !== undefined && !Array.isArray(body.tombstones)) {
    return { state: createEmptyHistoryState(), corrupt: true, unsupported: false, migrated: false };
  }
  if (body.instances !== undefined && (!body.instances || typeof body.instances !== 'object' || Array.isArray(body.instances))) {
    return { state: createEmptyHistoryState(), corrupt: true, unsupported: false, migrated: false };
  }

  const allowMissingId = migrated;
  const records = dedupeById(
    body.records
      .map((record) => normalizeHistoryRecord(record, { allowMissingId, now }))
      .filter(Boolean)
  );
  const tombstones = dedupeById(
    (body.tombstones || [])
      .map((tombstone) => normalizeTombstone(tombstone, now))
      .filter(Boolean)
  );

  const normalizedInstances = {};
  for (const [key, value] of Object.entries(body.instances || {})) {
    const parts = String(key).split('|');
    if (parts.length !== 2 || !isValidHistoryFingerprint(parts[0]) || !isValidHistoryGid(parts[1])) continue;
    const instance = normalizeInstance(value, now);
    if (instance) normalizedInstances[`${parts[0]}|${parts[1]}`] = instance;
  }
  const instances = deriveInstances(records, normalizedInstances);
  if (Object.keys(instances).length > Object.keys(normalizedInstances).length) migrated = true;

  return {
    state: {
      schemaVersion: HISTORY_SCHEMA_VERSION,
      records,
      tombstones,
      instances,
      pendingClear: body.pendingClear === true,
      pendingClearAt: finiteTimestamp(body.pendingClearAt, 0)
    },
    corrupt: false,
    unsupported: false,
    migrated
  };
}

function mergeRecords(existing, incoming) {
  if (!existing) return incoming;
  const statusRank = { removed: 1, error: 2, complete: 3 };
  const existingRank = statusRank[existing.status] || 0;
  const incomingRank = statusRank[incoming.status] || 0;
  const status = incomingRank >= existingRank ? incoming.status : existing.status;
  const keepIncomingError = status === 'error' && incoming.status === 'error';
  return {
    id: existing.id,
    gid: existing.gid,
    serverFingerprint: existing.serverFingerprint,
    instanceId: existing.instanceId || incoming.instanceId,
    fileName: incoming.fileName || existing.fileName,
    displayUrl: incoming.displayUrl || existing.displayUrl,
    urlFingerprint: incoming.urlFingerprint || existing.urlFingerprint,
    totalLength: Math.max(existing.totalLength || 0, incoming.totalLength || 0),
    completedLength: Math.max(existing.completedLength || 0, incoming.completedLength || 0),
    status,
    errorCode: status === 'complete'
      ? null
      : (keepIncomingError ? (incoming.errorCode ?? existing.errorCode) : existing.errorCode),
    errorMessage: status === 'complete'
      ? null
      : (keepIncomingError ? (incoming.errorMessage ?? existing.errorMessage) : existing.errorMessage),
    startedAt: existing.startedAt || incoming.startedAt || 0,
    finishedAt: existing.finishedAt || incoming.finishedAt || 0,
    // Repeated stopped-task syncs must not rewrite the whole history every
    // alarm just to advance observedAt for an unchanged terminal result.
    observedAt: existing.status === incoming.status
      ? existing.observedAt
      : Math.max(existing.observedAt || 0, incoming.observedAt || 0)
  };
}

function sortNewestFirst(records) {
  return [...records].sort((a, b) => {
    const byFinished = (b.finishedAt || b.observedAt || 0) - (a.finishedAt || a.observedAt || 0);
    if (byFinished !== 0) return byFinished;
    return (b.observedAt || 0) - (a.observedAt || 0);
  });
}

function pruneState(state, {
  maxRecords = MAX_HISTORY_RECORDS,
  maxBytes = MAX_HISTORY_BYTES,
  maxTombstones = MAX_HISTORY_TOMBSTONES,
  maxInstances = MAX_TASK_INSTANCES
} = {}) {
  let records = sortNewestFirst(state.records).slice(0, Math.max(0, maxRecords));
  let tombstones = [...state.tombstones]
    .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
    .slice(0, Math.max(0, maxTombstones));
  let instanceEntries = Object.entries(state.instances || {})
    .sort((a, b) => (b[1]?.observedAt || 0) - (a[1]?.observedAt || 0))
    .slice(0, Math.max(0, maxInstances));
  const build = () => ({
    schemaVersion: HISTORY_SCHEMA_VERSION,
    records,
    tombstones,
    instances: Object.fromEntries(instanceEntries),
    pendingClear: state.pendingClear === true,
    pendingClearAt: finiteTimestamp(state.pendingClearAt, 0)
  });
  while (records.length > 0 && byteLength(build()) > maxBytes) {
    const dropped = records.pop();
    // Drop the terminal instance that belonged to the evicted record too;
    // otherwise stale instance metadata alone can exhaust the byte budget
    // while every history record is removed.
    const key = instanceKey(dropped.serverFingerprint, dropped.gid);
    const index = instanceEntries.findIndex(([entryKey, value]) =>
      entryKey === key && value.instanceId === dropped.instanceId
    );
    if (index >= 0) instanceEntries.splice(index, 1);
  }
  while (tombstones.length > 0 && byteLength(build()) > maxBytes) tombstones.pop();
  while (instanceEntries.length > 0 && byteLength(build()) > maxBytes) instanceEntries.pop();
  return build();
}

function tombstoneFor(record, now = Date.now()) {
  return {
    id: record.id,
    gid: record.gid,
    serverFingerprint: record.serverFingerprint,
    instanceId: record.instanceId || null,
    urlFingerprint: record.urlFingerprint || null,
    totalLength: record.totalLength || 0,
    deletedAt: now
  };
}

export function historyTombstoneForRecord(record, now = Date.now()) {
  return tombstoneFor(record, now);
}

export class HistoryCorruptError extends Error {
  constructor(message = '下载历史数据已损坏，未覆盖现有数据。') {
    super(message);
    this.name = 'HistoryCorruptError';
    this.code = 'HISTORY_CORRUPT';
  }
}

export class HistorySchemaUnsupportedError extends Error {
  constructor(message = '下载历史 schema 版本高于当前扩展支持范围。') {
    super(message);
    this.name = 'HistorySchemaUnsupportedError';
    this.code = 'HISTORY_SCHEMA_UNSUPPORTED';
  }
}

/**
 * Single writer for fastDownloadHistory. Callers in the service worker use
 * this repository; popup reads through read() and never writes the database.
 */
export class HistoryRepository {
  constructor({
    storage = globalThis.chrome?.storage?.local,
    now = () => Date.now(),
    maxRecords = MAX_HISTORY_RECORDS,
    maxTombstones = MAX_HISTORY_TOMBSTONES,
    maxBytes = MAX_HISTORY_BYTES
  } = {}) {
    this.storage = storage;
    this.now = now;
    this.maxRecords = maxRecords;
    this.maxTombstones = maxTombstones;
    this.maxBytes = maxBytes;
    this.queue = Promise.resolve();
  }

  _withLock(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  async _loadRaw() {
    if (!this.storage || typeof this.storage.get !== 'function') {
      throw new Error('chrome.storage.local 不可用，无法读取下载历史。');
    }
    const stored = await this.storage.get(HISTORY_KEY);
    const raw = stored && Object.prototype.hasOwnProperty.call(stored, HISTORY_KEY)
      ? stored[HISTORY_KEY]
      : undefined;
    const normalized = normalizeHistoryState(raw, { now: this.now() });
    return { raw, ...normalized };
  }

  _prune(state) {
    return pruneState(state, {
      maxRecords: this.maxRecords,
      maxTombstones: this.maxTombstones,
      maxBytes: this.maxBytes
    });
  }

  async _save(state) {
    const pruned = this._prune(state);
    if (!this.storage || typeof this.storage.set !== 'function') {
      throw new Error('chrome.storage.local 不可用，无法保存下载历史。');
    }
    await this.storage.set({ [HISTORY_KEY]: pruned });
    return pruned;
  }

  async _noteCorrupt() {
    // Do not copy possibly sensitive corrupt bytes into another key. Keep a
    // small marker so diagnostics can distinguish corruption from an empty DB.
    try {
      if (this.storage && typeof this.storage.set === 'function') {
        await this.storage.set({ [HISTORY_CORRUPT_KEY]: { savedAt: this.now(), reason: 'invalid-history-state' } });
      }
    } catch {
      // The corrupt marker is best effort; the caller still receives a clean
      // empty state and must not touch unrelated settings.
    }
  }

  async read() {
    try {
      const loaded = await this._loadRaw();
      return {
        ...loaded.state,
        corrupt: loaded.corrupt,
        unsupported: loaded.unsupported,
        error: null
      };
    } catch (error) {
      return {
        ...createEmptyHistoryState(),
        corrupt: false,
        unsupported: false,
        error: error?.message || '无法读取下载历史'
      };
    }
  }

  async initialize() {
    return this._withLock(async () => {
      const loaded = await this._loadRaw();
      if (loaded.unsupported || loaded.corrupt) return { state: loaded.state, corrupt: loaded.corrupt, unsupported: loaded.unsupported };
      const pruned = this._prune(loaded.state);
      if (loaded.raw === undefined || loaded.migrated || JSON.stringify(pruned) !== JSON.stringify(loaded.state)) {
        const saved = await this._save(pruned);
        return { state: saved, corrupt: false, unsupported: false };
      }
      return { state: loaded.state, corrupt: false, unsupported: false };
    });
  }

  async _resolveTaskRecord(state, task, serverFingerprint, now, {
    explicitInstanceId = null,
    forceNewInstance = false
  } = {}) {
    const gid = String(task?.gid || '');
    if (!isValidHistoryGid(gid)) return null;
    const meta = await historyRecordFromTask(task, { serverFingerprint, now });
    if (!meta) return null;
    const key = instanceKey(serverFingerprint, gid);
    const current = state.instances[key] || null;
    const metaSignature = contentSignature(meta);
    let instanceId = typeof explicitInstanceId === 'string' && ID_PATTERN.test(explicitInstanceId)
      ? explicitInstanceId
      : null;

    if (!instanceId && !forceNewInstance && current) {
      if (['active', 'waiting', 'paused'].includes(current.status)) {
        instanceId = current.instanceId;
      } else if (current.status === 'terminal' && current.contentSignature === metaSignature) {
        instanceId = current.instanceId;
      }
    }
    if (!instanceId && !forceNewInstance && !current) {
      const candidates = state.records
        .filter((record) => record.serverFingerprint === serverFingerprint && record.gid === gid)
        .sort((a, b) => (b.observedAt || b.finishedAt || 0) - (a.observedAt || a.finishedAt || 0));
      const match = candidates.find((record) => contentSignature(record) === metaSignature);
      if (match) instanceId = match.instanceId || match.id;
    }
    if (!instanceId && !forceNewInstance) {
      // Phase 12.3 tombstones were created before instance ids existed. They
      // have no instance registry entry once their record was deleted, so a
      // repeat stopped notification must be matched by the same legacy
      // content identity instead of receiving a brand-new random instance.
      // Requiring the legacy id and all identity fields avoids suppressing a
      // genuinely different download that happens to reuse the GID.
      const legacyId = await historyIdFor(serverFingerprint, gid, meta.urlFingerprint, meta.totalLength);
      const legacyTombstone = state.tombstones.find((item) =>
        !item.instanceId &&
        item.id === legacyId &&
        item.serverFingerprint === serverFingerprint &&
        item.gid === gid &&
        item.urlFingerprint === meta.urlFingerprint &&
        item.totalLength === meta.totalLength
      );
      if (legacyTombstone) instanceId = legacyId;
    }
    if (!instanceId) instanceId = makeInstanceId();

    const existingRecord = state.records.find((record) =>
      record.serverFingerprint === serverFingerprint &&
      record.gid === gid &&
      (record.instanceId || record.id) === instanceId
    ) || null;
    const tombstone = state.tombstones.find((item) =>
      item.serverFingerprint === serverFingerprint &&
      item.gid === gid &&
      (item.instanceId === instanceId || (!item.instanceId && item.id === instanceId))
    ) || null;
    const record = await historyRecordFromTask(task, {
      serverFingerprint,
      instanceId,
      recordId: existingRecord?.id || tombstone?.id || null,
      now
    });
    if (!record) return null;

    const previous = current && current.instanceId === instanceId ? current : null;
    const next = {
      instanceId,
      // The registry tracks lifecycle phase, not the terminal error/complete
      // state; it must stay 'terminal' so a later duplicate notification
      // resolves to the same instance.
      status: 'terminal',
      observedAt: previous && previous.status === 'terminal' ? previous.observedAt : now,
      urlFingerprint: record.urlFingerprint || null,
      totalLength: record.totalLength || 0,
      fileName: record.fileName || '',
      contentSignature: metaSignature,
      presentInStopped: previous && previous.status === 'terminal' ? previous.presentInStopped === true : true
    };
    const registryChanged = JSON.stringify(previous) !== JSON.stringify(next);
    state.instances[key] = next;
    return { record, registryChanged };
  }

  async observeActiveTasks(tasks, { serverFingerprint, now = this.now() } = {}) {
    return this._withLock(async () => {
      if (!isValidHistoryFingerprint(serverFingerprint)) {
        throw new Error('无效的 aria2 服务端标识。');
      }
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      if (loaded.corrupt) await this._noteCorrupt();
      let state = loaded.corrupt ? createEmptyHistoryState() : loaded.state;
      let changed = 0;
      for (const task of Array.isArray(tasks) ? tasks : []) {
        const status = String(task?.status || '');
        const gid = String(task?.gid || '');
        if (!['active', 'waiting', 'paused'].includes(status) || !isValidHistoryGid(gid)) continue;
        const descriptor = await taskContentSignature(task);
        const key = instanceKey(serverFingerprint, gid);
        const current = state.instances[key] || null;
        const instanceId = current && ['active', 'waiting', 'paused'].includes(current.status)
          ? current.instanceId
          : makeInstanceId();
        const next = {
          instanceId,
          status,
          observedAt: current && current.instanceId === instanceId && current.status === status
            ? current.observedAt
            : now,
          urlFingerprint: descriptor.urlHash,
          totalLength: descriptor.totalLength,
          fileName: descriptor.fileName,
          contentSignature: descriptor.signature,
          presentInStopped: false
        };
        if (JSON.stringify(current) !== JSON.stringify(next)) {
          state.instances[key] = next;
          changed += 1;
        }
      }
      if (changed === 0 && !loaded.migrated && !loaded.corrupt) {
        return { state, changed: 0 };
      }
      const saved = await this._save(state);
      return { state: saved, changed };
    });
  }

  async noteStoppedSnapshot(tasks, { serverFingerprint, now = this.now() } = {}) {
    return this._withLock(async () => {
      if (!isValidHistoryFingerprint(serverFingerprint)) {
        throw new Error('无效的 aria2 服务端标识。');
      }
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      if (loaded.corrupt) await this._noteCorrupt();
      const state = loaded.corrupt ? createEmptyHistoryState() : loaded.state;
      if (state.pendingClear) {
        // A pending clear must not let an old stopped snapshot keep mutating
        // terminal registry state. Active observations use their own path.
        return { state, changed: 0, pendingClear: true };
      }
      const gids = new Set(
        (Array.isArray(tasks) ? tasks : [])
          .filter((task) => TERMINAL_HISTORY_STATUSES.includes(String(task?.status || '')))
          .map((task) => String(task.gid || ''))
          .filter(Boolean)
      );
      const prefix = `${serverFingerprint}|`;
      let changed = 0;
      for (const [key, instance] of Object.entries(state.instances)) {
        if (!key.startsWith(prefix) || instance.status !== 'terminal') continue;
        const gid = key.slice(prefix.length);
        if (gids.has(gid)) {
          if (!instance.presentInStopped) {
            instance.presentInStopped = true;
            changed += 1;
          }
        } else {
          instance.status = 'stale';
          instance.presentInStopped = false;
          instance.observedAt = Math.max(instance.observedAt || 0, now);
          changed += 1;
        }
      }
      if (changed === 0 && !loaded.migrated && !loaded.corrupt) return { state, changed: 0 };
      const saved = await this._save(state);
      return { state: saved, changed };
    });
  }

  async upsertTasks(tasks, {
    serverFingerprint,
    now = this.now(),
    instanceId = null,
    forceNewInstance = false
  } = {}) {
    return this._withLock(async () => {
      if (!isValidHistoryFingerprint(serverFingerprint)) {
        throw new Error('无效的 aria2 服务端标识。');
      }
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      if (loaded.corrupt) await this._noteCorrupt();

      let state = loaded.corrupt ? createEmptyHistoryState() : loaded.state;
      if (state.pendingClear) {
        // Re-read under the repository lock immediately before the terminal
        // write. A clear that committed while this sync was in flight wins.
        return {
          state,
          changed: 0,
          skipped: Array.isArray(tasks) ? tasks.length : 0,
          pendingClear: true
        };
      }
      const byId = new Map(state.records.map((record) => [record.id, record]));
      let changed = 0;
      let skipped = 0;
      let registryChanged = 0;
      for (const task of Array.isArray(tasks) ? tasks : []) {
        const resolved = await this._resolveTaskRecord(state, task, serverFingerprint, now, {
          explicitInstanceId: instanceId,
          forceNewInstance
        });
        if (!resolved) continue;
        if (resolved.registryChanged) registryChanged += 1;
        const { record } = resolved;
        if (state.tombstones.some((tombstone) => tombstone.id === record.id)) {
          skipped += 1;
          continue;
        }
        const existing = byId.get(record.id);
        const merged = mergeRecords(existing, record);
        if (!existing || JSON.stringify(existing) !== JSON.stringify(merged)) changed += 1;
        byId.set(record.id, merged);
      }

      if (changed === 0 && registryChanged === 0 && !loaded.migrated && !loaded.corrupt) {
        return { state, changed: 0, skipped };
      }

      state = { ...state, records: [...byId.values()] };
      const saved = await this._save(state);
      return { state: saved, changed, skipped };
    });
  }

  async upsertTask(task, options = {}) {
    return this.upsertTasks([task], options);
  }

  async deleteRecord(id) {
    return this._withLock(async () => {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { record: null, state: null };
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      if (loaded.corrupt) {
        await this._noteCorrupt();
        const state = await this._save(createEmptyHistoryState());
        return { record: null, state };
      }
      const record = loaded.state.records.find((item) => item.id === id) || null;
      if (!record) return { record: null, state: loaded.state };
      const tombstones = [...loaded.state.tombstones, tombstoneFor(record, this.now())];
      const state = await this._save({
        ...loaded.state,
        records: loaded.state.records.filter((item) => item.id !== id),
        tombstones
      });
      return { record, state };
    });
  }

  async suppressTasks(tasks, { serverFingerprint, now = this.now() } = {}) {
    return this._withLock(async () => {
      if (!isValidHistoryFingerprint(serverFingerprint)) {
        throw new Error('无效的 aria2 服务端标识。');
      }
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      let state = loaded.state;
      if (loaded.corrupt) {
        await this._noteCorrupt();
        state = createEmptyHistoryState();
      }
      const tombstones = [...state.tombstones];
      const suppressedIds = new Set();
      let suppressed = 0;
      let registryChanged = false;
      for (const task of Array.isArray(tasks) ? tasks : []) {
        const resolved = await this._resolveTaskRecord(state, task, serverFingerprint, now);
        if (!resolved) continue;
        if (resolved.registryChanged) registryChanged = true;
        suppressedIds.add(resolved.record.id);
        if (!tombstones.some((tombstone) => tombstone.id === resolved.record.id)) {
          tombstones.push(tombstoneFor(resolved.record, now));
          suppressed += 1;
        }
      }
      const records = state.records.filter((record) => !suppressedIds.has(record.id));
      if (suppressed === 0 && !registryChanged && !loaded.corrupt && records.length === state.records.length) {
        return { state, suppressed: 0 };
      }
      const saved = await this._save({ ...state, records, tombstones });
      return { state: saved, suppressed };
    });
  }

  async clearRecords({
    tasks = [],
    serverFingerprint = '',
    now = this.now(),
    pendingClear = false
  } = {}) {
    return this._withLock(async () => {
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      let state = loaded.state;
      if (loaded.corrupt) {
        await this._noteCorrupt();
        state = createEmptyHistoryState();
      }
      const removedRecords = [...state.records];
      const tombstones = [...state.tombstones];
      for (const record of removedRecords) tombstones.push(tombstoneFor(record, now));
      if (isValidHistoryFingerprint(serverFingerprint)) {
        for (const task of Array.isArray(tasks) ? tasks : []) {
          const resolved = await this._resolveTaskRecord(state, task, serverFingerprint, now);
          if (!resolved) continue;
          if (!tombstones.some((tombstone) => tombstone.id === resolved.record.id)) {
            tombstones.push(tombstoneFor(resolved.record, now));
          }
        }
      }
      const saved = await this._save({
        ...state,
        records: [],
        tombstones,
        pendingClear: pendingClear === true,
        pendingClearAt: pendingClear === true ? now : 0
      });
      return { removedRecords, state: saved };
    });
  }

  async setPendingClear(value, { now = this.now() } = {}) {
    return this._withLock(async () => {
      const loaded = await this._loadRaw();
      if (loaded.unsupported) throw new HistorySchemaUnsupportedError();
      let state = loaded.state;
      if (loaded.corrupt) {
        await this._noteCorrupt();
        state = createEmptyHistoryState();
      }
      const pendingClear = value === true;
      const saved = await this._save({
        ...state,
        pendingClear,
        pendingClearAt: pendingClear ? (state.pendingClear ? (state.pendingClearAt || now) : now) : 0
      });
      return { state: saved, pendingClear };
    });
  }

  async getUsage() {
    try {
      if (this.storage && typeof this.storage.getBytesInUse === 'function') {
        const bytes = await this.storage.getBytesInUse(HISTORY_KEY);
        if (Number.isFinite(Number(bytes))) {
          return { bytes: Number(bytes), limitBytes: this.maxBytes, source: 'getBytesInUse' };
        }
      }
    } catch {
      // Fall through to the serialized-size estimate.
    }
    const state = await this._loadRaw();
    return {
      bytes: byteLength(state.state),
      limitBytes: this.maxBytes,
      source: 'estimate'
    };
  }
}

export function historyRecordToTask(record) {
  if (!record) return null;
  return {
    gid: record.gid,
    serverFingerprint: record.serverFingerprint,
    instanceId: record.instanceId || null,
    status: record.status,
    files: [{ path: record.fileName, uris: [] }],
    totalLength: record.totalLength,
    completedLength: record.completedLength,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    displayUrl: record.displayUrl,
    urlFingerprint: record.urlFingerprint,
    finishedAt: record.finishedAt,
    observedAt: record.observedAt,
    startedAt: record.startedAt,
    historyRecordId: record.id,
    historyOnly: true
  };
}

export { RECORD_FIELDS };
