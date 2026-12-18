import assert from 'node:assert/strict';
import http from 'node:http';
import {
  IDENTITY_STRENGTH,
  RESUME_STATUS,
  classifyRangeProbe,
  compareContentSamples,
  compareResourceIdentity,
  evaluateResourceContinuity,
  identifyResource,
  normalizeContentEncoding,
  parseContentLength,
  parseContentRange,
  parseEntityTag,
  parseHttpDate,
  parseRangeHeader,
  probeHttpResource,
  selectIfRangeValidator,
  validateRangeResponse,
  validateResponseBody
} from '../extension/lib/http-resume.js';
import { COMPLETION_STATES, isCompletionState, verifyTaskFiles } from '../extension/lib/verification.js';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('[PASS] ' + name);
  } catch (error) {
    failed += 1;
    console.log('[FAIL] ' + name + ' - ' + error.message);
  }
}

await test('ETag parser distinguishes strong/weak and rejects invalid values', () => {
  const strong = parseEntityTag('"abc-123"');
  assert.equal(strong.valid, true);
  assert.equal(strong.strong, true);
  assert.equal(strong.weak, false);
  const weak = parseEntityTag('W/"abc-123"');
  assert.equal(weak.valid, true);
  assert.equal(weak.weak, true);
  assert.equal(parseEntityTag('abc').valid, false);
  assert.equal(parseEntityTag('"a" "b"').valid, false);
  assert.equal(parseEntityTag('W/"a"').opaque, 'a');
});

await test('If-Range selects strong ETag only, never weak ETag', () => {
  assert.equal(selectIfRangeValidator({ ETag: '"v1"', 'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT' }), '"v1"');
  assert.equal(selectIfRangeValidator({ ETag: 'W/"v1"' }), null);
  assert.equal(selectIfRangeValidator({
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    Date: 'Mon, 01 Jan 2024 00:01:00 GMT'
  }), 'Mon, 01 Jan 2024 00:00:00 GMT');
  assert.equal(selectIfRangeValidator({
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    Date: 'Mon, 01 Jan 2024 00:00:59 GMT'
  }), null);
});

await test('date/entity/encoding/content-length parsers are strict and safe', () => {
  assert.equal(parseHttpDate('Mon, 01 Jan 2024 00:00:00 GMT').valid, true);
  assert.equal(parseHttpDate('not a date').valid, false);
  assert.equal(normalizeContentEncoding('identity'), 'identity');
  assert.equal(normalizeContentEncoding(''), 'identity');
  assert.equal(normalizeContentEncoding('gzip, X-GZIP'), 'gzip,gzip');
  assert.equal(parseContentLength('123').value, 123);
  assert.equal(parseContentLength('-1').valid, false);
  assert.equal(parseContentLength('9007199254740992').valid, false);
  assert.equal(parseRangeHeader('bytes=0-0').start, 0);
  assert.equal(parseRangeHeader('bytes=0-1,4-5').valid, false);
  assert.equal(parseRangeHeader('bytes=5-4').valid, false);
});

await test('Content-Range parser validates bounds, 416 form, >4GiB and overflow', () => {
  assert.deepEqual(parseContentRange('bytes 0-499/1234'), {
    valid: true, unit: 'bytes', unsatisfied: false, satisfied: true, start: 0, end: 499, total: 1234
  });
  assert.deepEqual(parseContentRange('bytes */1234'), {
    valid: true, unit: 'bytes', unsatisfied: true, satisfied: false, start: null, end: null, total: 1234
  });
  assert.equal(parseContentRange('bytes 500-499/1234').valid, false);
  assert.equal(parseContentRange('bytes 0-1234/1234').valid, false);
  assert.equal(parseContentRange('items 0-1/2').valid, false);
  assert.equal(parseContentRange('bytes 0-1/*').total, null);
  assert.equal(parseContentRange('bytes 4294967296-4294967300/5000000000').valid, true);
  assert.equal(parseContentRange('bytes 4294967296-4294967300/5000000000').start, 4294967296);
  assert.equal(parseContentRange('bytes 9007199254740992-9007199254740993/9007199254740994').valid, false);
});

