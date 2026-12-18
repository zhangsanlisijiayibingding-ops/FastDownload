/**
 * HTTP resume/range protocol validation and resource identity helpers.
 *
 * This module is deliberately side-effect free except for probeHttpResource,
 * which performs one read-only Range probe (the caller must opt in by passing
 * it to link-refresh) and never changes download request headers. RFC 9110 is
 * the normative reference for byte ranges, Content-Range, validators and
 * Content-Encoding; RFC 9111 motivates the validator checks for combining
 * partial representations.
 */

import { redactText } from './privacy.js';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export const RESUME_STATUS = Object.freeze({
  MATCH: 'match',
  PARTIAL: 'partial',
  MISMATCH: 'mismatch',
  UNVERIFIABLE: 'unverifiable'
});

export const IDENTITY_STRENGTH = Object.freeze({
  STRONG_ETAG: 'strong-etag',
  STRONG_LAST_MODIFIED: 'strong-last-modified',
  NONE: 'none'
});

function safeNonNegativeInteger(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function headerMap(headers) {
  const map = new Map();
  const add = (name, value) => {
    if (value === undefined || value === null) return;
    const key = String(name).toLowerCase();
    const list = map.get(key) || [];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) list.push(String(item));
      }
    } else {
      list.push(String(value));
    }
    map.set(key, list);
  };
  if (!headers) return map;
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((value, name) => add(name, value));
    return map;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) add(pair[0], pair[1]);
    }
    return map;
  }
  if (typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers)) add(name, value);
  }
  return map;
}

export function normalizeHeaders(headers) {
  const out = {};
  for (const [name, values] of headerMap(headers)) {
    out[name] = values.join(', ');
  }
  return out;
}

function uniqueHeader(map, name) {
  const values = map.get(name.toLowerCase()) || [];
  if (values.length === 0) return { present: false, duplicate: false, value: null };
  return {
    present: true,
    duplicate: values.length > 1,
    value: values[0],
    values
  };
}

export function parseEntityTag(value) {
  if (typeof value !== 'string') return { valid: false, reason: 'invalid-etag' };
  const raw = value.trim();
  const match = /^(W\/)?"([\x21\x23-\x7E\x80-\xFF]*)"$/.exec(raw);
  if (!match) return { valid: false, reason: 'invalid-etag' };
  const weak = match[1] !== undefined;
  return {
    valid: true,
    raw,
    weak,
    strong: !weak,
    opaque: match[2]
  };
}

export function parseHttpDate(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return { valid: false, reason: 'invalid-http-date', raw: null, ms: null };
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) return { valid: false, reason: 'invalid-http-date', raw: value.trim(), ms: null };
  return { valid: true, raw: value.trim(), ms };
}

export function normalizeContentEncoding(value) {
  const rawValues = Array.isArray(value) ? value : [value];
  const parts = [];
  for (const raw of rawValues) {
    if (raw === undefined || raw === null) continue;
    for (const part of String(raw).split(',')) {
      const coding = part.trim().toLowerCase();
      if (!coding) continue;
      parts.push(coding === 'x-gzip' ? 'gzip' : coding);
    }
  }
  if (parts.length === 0 || parts.every((coding) => coding === 'identity')) return 'identity';
  return parts.join(',');
}

export function isIdentityEncoding(value) {
  return normalizeContentEncoding(value) === 'identity';
}

export function parseContentLength(value) {
  if (value === undefined || value === null) {
    return { present: false, valid: true, value: null };
  }
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) return { present: true, valid: false, reason: 'invalid-content-length', value: null };
  const n = safeNonNegativeInteger(raw);
  if (n === null) return { present: true, valid: false, reason: 'content-length-too-large', value: null };
  return { present: true, valid: true, value: n };
}

export function parseRangeHeader(value) {
  const raw = String(value ?? '').trim();
  const match = /^bytes=(\d+)-(\d*)$/i.exec(raw);
  if (!match) return { valid: false, reason: 'unsupported-range-spec' };
  const start = safeNonNegativeInteger(match[1]);
  const end = match[2] === '' ? null : safeNonNegativeInteger(match[2]);
  if (start === null || (match[2] !== '' && end === null)) {
    return { valid: false, reason: 'range-integer-overflow' };
  }
  if (end !== null && end < start) return { valid: false, reason: 'invalid-range-spec' };
  return { valid: true, unit: 'bytes', start, end };
}

