import { RESUME_STATUS, evaluateResourceContinuity } from './http-resume.js';

// Renewal is restricted to one paused HTTP resource. A matching URL path or
// ETag alone is not full content verification; this module only decides whether
// preserving the existing partial bytes is safe under RFC 9110 validators.
const digestPattern = /^sha-256=[a-f0-9]{64}$/i;

function parseLink(value) {
  const raw = String(value ?? '').trim();
  if (!/^https?:\/\//i.test(raw) || /[\s\x00-\x1f\x7f\\]/.test(raw)) {
    throw new Error('请输入有效的 HTTP/HTTPS 下载链接。');
  }
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('下载链接格式不正确。'); }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('下载链接不得包含内嵌账号、密码或片段。');
  }
  return { raw, parsed };
}

function readSingleFile(files) {
  if (!Array.isArray(files) || files.length !== 1 || Number(files[0].index) !== 1) {
    throw new Error('仅支持单文件 HTTP/HTTPS 下载任务。');
  }
  const uris = files[0].uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.some(entry => typeof entry.uri !== 'string')) {
    throw new Error('无法确认任务的原始下载链接。');
  }
  const values = uris.map(entry => entry.uri);
  if (new Set(values).size !== 1) throw new Error('暂不支持具有多个不同下载源的任务。');
  return values;
}

function requirePaused(task) {
  if (task?.status !== 'paused' || task.bittorrent) {
    throw new Error('请先暂停单文件 HTTP/HTTPS 下载；已经失败的任务暂不支持原位更新。');
  }
}

function usableProbe(probe) {
  return Boolean(
    probe && probe.ok === true &&
    probe.kind === 'partial-content' &&
    probe.resumable === true &&
    probe.safeToAppend === true &&
    probe.identity &&
    probe.identity.identityEncoding === true
  );
}

function probeIsTransportFailure(probe) {
  return Boolean(probe && probe.kind === 'probe-failed' &&
    ['probe-unavailable', 'probe-network-error', 'probe-timeout', 'probe-permission-denied'].includes(probe.reason));
}

function rejectionForContinuity(continuity) {
  if (continuity.verdict === RESUME_STATUS.MISMATCH) {
    if (continuity.reason === 'etag-changed') {
      return new Error('新链接的强 ETag 与原任务不一致，无法安全保留现有进度；原任务和文件未改动，请重新下载。');
    }
    if (continuity.reason === 'length-changed') {
      return new Error('新链接的资源长度与原任务不一致，无法安全保留现有进度；原任务和文件未改动。');
    }
    if (continuity.reason === 'encoding-changed') {
      return new Error('新链接的 Content-Encoding 与原任务不一致，Range 字节偏移不再等价；已保留原任务。');
    }
    if (continuity.reason === 'last-modified-changed') {
      return new Error('新链接的 Last-Modified 与原任务不一致，无法安全保留现有进度；原任务和文件未改动。');
    }
    if (continuity.reason === 'sample-mismatch') {
      return new Error('新链接抽样内容与原任务不一致，无法安全保留现有进度；原任务和文件未改动。');
    }
    return new Error('新链接的资源标识与原任务不一致，无法安全保留现有进度；原任务和文件未改动。');
  }
  if (continuity.reason === 'encoded-content') {
    return new Error('服务器返回了压缩/编码表示，无法确认未编码字节偏移一致；已保留原任务，请重新下载。');
  }
  if (continuity.reason === 'weak-etag-insufficient' || continuity.reason === 'weak-last-modified') {
    return new Error('服务器只提供弱校验信息，不能证明资源一致；已保留原任务，请重新下载。');
  }
  if (continuity.reason === 'no-validator' || continuity.reason === 'validator-missing') {
    return new Error('服务器缺少可靠的强 ETag/Last-Modified 校验信息，无法安全保留现有进度；已保留原任务。');
  }
  if (continuity.reason === 'length-unknown') {
    return new Error('无法确认资源总长度，缺少可靠校验信息，无法安全保留现有进度；已保留原任务。');
  }
  if (continuity.reason === 'cross-locator-identity-unverified') {
    return new Error('跨源或跨路径链接即使强 ETag 与长度一致也不能证明资源相同；请为原任务配置可信 SHA-256 以完成完整校验后再更新，已保留原任务。');
  }
  return new Error('无法可靠确认新链接与原任务指向同一资源，已保留原任务与下载文件。');
}