await test('range response validation rejects mismatched start/end/length/total', () => {
  const base = {
    status: 206,
    requestedStart: 100,
    requestedEnd: 199,
    headers: {
      'Content-Range': 'bytes 100-199/1000',
      'Content-Length': '100',
      ETag: '"v1"',
      'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
    }
  };
  const ok = validateRangeResponse(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'partial-content');
  assert.equal(ok.range.start, 100);
  assert.equal(ok.range.end, 199);
  assert.equal(ok.totalLength, 1000);
  assert.equal(ok.resumable, true);
  assert.equal(ok.identity.validator, '"v1"');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': 'bytes 101-199/1000' } }).reason, 'range-start-mismatch');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': 'bytes 100-198/1000' } }).reason, 'range-end-mismatch');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': 'bytes 100-199/1001' }, expectedTotal: 1000 }).reason, 'total-length-mismatch');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Length': '99' } }).reason, 'content-length-mismatch');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': undefined } }).reason, 'missing-content-range');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': ['bytes 100-199/1000', 'bytes 100-198/1000'] } }).reason, 'duplicate-content-range');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Length': ['100', '100'] } }).reason, 'duplicate-content-length');
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, ETag: 'W/"v1"' } }).etag.weak, true);
  assert.equal(validateRangeResponse({ ...base, headers: { ...base.headers, 'Content-Range': 'bytes 100-199/*' } }).ok, true);
});

await test('full 200, 416 and contradictory response handling is safe', () => {
  const ignored = validateRangeResponse({
    status: 200,
    requestedStart: 0,
    requestedEnd: 0,
    headers: { 'Content-Length': '1000', ETag: '"v1"' }
  });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.kind, 'full-content');
  assert.equal(ignored.rangeIgnored, true);
  assert.equal(ignored.safeToAppend, false);
  assert.equal(ignored.resumable, false);
  assert.equal(ignored.totalLength, 1000);
  assert.equal(validateRangeResponse({
    status: 200,
    requestedStart: 0,
    requestedEnd: 0,
    headers: { 'Content-Length': '1000', 'Content-Range': 'bytes 0-999/1000' }
  }).reason, 'unexpected-content-range-on-200');
  const unsat = validateRangeResponse({
    status: 416,
    requestedStart: 0,
    requestedEnd: 0,
    headers: { 'Content-Range': 'bytes */750' },
    expectedTotal: 1000
  });
  assert.equal(unsat.ok, false);
  assert.equal(unsat.kind, 'range-not-satisfiable');
  assert.equal(unsat.totalLength, 750);
  assert.equal(unsat.lengthChanged, true);
  assert.equal(unsat.reason, 'total-length-mismatch');
  assert.equal(validateRangeResponse({
    status: 416,
    headers: { 'Content-Range': 'bytes 0-1/10' }
  }).reason, 'invalid-content-range-for-416');
});

await test('Content-Encoding and >4GiB offsets are handled without precision loss', () => {
  const encoded = validateRangeResponse({
    status: 206,
    requestedStart: 4294967296,
    requestedEnd: 4294967300,
    expectedEncoding: 'identity',
    headers: {
      'Content-Range': 'bytes 4294967296-4294967300/5000000000',
      'Content-Length': '5',
      'Content-Encoding': 'gzip',
      ETag: '"v1"'
    }
  });
  // encoding mismatch is rejected while valid gzip response is non-resumable
  assert.equal(encoded.ok, false);
  assert.equal(encoded.reason, 'encoding-mismatch');
  const gzip = validateRangeResponse({
    status: 206,
    requestedStart: 0,
    requestedEnd: 4,
    headers: {
      'Content-Range': 'bytes 0-4/10',
      'Content-Length': '5',
      'Content-Encoding': 'gzip',
      ETag: '"v1"'
    }
  });
  assert.equal(gzip.ok, true);
  assert.equal(gzip.encoded, true);
  assert.equal(gzip.resumable, false);
  assert.equal(gzip.safeToAppend, false);
  const big = validateRangeResponse({
    status: 206,
    requestedStart: 4294967296,
    requestedEnd: 4294967300,
    headers: {
      'Content-Range': 'bytes 4294967296-4294967300/5000000000',
      'Content-Length': '5',
      ETag: '"big"'
    }
  });
  assert.equal(big.ok, true);
  assert.equal(big.totalLength, 5000000000);
  assert.equal(big.range.start, 4294967296);
  assert.equal(validateResponseBody({ declaredLength: 5, receivedBytes: 5, expectedLength: 5 }).ok, true);
  assert.equal(validateResponseBody({ declaredLength: 5, receivedBytes: 4, expectedLength: 5 }).reason, 'response-body-truncated');
  assert.equal(validateResponseBody({ declaredLength: 5, receivedBytes: 6, expectedLength: 5 }).reason, 'response-body-exceeds-content-length');
});