export function parseContentRange(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return { valid: false, reason: 'missing-content-range' };
  }
  const raw = value.trim();
  const unsatisfied = /^bytes\s+\*\/(\d+)$/i.exec(raw);
  if (unsatisfied) {
    const total = safeNonNegativeInteger(unsatisfied[1]);
    if (total === null) return { valid: false, reason: 'content-range-overflow' };
    return {
      valid: true,
      unit: 'bytes',
      unsatisfied: true,
      satisfied: false,
      start: null,
      end: null,
      total
    };
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(raw);
  if (!match) return { valid: false, reason: 'invalid-content-range' };
  const start = safeNonNegativeInteger(match[1]);
  const end = safeNonNegativeInteger(match[2]);
  const total = match[3] === '*' ? null : safeNonNegativeInteger(match[3]);
  if (start === null || end === null || (match[3] !== '*' && total === null)) {
    return { valid: false, reason: 'content-range-overflow' };
  }
  if (end < start) return { valid: false, reason: 'content-range-end-before-start' };
  if (total !== null && total <= end) return { valid: false, reason: 'content-range-total-too-small' };
  return {
    valid: true,
    unit: 'bytes',
    unsatisfied: false,
    satisfied: true,
    start,
    end,
    total
  };
}

/**
 * Select the only validator RFC 9110 permits in If-Range: a strong ETag, or
 * Last-Modified when it is a strong validator (at least 60 seconds older than
 * the server Date). Weak ETags are never selected.
 */
export function selectIfRangeValidator(headers) {
  const map = headerMap(headers);
  const etagHeader = uniqueHeader(map, 'etag');
  if (etagHeader.present && !etagHeader.duplicate) {
    const etag = parseEntityTag(etagHeader.value);
    if (etag.valid && etag.strong) return etag.raw;
  }
  if (etagHeader.present) return null;
  const lmHeader = uniqueHeader(map, 'last-modified');
  const dateHeader = uniqueHeader(map, 'date');
  if (!lmHeader.present || lmHeader.duplicate || !dateHeader.present || dateHeader.duplicate) return null;
  const lastModified = parseHttpDate(lmHeader.value);
  const date = parseHttpDate(dateHeader.value);
  if (!lastModified.valid || !date.valid) return null;
  if (date.ms - lastModified.ms >= 60000 && lastModified.ms <= date.ms) return lastModified.raw;
  return null;
}

export function identifyResource({ headers = {}, totalLength = null } = {}) {
  const map = headerMap(headers);
  const etagHeader = uniqueHeader(map, 'etag');
  const etag = etagHeader.present && !etagHeader.duplicate ? parseEntityTag(etagHeader.value) : null;
  const lmHeader = uniqueHeader(map, 'last-modified');
  const dateHeader = uniqueHeader(map, 'date');
  const lastModified = lmHeader.present && !lmHeader.duplicate ? parseHttpDate(lmHeader.value) : null;
  const date = dateHeader.present && !dateHeader.duplicate ? parseHttpDate(dateHeader.value) : null;
  const lastModifiedStrong = Boolean(
    lastModified?.valid && date?.valid &&
    lastModified.ms <= date.ms && date.ms - lastModified.ms >= 60000
  );
  const encoding = normalizeContentEncoding(map.get('content-encoding') || []);
  const total = totalLength === null || totalLength === undefined ? null : safeNonNegativeInteger(totalLength);
  const strongEtag = Boolean(etag?.valid && etag.strong);
  const validator = strongEtag
    ? etag.raw
    : (lastModifiedStrong ? lastModified.raw : null);
  const validatorType = strongEtag
    ? 'etag'
    : (lastModifiedStrong ? 'last-modified' : null);
  return {
    version: 1,
    totalLength: total,
    etag: etag?.valid ? etag.raw : null,
    etagWeak: Boolean(etag?.valid && etag.weak),
    etagInvalid: Boolean(etagHeader.present && (!etag || !etag.valid || etagHeader.duplicate)),
    lastModified: lastModified?.valid ? lastModified.raw : null,
    lastModifiedMs: lastModified?.valid ? lastModified.ms : null,
    lastModifiedStrong,
    date: date?.valid ? date.raw : null,
    contentEncoding: encoding,
    identityEncoding: encoding === 'identity',
    validator,
    validatorType
  };
}

