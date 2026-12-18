/**
 * Completion and file verification for aria2 HTTP tasks.
 *
 * This module deliberately separates transport evidence from verified output:
 * aria2 reporting "complete" is only a transport fact. A task is verified only
 * when the file metadata (and, when available, an injected filesystem/hash
 * adapter) agrees with the expected representation.
 *
 * The extension page cannot read arbitrary local files. Production therefore
 * uses aria2's file metadata as the baseline check and marks calls
 * `metadataOnly: true`; a caller that has a filesystem adapter can request the
 * stronger check by passing statFile/hashFile. No caller may turn an unknown
 * result into a successful cleanup.
 */

export const COMPLETION_STATES = Object.freeze({
  QUEUED: 'queued',
  DOWNLOADING: 'downloading',
  TRANSPORT_COMPLETE: 'transport-complete',
  VERIFYING: 'verifying',
  METADATA_VERIFIED: 'metadata-verified',
  FILE_LENGTH_VERIFIED: 'file-length-verified',
  // Strong validator + exact length + local file length evidence, without a
  // full SHA-256 verification. Never treated as fully verified.
  PARTIAL_VERIFIED: 'partial-verified',
  SHA256_VERIFIED: 'sha256-verified',
  // Compatibility alias: verified means SHA-256 verified, never metadata-only.
  VERIFIED: 'sha256-verified',
  COMPLETE_UNVERIFIED: 'complete-unverified',
  NOT_RESUMABLE: 'not-resumable',
  FAILED: 'failed',
  BROWSER_RECOVERING: 'browser-recovering'
});

const COMPLETION_STATE_SET = new Set(Object.values(COMPLETION_STATES));

function asInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function selectedFile(file) {
  if (!file || typeof file !== 'object') return false;
  return file.selected !== false && file.selected !== 'false';
}

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
}

export function isPathInside(filePath, directory) {
  if (!filePath || !directory) return true;
  const file = normalizePath(filePath).toLowerCase();
  const dir = normalizePath(directory).toLowerCase();
  if (!file || !dir) return false;
  return file === dir || file.startsWith(dir + '/');
}

function result(status, reason, detail = {}) {
  return {
    status,
    verified: status === COMPLETION_STATES.SHA256_VERIFIED,
    partial: status === COMPLETION_STATES.PARTIAL_VERIFIED,
    reason,
    ...detail
  };
}

/**
 * Verify all selected files of a completed aria2 task.
 *
 * @param {object} input
 * @param {object} input.task aria2 tellStatus result
 * @param {Array<object>} input.files aria2 getFiles result
 * @param {number|null} input.expectedLength independently trusted length, if any
 * @param {string|null} input.expectedSha256 trusted lowercase/uppercase digest
 * @param {string|null} input.targetDir expected download directory
 * @param {(path:string)=>{exists:boolean,size?:number}} [input.statFile]
 * @param {(path:string)=>string|Promise<string>} [input.hashFile]
 * @returns {object} completion state and verification evidence
 */