await test('resource identity continuity requires strong validator + length + identity encoding', () => {
  const strong = (etag, extra = {}) => identifyResource({
    totalLength: 1000,
    headers: { ETag: etag, ...extra }
  });
  const match = compareResourceIdentity(strong('"v1"'), strong('"v1"'));
  assert.equal(match.verdict, RESUME_STATUS.MATCH);
  assert.equal(match.strength, IDENTITY_STRENGTH.STRONG_ETAG);
  assert.equal(match.canResumeInPlace, true);
  assert.equal(match.fullContentVerified, false);
  assert.equal(compareResourceIdentity(strong('"v1"'), strong('"v2"')).reason, 'etag-changed');
  const weakSame = compareResourceIdentity(strong('W/"v1"'), strong('W/"v1"'));
  assert.equal(weakSame.verdict, RESUME_STATUS.UNVERIFIABLE);
  assert.equal(weakSame.reason, 'weak-etag-insufficient');
  assert.equal(compareResourceIdentity(strong('W/"v1"'), strong('W/"v2"')).reason, 'etag-changed');
  const lmHeaders = {
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    Date: 'Mon, 01 Jan 2024 00:02:00 GMT'
  };
  const lmMatch = compareResourceIdentity(
    identifyResource({ totalLength: 1000, headers: lmHeaders }),
    identifyResource({ totalLength: 1000, headers: lmHeaders })
  );
  assert.equal(lmMatch.verdict, RESUME_STATUS.MATCH);
  assert.equal(lmMatch.strength, IDENTITY_STRENGTH.STRONG_LAST_MODIFIED);
  assert.equal(lmMatch.fullContentVerified, false);
  const weakLmHeaders = {
    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
    Date: 'Mon, 01 Jan 2024 00:00:30 GMT'
  };
  assert.equal(compareResourceIdentity(
    identifyResource({ totalLength: 1000, headers: weakLmHeaders }),
    identifyResource({ totalLength: 1000, headers: weakLmHeaders })
  ).reason, 'weak-last-modified');
  assert.equal(compareResourceIdentity(strong('"v1"'), identifyResource({ totalLength: 1000, headers: {} })).reason, 'validator-missing');
  assert.equal(compareResourceIdentity(identifyResource({ totalLength: 1000, headers: {} }), identifyResource({ totalLength: 1000, headers: {} })).reason, 'no-validator');
  assert.equal(compareResourceIdentity(strong('"v1"'), identifyResource({ totalLength: 1001, headers: { ETag: '"v1"' } })).reason, 'length-changed');
  assert.equal(compareResourceIdentity(
    strong('"v1"', { 'Content-Encoding': 'identity' }),
    strong('"v1"', { 'Content-Encoding': 'gzip' })
  ).reason, 'encoding-changed');
  assert.equal(compareResourceIdentity(
    strong('"v1"', { 'Content-Encoding': 'gzip' }),
    strong('"v1"', { 'Content-Encoding': 'gzip' })
  ).reason, 'encoded-content');
});