export function validateResponseBody({ declaredLength = null, receivedBytes = null, expectedLength = null } = {}) {
  const received = safeNonNegativeInteger(receivedBytes);
  if (received === null) return { ok: false, reason: 'received-length-invalid' };
  const declared = declaredLength === null || declaredLength === undefined ? null : safeNonNegativeInteger(declaredLength);
  if (declaredLength !== null && declaredLength !== undefined && declared === null) {
    return { ok: false, reason: 'content-length-invalid' };
  }
  const expected = expectedLength === null || expectedLength === undefined ? null : safeNonNegativeInteger(expectedLength);
  if (expectedLength !== null && expectedLength !== undefined && expected === null) {
    return { ok: false, reason: 'expected-length-invalid' };
  }
  if (declared !== null && received > declared) return { ok: false, reason: 'response-body-exceeds-content-length' };
  if (declared !== null && received < declared) return { ok: false, reason: 'response-body-truncated' };
  if (expected !== null && received > expected) return { ok: false, reason: 'response-body-exceeds-range' };
  if (expected !== null && received < expected) return { ok: false, reason: 'response-body-truncated' };
  return { ok: true, receivedBytes: received };
}

export function validateRangeResponse({
  status,
  headers = {},
  requestedStart = 0,
  requestedEnd = 0,
  expectedTotal = null,
  expectedEncoding = null
} = {}) {
  const start = safeNonNegativeInteger(requestedStart);
  const end = requestedEnd === null || requestedEnd === undefined ? null : safeNonNegativeInteger(requestedEnd);
  if (start === null || (requestedEnd !== null && requestedEnd !== undefined && end === null) ||
      (end !== null && end < start)) {
    return { ok: false, kind: 'invalid-request', reason: 'invalid-requested-range' };
  }
  const map = headerMap(headers);
  const encoding = normalizeContentEncoding(map.get('content-encoding') || []);
  const decodedEncoding = expectedEncoding === null || expectedEncoding === undefined
    ? null
    : normalizeContentEncoding(expectedEncoding);
  const etagHeader = uniqueHeader(map, 'etag');
  const etag = etagHeader.present && !etagHeader.duplicate ? parseEntityTag(etagHeader.value) : null;
  const lmHeader = uniqueHeader(map, 'last-modified');
  const dateHeader = uniqueHeader(map, 'date');
  const lastModified = lmHeader.present && !lmHeader.duplicate ? parseHttpDate(lmHeader.value) : null;
  const date = dateHeader.present && !dateHeader.duplicate ? parseHttpDate(dateHeader.value) : null;
  const validator = selectIfRangeValidator(headers);
  const validatorType = validator
    ? (/^"/.test(validator) ? 'etag' : 'last-modified')
    : null;
  const clHeader = uniqueHeader(map, 'content-length');
  const crHeader = uniqueHeader(map, 'content-range');
  const common = {
    status,
    requested: { start, end },
    contentEncoding: encoding,
    encoded: encoding !== 'identity',
    etag: etag?.valid ? { raw: etag.raw, weak: etag.weak, strong: etag.strong, opaque: etag.opaque } : null,
    etagInvalid: Boolean(etagHeader.present && (!etag || !etag.valid || etagHeader.duplicate)),
    lastModified: lastModified?.valid ? lastModified.raw : null,
    date: date?.valid ? date.raw : null,
    validator,
    validatorType,
    acceptRanges: map.get('accept-ranges')?.join(', ') || null
  };
  const fail = (kind, reason, extra = {}) => ({
    ok: false,
    kind,
    reason,
    ...common,
    ...extra
  });

  if (status === 206) {
    if (crHeader.duplicate) return fail('invalid-response', 'duplicate-content-range');
    if (!crHeader.present) return fail('invalid-response', 'missing-content-range');
    const cr = parseContentRange(crHeader.value);
    if (!cr.valid) return fail('invalid-response', cr.reason);
    if (cr.unsatisfied) return fail('invalid-response', 'unsatisfied-content-range-on-206');
    if (cr.start !== start) {
      return fail('invalid-response', 'range-start-mismatch', {
        range: { start: cr.start, end: cr.end, total: cr.total }
      });
    }
    const expectedEnd = end !== null
      ? (cr.total !== null ? Math.min(end, cr.total - 1) : end)
      : (cr.total !== null ? cr.total - 1 : null);
    if (expectedEnd === null) return fail('invalid-response', 'unknown-total-for-open-range', { range: { start: cr.start, end: cr.end, total: cr.total } });
    if (cr.end !== expectedEnd) {
      return fail('invalid-response', 'range-end-mismatch', {
        range: { start: cr.start, end: cr.end, total: cr.total },
        expectedEnd
      });
    }
    if (expectedTotal !== null && expectedTotal !== undefined) {
      const expected = safeNonNegativeInteger(expectedTotal);
      if (expected === null) return fail('invalid-request', 'invalid-expected-total');
      if (cr.total !== null && cr.total !== expected) {
        return fail('invalid-response', 'total-length-mismatch', {
          range: { start: cr.start, end: cr.end, total: cr.total },
          expectedTotal: expected
        });
      }
    }
    if (etagHeader.duplicate || lmHeader.duplicate || dateHeader.duplicate) {
      return fail('invalid-response', 'duplicate-validator-header');
    }
    if (etagHeader.present && (!etag || !etag.valid)) return fail('invalid-response', 'invalid-etag');
    if (lmHeader.present && !lastModified?.valid) return fail('invalid-response', 'invalid-last-modified');
    const cl = parseContentLength(clHeader.present && !clHeader.duplicate ? clHeader.value : undefined);
    if (clHeader.duplicate) return fail('invalid-response', 'duplicate-content-length');
    if (!cl.valid) return fail('invalid-response', cl.reason);
    const rangeLength = cr.end - cr.start + 1;
    if (cl.value !== null && cl.value !== rangeLength) {
      return fail('invalid-response', 'content-length-mismatch', {
        declaredLength: cl.value,
        expectedLength: rangeLength
      });
    }
    if (decodedEncoding !== null && decodedEncoding !== encoding) {
      return fail('invalid-response', 'encoding-mismatch', { expectedEncoding: decodedEncoding });
    }
    const identity = identifyResource({ headers, totalLength: cr.total });
    return {
      ok: true,
      kind: 'partial-content',
      reason: null,
      ...common,
      range: { start: cr.start, end: cr.end, total: cr.total },
      totalLength: cr.total,
      declaredLength: cl.value,
      expectedLength: rangeLength,
      rangeIgnored: false,
      resumable: encoding === 'identity',
      safeToAppend: encoding === 'identity',
      identity
    };
  }

  if (status === 200) {
    if (crHeader.present) return fail('invalid-response', 'unexpected-content-range-on-200');
    if (etagHeader.present && (etagHeader.duplicate || !etag || !etag.valid)) return fail('invalid-response', 'invalid-etag');
    if (lmHeader.present && (lmHeader.duplicate || !lastModified?.valid)) return fail('invalid-response', 'invalid-last-modified');
    if (clHeader.duplicate) return fail('invalid-response', 'duplicate-content-length');
    const cl = parseContentLength(clHeader.present ? clHeader.value : undefined);
    if (!cl.valid) return fail('invalid-response', cl.reason);
    if (decodedEncoding !== null && decodedEncoding !== encoding) {
      return fail('invalid-response', 'encoding-mismatch', { expectedEncoding: decodedEncoding });
    }
    const identity = identifyResource({ headers, totalLength: cl.value });
    return {
      ok: true,
      kind: 'full-content',
      reason: 'range-ignored',
      ...common,
      range: null,
      totalLength: cl.value,
      declaredLength: cl.value,
      expectedLength: null,
      rangeIgnored: true,
      resumable: false,
      safeToAppend: false,
      identity
    };
  }

  if (status === 416) {
    let total = null;
    if (crHeader.present) {
      if (crHeader.duplicate) return fail('invalid-response', 'duplicate-content-range');
      const cr = parseContentRange(crHeader.value);
      if (!cr.valid || !cr.unsatisfied) {
        return fail('invalid-response', cr.valid ? 'invalid-content-range-for-416' : cr.reason);
      }
      total = cr.total;
    }
    if (clHeader.present && !parseContentLength(clHeader.value).valid) {
      return fail('invalid-response', 'invalid-content-length');
    }
    const expected = expectedTotal === null || expectedTotal === undefined
      ? null
      : safeNonNegativeInteger(expectedTotal);
    if (expectedTotal !== null && expectedTotal !== undefined && expected === null) {
      return fail('invalid-request', 'invalid-expected-total');
    }
    const lengthChanged = expected !== null && total !== null && total !== expected;
    const identity = identifyResource({ headers, totalLength: total });
    return {
      ok: false,
      kind: 'range-not-satisfiable',
      reason: lengthChanged ? 'total-length-mismatch' : 'range-not-satisfiable',
      ...common,
      range: null,
      totalLength: total,
      declaredLength: null,
      expectedLength: null,
      rangeIgnored: false,
      resumable: false,
      safeToAppend: false,
      lengthChanged,
      identity
    };
  }

  return fail('invalid-response', 'unexpected-status');
}

function normalizeIdentity(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.headers) {
    return identifyResource({ headers: value.headers, totalLength: value.totalLength ?? null });
  }
  const totalLength = value.totalLength === null || value.totalLength === undefined
    ? null
    : safeNonNegativeInteger(value.totalLength);
  if (value.totalLength !== null && value.totalLength !== undefined && totalLength === null) return null;
  const etag = value.etag === null || value.etag === undefined ? null : parseEntityTag(String(value.etag));
  if (etag && !etag.valid) return null;
  const lastModified = value.lastModified === null || value.lastModified === undefined
    ? null
    : (typeof value.lastModified === 'object'
      ? value.lastModified
      : parseHttpDate(String(value.lastModified)));
  if (lastModified && !lastModified.valid) return null;
  const date = value.date === null || value.date === undefined ? null : parseHttpDate(String(value.date));
  if (date && !date.valid) return null;
  const encoding = normalizeContentEncoding(
    value.contentEncoding ?? value.encoding ?? 'identity'
  );
  const lastModifiedStrong = value.lastModifiedStrong !== undefined
    ? Boolean(value.lastModifiedStrong)
    : Boolean(lastModified?.valid && date?.valid && lastModified.ms <= date.ms && date.ms - lastModified.ms >= 60000);
  const strongEtag = Boolean(etag?.strong);
  const validator = strongEtag ? etag.raw : (lastModifiedStrong && lastModified?.valid ? lastModified.raw : null);
  return {
    version: 1,
    totalLength,
    etag: etag?.raw ?? null,
    etagWeak: Boolean(etag?.weak),
    etagInvalid: false,
    lastModified: lastModified?.raw ?? null,
    lastModifiedMs: lastModified?.ms ?? null,
    lastModifiedStrong,
    date: date?.raw ?? null,
    contentEncoding: encoding,
    identityEncoding: encoding === 'identity',
    validator,
    validatorType: strongEtag ? 'etag' : (lastModifiedStrong ? 'last-modified' : null)
  };
}

