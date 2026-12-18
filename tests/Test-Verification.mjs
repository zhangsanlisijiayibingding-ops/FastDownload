import assert from 'node:assert/strict';
import { COMPLETION_STATES, isCompletionState, verifyTaskFiles } from '../extension/lib/verification.js';
import { isTaskComplete, classifyTask } from '../extension/lib/intercept.js';

const complete = (completedLength, totalLength) => ({
  status: 'complete',
  completedLength: String(completedLength),
  totalLength: String(totalLength)
});
const file = (length, path = 'C:/tmp/file.bin', extra = {}) => ({
  index: '1',
  path,
  length,
  completedLength: length,
  selected: 'true',
  ...extra
});
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('[PASS] ' + name);
  } catch (error) {
    failed += 1;
    console.log('[FAIL] ' + name + ' — ' + error.message);
  }
}

await test('known total and matching metadata verifies', async () => {
  const result = await verifyTaskFiles({ task: complete(4096, 4096), files: [file(4096)] });
  assert.equal(result.status, COMPLETION_STATES.METADATA_VERIFIED);
  assert.equal(result.metadataOnly, true);
  assert.equal(result.verified, false);
  assert.equal(isCompletionState(result.status), true);
});

await test('totalLength=0 without independent zero expectation is unverified', async () => {
  const result = await verifyTaskFiles({ task: complete(0, 0), files: [file(0)] });
  assert.equal(result.status, COMPLETION_STATES.COMPLETE_UNVERIFIED);
  assert.equal(result.reason, 'unknown-total-length');
  assert.equal(isTaskComplete(complete(0, 0)), false);
  assert.equal(isTaskComplete(complete(0, 0), { expectedLength: 0 }), true);
});

await test('legitimate zero-byte file with explicit zero expectation verifies', async () => {
  const result = await verifyTaskFiles({ task: complete(0, 0), files: [file(0)], expectedLength: 0 });
  assert.equal(result.status, COMPLETION_STATES.METADATA_VERIFIED);
  assert.equal(result.zeroBytes, true);
});

await test('expected length mismatch fails', async () => {
  const result = await verifyTaskFiles({ task: complete(4096, 4096), files: [file(4096)], expectedLength: 8192 });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'expected-length-mismatch');
});

await test('missing file metadata is unverified', async () => {
  const result = await verifyTaskFiles({ task: complete(4096, 4096), files: [] });
  assert.equal(result.status, COMPLETION_STATES.COMPLETE_UNVERIFIED);
  assert.equal(result.reason, 'file-metadata-missing');
});

await test('file length mismatch fails', async () => {
  const result = await verifyTaskFiles({ task: complete(4096, 4096), files: [file(2048)] });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'task-file-total-mismatch');
});

await test('all selected files are verified', async () => {
  const result = await verifyTaskFiles({
    task: complete(10, 10),
    files: [file(4, 'C:/tmp/a.bin'), file(6, 'C:/tmp/b.bin')],
    targetDir: 'C:/tmp'
  });
  assert.equal(result.status, COMPLETION_STATES.METADATA_VERIFIED);
});

await test('missing file path with a target directory fails', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096, '')],
    targetDir: 'C:/tmp'
  });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'file-path-missing');
});

await test('path outside target fails', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096, 'C:/elsewhere/file.bin')],
    targetDir: 'C:/tmp'
  });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'file-path-outside-target');
});

await test('filesystem missing file fails', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    statFile: async () => ({ exists: false })
  });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'file-missing');
});

await test('filesystem size mismatch fails', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    statFile: async () => ({ exists: true, size: 4095 })
  });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'file-size-mismatch');
});

await test('filesystem size match verifies stronger check', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    statFile: async () => ({ exists: true, size: 4096 })
  });
  assert.equal(result.status, COMPLETION_STATES.FILE_LENGTH_VERIFIED);
  assert.equal(result.metadataOnly, false);
});

await test('trusted aria2 checksum option is accepted as SHA evidence', async () => {
  const digest = 'd'.repeat(64);
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    expectedSha256: digest,
    aria2Checksum: 'sha-256=' + digest
  });
  assert.equal(result.status, COMPLETION_STATES.SHA256_VERIFIED);
  assert.equal(result.sha256Source, 'aria2');
});

await test('mismatched aria2 checksum option is not accepted', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    expectedSha256: 'd'.repeat(64),
    aria2Checksum: 'sha-256=' + 'e'.repeat(64)
  });
  assert.equal(result.status, COMPLETION_STATES.COMPLETE_UNVERIFIED);
  assert.equal(result.reason, 'sha256-unavailable');
});

await test('expected sha256 match verifies', async () => {
  const digest = 'a'.repeat(64);
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    expectedSha256: digest,
    hashFile: async () => digest
  });
  assert.equal(result.status, COMPLETION_STATES.SHA256_VERIFIED);
  assert.equal(result.sha256, digest);
});

await test('expected sha256 mismatch fails', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    expectedSha256: 'a'.repeat(64),
    hashFile: async () => 'b'.repeat(64)
  });
  assert.equal(result.status, COMPLETION_STATES.FAILED);
  assert.equal(result.reason, 'sha256-mismatch');
});

await test('expected sha256 without hash adapter is unverified', async () => {
  const result = await verifyTaskFiles({
    task: complete(4096, 4096),
    files: [file(4096)],
    expectedSha256: 'a'.repeat(64)
  });
  assert.equal(result.status, COMPLETION_STATES.COMPLETE_UNVERIFIED);
  assert.equal(result.reason, 'sha256-unavailable');
});

await test('classifyTask still reports transport completion as evidence', async () => {
  const result = classifyTask(complete(4096, 4096));
  assert.equal(result.kind, 'evidence');
  assert.equal(result.status, 'complete');
});

console.log('');
console.log(`Summary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