await test('sampling and known SHA never upgrade identity to full content verification', () => {
  assert.equal(compareContentSamples('a'.repeat(64), 'a'.repeat(64)).verdict, RESUME_STATUS.MATCH);
  assert.equal(compareContentSamples('a'.repeat(64), 'a'.repeat(64)).fullContentVerified, false);
  assert.equal(compareContentSamples('a'.repeat(64), 'b'.repeat(64)).verdict, RESUME_STATUS.MISMATCH);
  const oldId = identifyResource({ totalLength: 10, headers: { ETag: '"v1"' } });
  const newId = identifyResource({ totalLength: 10, headers: { ETag: '"v1"' } });
  const match = evaluateResourceContinuity(oldId, newId, {
    samples: { oldSha256: 'a'.repeat(64), newSha256: 'a'.repeat(64) },
    knownSha256: 'b'.repeat(64)
  });
  assert.equal(match.verdict, RESUME_STATUS.MATCH);
  assert.equal(match.sampling.samplingOnly, true);
  assert.equal(match.fullContentVerified, false);
  assert.equal(match.knownSha256, 'b'.repeat(64));
  const sampleBad = evaluateResourceContinuity(oldId, newId, {
    samples: { oldSha256: 'a'.repeat(64), newSha256: 'b'.repeat(64) }
  });
  assert.equal(sampleBad.verdict, RESUME_STATUS.MISMATCH);
  assert.equal(sampleBad.reason, 'sample-mismatch');
  const crossNoSha = evaluateResourceContinuity(oldId, newId, { crossLocator: true });
  assert.equal(crossNoSha.verdict, RESUME_STATUS.UNVERIFIABLE);
  assert.equal(crossNoSha.reason, 'cross-locator-identity-unverified');
  assert.equal(crossNoSha.canResumeInPlace, false);
  assert.equal(crossNoSha.fullContentVerified, false);
  const crossSha = evaluateResourceContinuity(oldId, newId, {
    crossLocator: true,
    knownSha256: 'c'.repeat(64)
  });
  assert.equal(crossSha.verdict, RESUME_STATUS.PARTIAL);
  assert.equal(crossSha.reason, 'cross-locator-checksum-guarded');
  assert.equal(crossSha.canResumeInPlace, true);
  assert.equal(crossSha.requiresFullSha256, true);
  assert.equal(crossSha.fullContentVerified, false);
});

await test('verification states distinguish partial verification and not-resumable', async () => {
  const complete = (len) => ({ status: 'complete', completedLength: String(len), totalLength: String(len) });
  const file = (len) => ({ index: '1', path: 'C:/tmp/f.bin', length: len, completedLength: len, selected: 'true' });
  assert.equal(isCompletionState(COMPLETION_STATES.PARTIAL_VERIFIED), true);
  assert.equal(isCompletionState(COMPLETION_STATES.NOT_RESUMABLE), true);
  const partial = await verifyTaskFiles({
    task: complete(100), files: [file(100)],
    statFile: async () => ({ exists: true, size: 100 }),
    validatorEvidence: { matched: true, strength: 'strong-etag', fullContentVerified: false }
  });
  assert.equal(partial.status, COMPLETION_STATES.PARTIAL_VERIFIED);
  assert.equal(partial.verified, false);
  assert.equal(partial.partial, true);
  const weak = await verifyTaskFiles({
    task: complete(100), files: [file(100)],
    validatorEvidence: { matched: true, strength: 'weak-etag', fullContentVerified: false }
  });
  assert.notEqual(weak.status, COMPLETION_STATES.PARTIAL_VERIFIED);
  assert.equal(weak.verified, false);
  const notResumable = await verifyTaskFiles({
    task: complete(100), files: [file(100)],
    validatorEvidence: { notResumable: true, reason: 'range-ignored' }
  });
  assert.equal(notResumable.status, COMPLETION_STATES.NOT_RESUMABLE);
  assert.equal(notResumable.verified, false);
  assert.equal(classifyRangeProbe({ ok: true, kind: 'partial-content', resumable: true, safeToAppend: true }).state, 'resumable');
  assert.equal(classifyRangeProbe({ ok: true, kind: 'full-content', rangeIgnored: true }).state, 'not-resumable');
  assert.equal(classifyRangeProbe({ ok: false, kind: 'range-not-satisfiable', lengthChanged: true }).reason, 'length-changed');
  assert.equal(classifyRangeProbe({ ok: true, kind: 'partial-content', encoded: true, resumable: false }).reason, 'encoded-content');
});