function weakEtagEqual(a, b) {
  const left = parseEntityTag(a);
  const right = parseEntityTag(b);
  return Boolean(left.valid && right.valid && left.opaque === right.opaque);
}

export function compareResourceIdentity(oldValue, newValue) {
  const oldId = normalizeIdentity(oldValue);
  const newId = normalizeIdentity(newValue);
  const unverifiable = (reason, extra = {}) => ({
    verdict: RESUME_STATUS.UNVERIFIABLE,
    reason,
    resumeSafe: false,
    canResumeInPlace: false,
    strength: IDENTITY_STRENGTH.NONE,
    fullContentVerified: false,
    ...extra
  });
  if (!oldId || !newId) return unverifiable('identity-missing-or-invalid');
  if (oldId.totalLength === null || newId.totalLength === null) {
    return unverifiable('length-unknown', { oldIdentity: oldId, newIdentity: newId });
  }
  if (oldId.totalLength !== newId.totalLength) {
    return {
      verdict: RESUME_STATUS.MISMATCH,
      reason: 'length-changed',
      resumeSafe: false,
      canResumeInPlace: false,
      strength: IDENTITY_STRENGTH.NONE,
      fullContentVerified: false,
      oldLength: oldId.totalLength,
      newLength: newId.totalLength,
      oldIdentity: oldId,
      newIdentity: newId
    };
  }
  if (oldId.contentEncoding !== newId.contentEncoding) {
    return {
      verdict: RESUME_STATUS.MISMATCH,
      reason: 'encoding-changed',
      resumeSafe: false,
      canResumeInPlace: false,
      strength: IDENTITY_STRENGTH.NONE,
      fullContentVerified: false,
      oldEncoding: oldId.contentEncoding,
      newEncoding: newId.contentEncoding,
      oldIdentity: oldId,
      newIdentity: newId
    };
  }
  if (!oldId.identityEncoding) {
    return unverifiable('encoded-content', { oldIdentity: oldId, newIdentity: newId });
  }
  if (oldId.etag || newId.etag) {
    if (!oldId.etag || !newId.etag) {
      return unverifiable('validator-missing', { oldIdentity: oldId, newIdentity: newId });
    }
    if (oldId.etagWeak || newId.etagWeak) {
      if (!weakEtagEqual(oldId.etag, newId.etag)) {
        return {
          verdict: RESUME_STATUS.MISMATCH,
          reason: 'etag-changed',
          resumeSafe: false,
          canResumeInPlace: false,
          strength: IDENTITY_STRENGTH.NONE,
          fullContentVerified: false,
          oldIdentity: oldId,
          newIdentity: newId
        };
      }
      return unverifiable('weak-etag-insufficient', { oldIdentity: oldId, newIdentity: newId });
    }
    if (oldId.etag !== newId.etag) {
      return {
        verdict: RESUME_STATUS.MISMATCH,
        reason: 'etag-changed',
        resumeSafe: false,
        canResumeInPlace: false,
        strength: IDENTITY_STRENGTH.NONE,
        fullContentVerified: false,
        oldIdentity: oldId,
        newIdentity: newId
      };
    }
    return {
      verdict: RESUME_STATUS.MATCH,
      reason: 'strong-etag-match',
      resumeSafe: true,
      canResumeInPlace: true,
      strength: IDENTITY_STRENGTH.STRONG_ETAG,
      fullContentVerified: false,
      oldIdentity: oldId,
      newIdentity: newId
    };
  }
  if (oldId.lastModifiedMs !== null && newId.lastModifiedMs !== null) {
    if (oldId.lastModifiedMs !== newId.lastModifiedMs) {
      return {
        verdict: RESUME_STATUS.MISMATCH,
        reason: 'last-modified-changed',
        resumeSafe: false,
        canResumeInPlace: false,
        strength: IDENTITY_STRENGTH.NONE,
        fullContentVerified: false,
        oldIdentity: oldId,
        newIdentity: newId
      };
    }
    if (!oldId.lastModifiedStrong || !newId.lastModifiedStrong) {
      return unverifiable('weak-last-modified', { oldIdentity: oldId, newIdentity: newId });
    }
    return {
      verdict: RESUME_STATUS.MATCH,
      reason: 'strong-last-modified-match',
      resumeSafe: true,
      canResumeInPlace: true,
      strength: IDENTITY_STRENGTH.STRONG_LAST_MODIFIED,
      fullContentVerified: false,
      oldIdentity: oldId,
      newIdentity: newId
    };
  }
  return unverifiable('no-validator', { oldIdentity: oldId, newIdentity: newId });
}

