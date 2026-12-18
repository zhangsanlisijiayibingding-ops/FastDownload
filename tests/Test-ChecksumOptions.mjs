import assert from 'node:assert/strict';
import { checksumOptions, downloadOptions, autoInterceptDownloadOptions, DEFAULT_SETTINGS } from '../extension/lib/settings.js';

const digest = 'aB'.repeat(32);
assert.deepEqual(checksumOptions('', 2), {});
assert.deepEqual(checksumOptions(undefined, 1), {});
assert.deepEqual(checksumOptions('  ' + digest + '  ', 1), { checksum: 'sha-256=' + digest.toLowerCase() });
assert.throws(() => checksumOptions('bad', 1));
assert.throws(() => checksumOptions('g'.repeat(64), 1));
assert.throws(() => checksumOptions(digest, 2));
assert.throws(() => checksumOptions(digest, 0));
assert.equal(downloadOptions(DEFAULT_SETTINGS, checksumOptions(digest, 1)).checksum, 'sha-256=' + digest.toLowerCase());
assert.equal(downloadOptions(DEFAULT_SETTINGS).checksum, undefined);

const autoSha = 'b'.repeat(64);
const autoSettings = { ...DEFAULT_SETTINGS, autoInterceptExpectedSha256: autoSha };
assert.equal(downloadOptions(autoSettings).checksum, undefined, 'generic/context-menu download must not inherit auto SHA');
assert.equal(autoInterceptDownloadOptions(autoSettings).checksum, 'sha-256=' + autoSha, 'auto-intercept must carry its SHA');
const manualSha = 'c'.repeat(64);
assert.equal(
  downloadOptions(autoSettings, checksumOptions(manualSha, 1)).checksum,
  'sha-256=' + manualSha,
  'manual checksum must be the only checksum on a manual download'
);
assert.equal(
  downloadOptions(DEFAULT_SETTINGS, { checksum: 'sha-256=' + manualSha }).checksum,
  'sha-256=' + manualSha
);
console.log('Checksum option: 13 assertions passed, 0 failed');