export async function verifyTaskFiles({
  task,
  files,
  expectedLength = null,
  expectedSha256 = null,
  aria2Checksum = null,
  validatorEvidence = null,
  targetDir = null,
  statFile = null,
  hashFile = null
} = {}) {
  if (!task || task.status !== 'complete') {
    return result(COMPLETION_STATES.FAILED, 'task-not-complete');
  }

  const total = asInteger(task.totalLength);
  const completed = asInteger(task.completedLength);
  if (total === null || completed === null) {
    return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'length-metadata-missing');
  }
  if (expectedLength !== null && expectedLength !== undefined) {
    const expected = asInteger(expectedLength);
    if (expected === null) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'expected-length-invalid');
    }
    if (total !== expected) {
      return result(COMPLETION_STATES.FAILED, 'expected-length-mismatch', {
        expectedLength: expected,
        totalLength: total
      });
    }
  }

  if (!Array.isArray(files) || files.length === 0) {
    return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'file-metadata-missing');
  }
  const selected = files.filter(selectedFile);
  if (selected.length === 0) {
    return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'no-selected-files');
  }

  let fileTotal = 0;
  let metadataOnly = true;
  for (const file of selected) {
    const length = asInteger(file.length);
    const fileCompleted = asInteger(file.completedLength);
    if (length === null || fileCompleted === null) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'file-length-metadata-missing');
    }
    if (fileCompleted !== length) {
      return result(COMPLETION_STATES.FAILED, 'file-length-mismatch', {
        path: file.path || null,
        length,
        completedLength: fileCompleted
      });
    }
    if (targetDir && !file.path) {
      return result(COMPLETION_STATES.FAILED, 'file-path-missing');
    }
    if (targetDir && file.path && !isPathInside(file.path, targetDir)) {
      return result(COMPLETION_STATES.FAILED, 'file-path-outside-target', {
        path: file.path,
        targetDir
      });
    }
    if (statFile) {
      let stat;
      try {
        stat = await statFile(file.path);
      } catch (error) {
        return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'file-stat-failed', {
          path: file.path || null,
          error: String(error?.message || error).slice(0, 200)
        });
      }
      if (!stat || stat.exists !== true) {
        return result(COMPLETION_STATES.FAILED, 'file-missing', { path: file.path || null });
      }
      if (!Number.isSafeInteger(Number(stat.size)) || Number(stat.size) !== length) {
        return result(COMPLETION_STATES.FAILED, 'file-size-mismatch', {
          path: file.path || null,
          expectedSize: length,
          actualSize: Number(stat.size)
        });
      }
      metadataOnly = false;
    }
    fileTotal += length;
  }

  if (fileTotal !== total) {
    return result(COMPLETION_STATES.FAILED, 'task-file-total-mismatch', {
      totalLength: total,
      fileTotal
    });
  }
  if (completed !== total) {
    return result(COMPLETION_STATES.FAILED, 'completed-length-mismatch', {
      totalLength: total,
      completedLength: completed
    });
  }

  // totalLength=0 is not proof of a complete zero-byte representation. It is
  // accepted only when the caller explicitly trusts a zero length and every
  // selected file is zero bytes; otherwise it remains unverified.
  if (total === 0) {
    if (expectedLength !== 0) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'unknown-total-length');
    }
    if (selected.some((file) => asInteger(file.length) !== 0)) {
      return result(COMPLETION_STATES.FAILED, 'zero-length-file-mismatch');
    }
    if (!expectedSha256) {
      if (!statFile) {
        return result(COMPLETION_STATES.METADATA_VERIFIED, 'zero-length-metadata-verified', {
          metadataOnly: true,
          zeroBytes: true
        });
      }
      return result(COMPLETION_STATES.FILE_LENGTH_VERIFIED, 'zero-length-file-verified', {
        metadataOnly: false,
        zeroBytes: true
      });
    }
  }

  if (expectedSha256) {
    if (selected.length !== 1) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'sha256-multi-file-unsupported');
    }
    const expected = String(expectedSha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'expected-sha256-invalid');
    }
    if (aria2Checksum && String(aria2Checksum).toLowerCase() === 'sha-256=' + expected) {
      return result(COMPLETION_STATES.SHA256_VERIFIED, 'aria2-checksum-verified', {
        metadataOnly,
        sha256: expected,
        sha256Source: 'aria2'
      });
    }
    if (!hashFile) {
      return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'sha256-unavailable', {
        expectedSha256: expected,
        metadataOnly
      });
    }
    for (const file of selected) {
      if (!file.path) {
        return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'sha256-path-unavailable', {
          expectedSha256: expected,
          metadataOnly
        });
      }
      let actual;
      try {
        actual = String(await hashFile(file.path)).trim().toLowerCase();
      } catch (error) {
        return result(COMPLETION_STATES.COMPLETE_UNVERIFIED, 'sha256-read-failed', {
          path: file.path,
          error: String(error?.message || error).slice(0, 200)
        });
      }
      if (!/^[a-f0-9]{64}$/.test(actual) || actual !== expected) {
        return result(COMPLETION_STATES.FAILED, 'sha256-mismatch', {
          path: file.path,
          expectedSha256: expected,
          actualSha256: actual
        });
      }
    }
    return result(COMPLETION_STATES.SHA256_VERIFIED, 'sha256-verified', {
      metadataOnly,
      sha256: expected
    });
  }

  const strongValidatorEvidence = validatorEvidence &&
    validatorEvidence.matched === true &&
    ['strong-etag', 'strong-last-modified'].includes(validatorEvidence.strength) &&
    validatorEvidence.fullContentVerified !== true;
  if (strongValidatorEvidence) {
    return result(COMPLETION_STATES.PARTIAL_VERIFIED,
      metadataOnly ? 'strong-validator-length-metadata-verified' : 'strong-validator-length-verified', {
        metadataOnly,
        length: total,
        fullContentVerified: false,
        validatorEvidence: {
          strength: validatorEvidence.strength,
          reason: validatorEvidence.reason || 'strong-validator-match',
          samplingOnly: Boolean(validatorEvidence.samplingOnly)
        }
      });
  }
  if (validatorEvidence && validatorEvidence.notResumable === true) {
    return result(COMPLETION_STATES.NOT_RESUMABLE, validatorEvidence.reason || 'not-resumable', {
      metadataOnly,
      length: total,
      fullContentVerified: false
    });
  }
  return result(metadataOnly ? COMPLETION_STATES.METADATA_VERIFIED : COMPLETION_STATES.FILE_LENGTH_VERIFIED, metadataOnly ? 'metadata-length-verified' : 'file-length-verified', {
    metadataOnly,
    length: total
  });
}

export function isCompletionState(value) {
  return COMPLETION_STATE_SET.has(value);
}

/**
 * Convert the old boolean transport check into an explicit transport state.
 * This does not verify any file; callers must use verifyTaskFiles for that.
 */
export function classifyCompletionState(task) {
  if (!task) return COMPLETION_STATES.FAILED;
  if (task.status === 'complete') return COMPLETION_STATES.TRANSPORT_COMPLETE;
  if (task.status === 'active' || task.status === 'waiting' || task.status === 'paused') {
    return COMPLETION_STATES.DOWNLOADING;
  }
  return COMPLETION_STATES.FAILED;
}