export function compareContentSamples(oldSha256, newSha256) {
  const valid = /^[a-f0-9]{64}$/i;
  const left = typeof oldSha256 === 'string' ? oldSha256.trim().toLowerCase() : '';
  const right = typeof newSha256 === 'string' ? newSha256.trim().toLowerCase() : '';
  if (!valid.test(left) || !valid.test(right)) {
    return { verdict: RESUME_STATUS.UNVERIFIABLE, reason: 'sample-unavailable', samplingOnly: true, fullContentVerified: false };
  }
  if (left !== right) {
    return { verdict: RESUME_STATUS.MISMATCH, reason: 'sample-mismatch', samplingOnly: true, fullContentVerified: false };
  }
  // A matching sample is only a rejection aid. It is never full verification.
  return { verdict: RESUME_STATUS.MATCH, reason: 'sample-match-unverified', samplingOnly: true, fullContentVerified: false };
}

export function classifyRangeProbe(probe) {
  if (!probe || typeof probe !== 'object') {
    return { state: 'probe-failed', reason: 'probe-missing', resumable: false, safeToAppend: false };
  }
  if (probe.encoded) {
    return { state: 'not-resumable', reason: 'encoded-content', resumable: false, safeToAppend: false };
  }
  if (probe.ok === true && probe.kind === 'partial-content' && probe.resumable === true && probe.safeToAppend === true) {
    return { state: 'resumable', reason: null, resumable: true, safeToAppend: true };
  }
  if (probe.kind === 'full-content' || probe.rangeIgnored) {
    return { state: 'not-resumable', reason: 'range-ignored', resumable: false, safeToAppend: false };
  }
  if (probe.kind === 'range-not-satisfiable') {
    return {
      state: 'not-resumable',
      reason: probe.lengthChanged ? 'length-changed' : 'range-not-satisfiable',
      resumable: false,
      safeToAppend: false
    };
  }
  if (probe.kind === 'invalid-response' || probe.ok === false) {
    return {
      state: 'not-resumable',
      reason: probe.reason || 'invalid-response',
      resumable: false,
      safeToAppend: false
    };
  }
  return { state: 'not-resumable', reason: probe.reason || 'unverified-probe', resumable: false, safeToAppend: false };
}