function newProbeFailureMessage(probe) {
  if (!probe) return '无法探测新链接的 HTTP Range 响应，已保留原任务。';
  if (probe.kind === 'range-not-satisfiable') {
    return probe.lengthChanged
      ? '新链接的 416 响应显示资源长度已变化，无法安全续传；已保留原任务。'
      : '新链接返回 416 Range Not Satisfiable，无法安全续传；已保留原任务。';
  }
  if (probe.kind === 'full-content' || probe.rangeIgnored) {
    return '新链接忽略 Range 并返回 200，无法确认分段偏移可安全沿用；已保留原任务。';
  }
  if (probe.reason === 'total-length-mismatch') {
    return '新链接的资源总长度与原任务不一致，无法安全续传；已保留原任务。';
  }
  if (probe.reason === 'encoding-mismatch' || probe.encoded) {
    return '新链接的 Content-Encoding 与原任务不一致，Range 字节偏移不再等价；已保留原任务。';
  }
  if (probe.reason === 'probe-redirect-blocked') {
    return '新链接返回 HTTP 重定向；为避免探测请求访问未授权的其他来源，不会跟随重定向，未更新链接；已保留原任务。请填写重定向后的最终下载地址。';
  }
  if (probe.reason === 'probe-permission-denied') {
    return '未获得访问新链接来源的网站权限，无法执行只读探测，未更新链接；已保留原任务。';
  }
  if (probe.reason === 'probe-cross-origin-redirect') {
    return '新链接探测响应跳转到其他来源，超出已授权 origin 范围，未采用该响应，未更新链接；已保留原任务。';
  }
  if (probe.kind === 'invalid-response' || probe.reason === 'invalid-response' || probe.ok === false) {
    return '新链接的 Range 响应头不一致或不合法，未更新链接；已保留原任务。';
  }
  if (probe.status && probe.status >= 400) {
    return '新链接当前不可用或已过期，未更新链接；已保留原任务。';
  }
  return '无法验证新链接的 Range 响应，未更新链接；已保留原任务。';
}