// Local HTTP probe tests
const sockets = new Set();
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/hang') return;
  if (pathname === '/full') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '2048', ETag: '"full-v1"', 'Accept-Ranges': 'none' });
    res.end(Buffer.alloc(2048, 0x41));
    return;
  }
  if (pathname === '/gzip') {
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Range': 'bytes 0-0/100',
      'Content-Length': '1',
      'Content-Encoding': 'gzip',
      ETag: '"gz-v1"'
    });
    res.end(Buffer.from([0x1f]));
    return;
  }
  if (pathname === '/truncated') {
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Range': 'bytes 0-3/100',
      'Content-Length': '4',
      ETag: '"tr-v1"'
    });
    res.write(Buffer.from([1, 2]));
    setTimeout(() => res.destroy(), 20);
    return;
  }
  if (pathname === '/bad-length') {
    res.writeHead(206, { 'Content-Range': 'bytes 0-0/100', 'Content-Length': '2', ETag: '"bl-v1"' });
    res.end(Buffer.from([1, 2]));
    return;
  }
  if (pathname === '/bad-range') {
    res.writeHead(206, { 'Content-Range': 'bytes 1-1/100', 'Content-Length': '1', ETag: '"br-v1"' });
    res.end(Buffer.from([1]));
    return;
  }
  if (pathname === '/unsatisfied') {
    res.writeHead(416, { 'Content-Range': 'bytes */50', ETag: '"u-v1"' });
    res.end();
    return;
  }
  if (pathname === '/ifrange') {
    const etag = '"current-v2"';
    const ifRange = req.headers['if-range'];
    const range = req.headers.range;
    if (range && ifRange && ifRange !== etag) {
      res.writeHead(200, { 'Content-Length': '100', ETag: etag, 'Accept-Ranges': 'bytes' });
      res.end(Buffer.alloc(100, 0x42));
      return;
    }
    res.writeHead(206, { 'Content-Range': 'bytes 0-0/100', 'Content-Length': '1', ETag: etag });
    res.end(Buffer.from([7]));
    return;
  }
  if (pathname === '/big') {
    res.writeHead(206, {
      'Content-Range': 'bytes 4294967296-4294967300/5000000000',
      'Content-Length': '5',
      ETag: '"big-v1"'
    });
    res.end(Buffer.from([1, 2, 3, 4, 5]));
    return;
  }
  res.writeHead(206, { 'Content-Range': 'bytes 0-0/100', 'Content-Length': '1', ETag: '"ok-v1"' });
  res.end(Buffer.from([11]));
});
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

await test('probe validates 206 body length and sample without trusting headers alone', async () => {
  const ok = await probeHttpResource(`${base}/ok`, { rangeStart: 0, rangeEnd: 0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'partial-content');
  assert.equal(ok.bodyValidated, true);
  assert.equal(ok.receivedBytes, 1);
  assert.equal(ok.resumable, true);
  assert.equal(ok.identity.etag, '"ok-v1"');
  assert.match(ok.sampleSha256, /^[a-f0-9]{64}$/);
});

await test('probe cancels full 200 body and refuses append', async () => {
  const full = await probeHttpResource(`${base}/full`);
  assert.equal(full.ok, true);
  assert.equal(full.kind, 'full-content');
  assert.equal(full.rangeIgnored, true);
  assert.equal(full.resumable, false);
  assert.equal(full.safeToAppend, false);
  assert.equal(full.totalLength, 2048);
  assert.equal(full.bodyValidated, false);
});

await test('probe rejects bad headers, truncation, 416 and gzip safely', async () => {
  const badLen = await probeHttpResource(`${base}/bad-length`);
  assert.equal(badLen.ok, false);
  assert.equal(badLen.reason, 'content-length-mismatch');
  const badRange = await probeHttpResource(`${base}/bad-range`);
  assert.equal(badRange.ok, false);
  assert.equal(badRange.reason, 'range-start-mismatch');
  const truncated = await probeHttpResource(`${base}/truncated`, { rangeStart: 0, rangeEnd: 3 });
  assert.equal(truncated.ok, false);
  assert.ok(['response-body-truncated', 'probe-body-error', 'probe-network-error'].includes(truncated.reason), JSON.stringify(truncated));
  const unsat = await probeHttpResource(`${base}/unsatisfied`, { expectedTotal: 100 });
  assert.equal(unsat.ok, false);
  assert.equal(unsat.kind, 'range-not-satisfiable');
  assert.equal(unsat.lengthChanged, true);
  const gzip = await probeHttpResource(`${base}/gzip`);
  assert.equal(gzip.ok, true);
  assert.equal(gzip.encoded, true);
  assert.equal(gzip.contentEncoding, 'gzip');
  assert.equal(gzip.resumable, false);
  assert.equal(gzip.safeToAppend, false);
});

await test('probe supports >4GiB range offsets and rejects weak If-Range', async () => {
  const big = await probeHttpResource(`${base}/big`, { rangeStart: 4294967296, rangeEnd: 4294967300 });
  assert.equal(big.ok, true);
  assert.equal(big.range.start, 4294967296);
  assert.equal(big.totalLength, 5000000000);
  assert.equal(big.receivedBytes, 5);
  const weak = await probeHttpResource(`${base}/ifrange`, { ifRange: 'W/"current-v2"' });
  assert.equal(weak.ok, false);
  assert.equal(weak.reason, 'weak-or-invalid-if-range');
});

await test('probe If-Range matches 206 and mismatch downgrades to safe 200', async () => {
  const matched = await probeHttpResource(`${base}/ifrange`, { ifRange: '"current-v2"' });
  assert.equal(matched.ok, true);
  assert.equal(matched.kind, 'partial-content');
  assert.equal(matched.resumable, true);
  const mismatch = await probeHttpResource(`${base}/ifrange`, { ifRange: '"old-v1"' });
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.kind, 'full-content');
  assert.equal(mismatch.rangeIgnored, true);
  assert.equal(mismatch.safeToAppend, false);
});