export function evaluateResourceContinuity(oldIdentity, newIdentity, {
  samples = null,
  knownSha256 = null,
  crossLocator = false
} = {}) {
  const base = compareResourceIdentity(oldIdentity, newIdentity);
  let sample = null;
  if (samples && (samples.oldSha256 || samples.newSha256)) {
    sample = compareContentSamples(samples.oldSha256, samples.newSha256);
    if (sample.verdict === RESUME_STATUS.MISMATCH) {
      return {
        ...base,
        verdict: RESUME_STATUS.MISMATCH,
        reason: 'sample-mismatch',
        resumeSafe: false,
        canResumeInPlace: false,
        sampling: sample,
        fullContentVerified: false
      };
    }
  }
  const sha = typeof knownSha256 === 'string' && /^[a-f0-9]{64}$/i.test(knownSha256.trim())
    ? knownSha256.trim().toLowerCase()
    : null;
  // RFC 9110 entity tags are scoped to a resource; a different origin or path
  // is a different resource. Equal ETag + length across origins therefore is
  // not proof of identical content. Allow that path only as a
  // checksum-guarded continuation whose final bytes must pass full SHA-256.
  if (base.verdict === RESUME_STATUS.MATCH && crossLocator) {
    if (!sha) {
      return {
        ...base,
        verdict: RESUME_STATUS.UNVERIFIABLE,
        reason: 'cross-locator-identity-unverified',
        resumeSafe: false,
        canResumeInPlace: false,
        crossLocator: true,
        sampling: sample,
        knownSha256: null,
        fullContentVerified: false
      };
    }
    return {
      ...base,
      verdict: RESUME_STATUS.PARTIAL,
      reason: 'cross-locator-checksum-guarded',
      resumeSafe: true,
      canResumeInPlace: true,
      requiresFullSha256: true,
      crossLocator: true,
      sampling: sample,
      knownSha256: sha,
      fullContentVerified: false
    };
  }
  return {
    ...base,
    sampling: sample,
    knownSha256: sha,
    crossLocator: Boolean(crossLocator),
    fullContentVerified: false
  };
}