export async function refreshPausedLink(client, gid, value, {
  probe = null,
  oldIdentity = null,
  samples = null,
  probeRangeEnd = 0,
  probeTimeoutMs = 8000
} = {}) {
  const replacement = parseLink(value);
  const before = await client.tellStatus(gid);
  requirePaused(before);
  const options = await client.getOption(gid);
  const checksumValid = digestPattern.test(String(options?.checksum || ''));
  const oldUris = readSingleFile(await client.getFiles(gid));
  const original = parseLink(oldUris[0]);
  const sameLocator = original.parsed.origin === replacement.parsed.origin &&
    original.parsed.pathname === replacement.parsed.pathname;
  if (sameLocator && original.parsed.search === replacement.parsed.search) {
    throw new Error('新旧链接的查询参数相同，无需更新。');
  }

  let continuity = null;
  let selectedOldIdentity = oldIdentity;
  let selectedSamples = samples;
  if (probe) {
    let newProbe = null;
    try {
      const ifRange = selectedOldIdentity?.validator || null;
      newProbe = await probe(replacement.raw, {
        rangeStart: 0,
        rangeEnd: probeRangeEnd,
        timeoutMs: probeTimeoutMs,
        expectedTotal: Number.isSafeInteger(Number(before.totalLength)) && Number(before.totalLength) > 0
          ? Number(before.totalLength)
          : null,
        ...(ifRange ? { ifRange } : {})
      });
    } catch {
      newProbe = { ok: false, kind: 'probe-failed', reason: 'probe-network-error' };
    }
    if (!usableProbe(newProbe)) {
      if (newProbe && newProbe.identity && newProbe.identity.identityEncoding === false) {
        throw new Error('新链接的 Content-Encoding 与原任务不一致，Range 字节偏移不再等价；已保留原任务。');
      }
      if (sameLocator && checksumValid && probeIsTransportFailure(newProbe)) {
        // Extension pages may be unable to probe an origin without host
        // permission/CORS. Preserve the legacy same-path checksum-gated path;
        // any HTTP response that is a protocol mismatch still rejects below.
      } else {
        throw new Error(newProbeFailureMessage(newProbe));
      }
    } else {
      const needOldProbe = !selectedOldIdentity && !(sameLocator && checksumValid);
      if (needOldProbe && original.raw !== replacement.raw) {
        try {
          const oldProbe = await probe(original.raw, {
            rangeStart: 0,
            rangeEnd: probeRangeEnd,
            timeoutMs: probeTimeoutMs,
            expectedTotal: Number.isSafeInteger(Number(before.totalLength)) && Number(before.totalLength) > 0
              ? Number(before.totalLength)
              : null
          });
          if (usableProbe(oldProbe)) {
            selectedOldIdentity = oldProbe.identity;
            if (!selectedSamples && oldProbe.sampleSha256 && newProbe.sampleSha256) {
              selectedSamples = { oldSha256: oldProbe.sampleSha256, newSha256: newProbe.sampleSha256 };
            }
          }
        } catch {
          // The old URL may be expired/403; the caller may provide stored identity.
        }
      }
      if (selectedOldIdentity) {
        const knownSha = checksumValid ? String(options.checksum).slice('sha-256='.length) : null;
        continuity = evaluateResourceContinuity(selectedOldIdentity, newProbe.identity, {
          samples: selectedSamples,
          knownSha256: knownSha,
          crossLocator: !sameLocator
        });
        if (!continuity.canResumeInPlace ||
            continuity.verdict === RESUME_STATUS.MISMATCH ||
            continuity.verdict === RESUME_STATUS.UNVERIFIABLE) {
          throw rejectionForContinuity(continuity);
        }
      } else if (sameLocator && checksumValid) {
        if (newProbe.identity?.etagWeak) {
          throw new Error('新链接只提供弱 ETag，不能证明资源一致；已保留原任务，请重新下载。');
        }
        if (!newProbe.identity?.validator) {
          throw new Error('新链接缺少可靠的强 ETag/Last-Modified 校验信息，无法安全保留现有进度；已保留原任务。');
        }
      } else {
        if (!checksumValid) {
          throw new Error('为防止混合不同版本，无法验证资源身份时原任务必须配置可信 SHA-256；已保留原任务。');
        }
        throw new Error('跨源或跨路径更新需要可验证的原资源标识（强 ETag/Last-Modified 与长度）；已保留原任务。');
      }
      // If same locator + checksum and new probe is a valid 206 with consistent
      // Range headers, legacy query renewal remains allowed; no identity claim
      // is made and final SHA-256 verification remains required.
    }
  } else if (!checksumValid) {
    throw new Error('为防止混合不同版本，原任务必须已配置可信 SHA-256，才可更新链接。');
  }

  // Legacy guard when no probe function was supplied (or probe transport was
  // unavailable). Protocol-valid probes are checked above when supplied.
  if (!probe && !sameLocator) {
    throw new Error('新链接必须与原链接同源、同路径；仅允许更新查询参数。');
  }
  if (!probe && checksumValid === false) {
    throw new Error('为防止混合不同版本，原任务必须已配置可信 SHA-256，才可更新链接。');
  }

  // Recheck status immediately before the mutating RPC. Do not unpause here.
  requirePaused(await client.tellStatus(gid));
  let acknowledged = false;
  try {
    const counts = await client.changeUri(gid, 1, oldUris, [replacement.raw]);
    acknowledged = Array.isArray(counts) && Number(counts[0]) === oldUris.length && Number(counts[1]) === 1;
  } catch {
    // The server may have applied the operation even if its reply was lost.
    // Never blindly repeat changeUri; inspect the actual state once.
  }
  let verified = false;
  let observedAfter = null;
  try {
    const after = await client.tellStatus(gid);
    const afterOptions = await client.getOption(gid);
    const afterUris = readSingleFile(await client.getFiles(gid));
    observedAfter = { after, afterOptions, afterUris };
    verified = after.status === 'paused' &&
      String(afterOptions?.checksum || '').toLowerCase() === String(options.checksum || '').toLowerCase() &&
      Number(after.completedLength) >= Number(before.completedLength) &&
      afterUris.every(uri => uri === replacement.raw);
  } catch {}
  if (!verified) {
    let rolledBack = false;
    // changeUri may have applied the replacement even if a post-check failed.
    // Only attempt a rollback when the current URI set is known to be exactly
    // the replacement; ambiguous/lost state is left untouched for diagnosis.
    if (observedAfter && observedAfter.afterUris.length > 0 &&
        observedAfter.afterUris.every(uri => uri === replacement.raw)) {
      try {
        await client.changeUri(gid, 1, observedAfter.afterUris, [original.raw]);
        const restored = await client.tellStatus(gid);
        const restoredOptions = await client.getOption(gid);
        const restoredUris = readSingleFile(await client.getFiles(gid));
        rolledBack = restored.status === 'paused' &&
          String(restoredOptions?.checksum || '').toLowerCase() === String(options.checksum || '').toLowerCase() &&
          Number(restored.completedLength) >= Number(before.completedLength) &&
          restoredUris.every(uri => uri === original.raw);
      } catch {}
    }
    if (rolledBack) {
      throw new Error('链接更新后置校验失败，已安全恢复原链接与暂停状态；请勿直接继续或重复提交。');
    }
    throw new Error('链接更新未能核实。请检查任务状态与下载源，不要直接继续或重复提交。');
  }
  return { gid, acknowledged };
}