await test('probe blocks all redirects without following them to redirect targets', async () => {
  let otherRequests = 0;
  let sameTargetRequests = 0;
  const other = http.createServer((req, res) => {
    otherRequests += 1;
    res.writeHead(206, { 'Content-Range': 'bytes 0-0/10', 'Content-Length': '1', ETag: '"other"' });
    res.end(Buffer.from([9]));
  });
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
  const otherBase = `http://127.0.0.1:${other.address().port}`;
  const redirector = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/same') { res.writeHead(302, { Location: '/ok' }).end(); return; }
    if (pathname === '/cross') { res.writeHead(302, { Location: `${otherBase}/ok` }).end(); return; }
    if (pathname === '/ok') { sameTargetRequests += 1; }
    res.writeHead(206, { 'Content-Range': 'bytes 0-0/10', 'Content-Length': '1', ETag: '"same"' });
    res.end(Buffer.from([8]));
  });
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const redirectBase = `http://127.0.0.1:${redirector.address().port}`;
  try {
    const same = await probeHttpResource(`${redirectBase}/same`);
    assert.equal(same.ok, false);
    assert.equal(same.reason, 'probe-redirect-blocked');
    assert.equal(sameTargetRequests, 0, 'same-origin redirect target must not be requested');
    const cross = await probeHttpResource(`${redirectBase}/cross`);
    assert.equal(cross.ok, false);
    assert.equal(cross.reason, 'probe-redirect-blocked');
    assert.equal(otherRequests, 0, 'cross-origin redirect target must not be requested');
    // Defense in depth: even a fetch implementation that ignores manual
    // redirect mode must never yield headers from a different origin.
    const fakeFetch = async () => new Response(new Uint8Array([1]), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-0/10', 'Content-Length': '1', ETag: '"other"' }
    });
    Object.defineProperty(fakeFetch, 'name', { value: 'redirect-ignoring-fetch' });
    const fakeResponse = await fakeFetch();
    Object.defineProperty(fakeResponse, 'url', { value: `${otherBase}/ok` });
    const bypass = await probeHttpResource(`${redirectBase}/cross`, { fetchImpl: async () => fakeResponse });
    assert.equal(bypass.ok, false);
    assert.equal(bypass.reason, 'probe-cross-origin-redirect');
  } finally {
    redirector.closeAllConnections?.();
    other.closeAllConnections?.();
    await new Promise((resolve) => redirector.close(resolve));
    await new Promise((resolve) => other.close(resolve));
  }
});

await test('probe timeout is bounded and diagnostic', async () => {
  const started = Date.now();
  const timed = await probeHttpResource(`${base}/hang`, { timeoutMs: 200 });
  assert.equal(timed.ok, false);
  assert.equal(timed.kind, 'probe-failed');
  assert.equal(timed.reason, 'probe-timeout');
  assert.ok(Date.now() - started < 5000);
});

for (const socket of sockets) socket.destroy();
await new Promise((resolve) => server.close(resolve));

console.log('');
console.log(`Summary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