async function digestBytes(bytes) {
  try {
    if (globalThis.crypto?.subtle) {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch {}
  return null;
}

function probeError(error, timedOut) {
  if (timedOut) return 'probe-timeout';
  return 'probe-network-error';
}

/**
 * Perform one read-only Range probe and validate the response before trusting
 * any bytes or headers. It never downloads a full 200 response body and never
 * modifies headers used by actual aria2 downloads.
 */
export async function probeHttpResource(value, {
  fetchImpl = globalThis.fetch,
  rangeStart = 0,
  rangeEnd = 0,
  timeoutMs = 8000,
  expectedTotal = null,
  expectedEncoding = null,
  ifRange = null,
  headers: extraHeaders = null
} = {}) {
  const raw = String(value ?? '').trim();
  if (!/^https?:\/\//i.test(raw) || /[\s\x00-\x1f\x7f\\]/.test(raw)) {
    return { ok: false, kind: 'probe-failed', reason: 'invalid-url', resumable: false, safeToAppend: false };
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    return { ok: false, kind: 'probe-failed', reason: 'invalid-url', resumable: false, safeToAppend: false };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, kind: 'probe-failed', reason: 'invalid-url', resumable: false, safeToAppend: false };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, kind: 'probe-failed', reason: 'probe-unavailable', resumable: false, safeToAppend: false };
  }
  // In an extension context, refuse before fetch when the user has not granted
  // access to this origin. This avoids even a CORS preflight reaching a site
  // outside the optional host-permission scope.
  if (globalThis.chrome?.permissions?.contains) {
    try {
      const originPattern = `${parsed.protocol}//${parsed.hostname}/*`;
      const granted = await globalThis.chrome.permissions.contains({ origins: [originPattern] });
      if (!granted) {
        return { ok: false, kind: 'probe-failed', reason: 'probe-permission-denied', resumable: false, safeToAppend: false };
      }
    } catch {}
  }
  const request = parseRangeHeader(`bytes=${rangeStart}-${rangeEnd}`);
  if (!request.valid) {
    return { ok: false, kind: 'invalid-request', reason: request.reason, resumable: false, safeToAppend: false };
  }
  const ifRangeValue = ifRange === null || ifRange === undefined ? null : String(ifRange).trim();
  if (ifRangeValue && (/^W\//i.test(ifRangeValue) || (ifRangeValue.startsWith('"') && !parseEntityTag(ifRangeValue).valid))) {
    return { ok: false, kind: 'invalid-request', reason: 'weak-or-invalid-if-range', resumable: false, safeToAppend: false };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch {}
  }, Math.max(100, Number(timeoutMs) || 8000));
  let response = null;
  try {
    response = await fetchImpl(parsed.toString(), {
      method: 'GET',
      // Never let the browser follow redirects automatically: a redirect
      // target outside the granted origin would receive a network request
      // before any post-hoc origin check could run. Manual redirect mode
      // keeps the request strictly on the user-approved URL.
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        Range: `bytes=${request.start}-${request.end ?? ''}`,
        ...(ifRangeValue ? { 'If-Range': ifRangeValue } : {}),
        'Cache-Control': 'no-cache',
        'Accept-Encoding': 'identity',
        ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {})
      },
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    return {
      ok: false,
      kind: 'probe-failed',
      reason: probeError(error, timedOut),
      error: redactText(error?.message || 'probe failed'),
      resumable: false,
      safeToAppend: false
    };
  }
  try {
    // With redirect:'manual' the browser returns an opaque redirect (status 0)
    // without contacting the target; Node/undici returns the raw 3xx response.
    // Reject both forms so probes never follow redirects, even same-origin.
    const redirectStatus = Number(response?.status) || 0;
    if (response?.type === 'opaqueredirect' || redirectStatus === 0 ||
        (redirectStatus >= 300 && redirectStatus < 400)) {
      try { await response?.body?.cancel?.(); } catch {}
      return {
        ok: false,
        kind: 'probe-failed',
        reason: 'probe-redirect-blocked',
        status: redirectStatus || null,
        resumable: false,
        safeToAppend: false
      };
    }
    // Defense in depth for a fetch implementation that ignores manual mode:
    // never read a response whose final URL left the granted origin.
    const finalUrlRaw = response?.url;
    if (finalUrlRaw) {
      let finalOrigin = null;
      try { finalOrigin = new URL(finalUrlRaw).origin; } catch {}
      if (finalOrigin && finalOrigin !== parsed.origin) {
        try { await response.body?.cancel?.(); } catch {}
        return {
          ok: false,
          kind: 'probe-failed',
          reason: 'probe-cross-origin-redirect',
          status: response.status,
          resumable: false,
          safeToAppend: false
        };
      }
    }
    const headers = response.headers;
    const validated = validateRangeResponse({
      status: response.status,
      headers,
      requestedStart: request.start,
      requestedEnd: request.end,
      expectedTotal,
      expectedEncoding
    });
    const base = {
      ...validated,
      requestedRange: { start: request.start, end: request.end },
      bodyValidated: false,
      receivedBytes: 0,
      sampleSha256: null,
      identity: validated.identity || identifyResource({
        headers,
        totalLength: validated.totalLength ?? null
      })
    };
    if (response.status !== 206 || !validated.ok || validated.encoded) {
      // A 200 response may contain the entire large file. We only needed the
      // headers for identity; cancel the body immediately. 416/4xx bodies are
      // likewise not needed.
      try { await response.body?.cancel?.(); } catch {}
      return base;
    }
    const expectedLength = validated.expectedLength;
    const maxRead = Math.min(expectedLength + 1, 1024 * 1024);
    const chunks = [];
    let total = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
        while (total < maxRead) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const remaining = maxRead - total;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength > remaining || total > expectedLength) break;
        }
      } catch (error) {
        return {
          ...base,
          ok: false,
          kind: 'probe-failed',
          reason: timedOut ? 'probe-timeout' : 'probe-body-error',
          error: redactText(error?.message || 'probe read failed'),
          bodyValidated: false,
          receivedBytes: total,
          safeToAppend: false,
          resumable: false
        };
      } finally {
        try { await reader.cancel(); } catch {}
      }
    } else if (response.body === null && expectedLength === 0) {
      total = 0;
    }
    const receivedBytes = total;
    const bodyCheck = validateResponseBody({
      declaredLength: validated.declaredLength,
      receivedBytes,
      expectedLength
    });
    const combined = chunks.length === 1 ? chunks[0] : (() => {
      const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
      let offset = 0;
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
      return out;
    })();
    const sampleSha256 = bodyCheck.ok && combined.byteLength <= 65536
      ? await digestBytes(combined)
      : null;
    return {
      ...base,
      ok: bodyCheck.ok,
      kind: bodyCheck.ok ? 'partial-content' : 'invalid-response',
      reason: bodyCheck.ok ? null : bodyCheck.reason,
      bodyValidated: bodyCheck.ok,
      receivedBytes,
      sampleSha256,
      safeToAppend: Boolean(bodyCheck.ok && validated.safeToAppend),
      resumable: Boolean(bodyCheck.ok && validated.resumable)
    };
  } finally {
    clearTimeout(timer);
  }
}
