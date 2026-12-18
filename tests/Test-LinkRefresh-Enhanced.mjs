import assert from 'node:assert/strict';
import { refreshPausedLink } from '../extension/lib/link-refresh.js';
import { identifyResource } from '../extension/lib/http-resume.js';

const oldUrl = 'https://origin-a.example/file.bin?ticket=old';
const mirrorUrl = 'https://mirror-b.example/file.bin?ticket=new';
const samePathNew = 'https://origin-a.example/file.bin?ticket=new';

function makeClient({
  status = 'paused',
  checksum = '',
  uris = [oldUrl],
  totalLength = 1000,
  completed = 100,
  lost = false
} = {}) {
  let links = [...uris];
  let calls = 0;
  return {
    get calls() { return calls; },
    get links() { return links; },
    async tellStatus() { return { status, completedLength: String(completed), totalLength: String(totalLength) }; },
    async getOption() { return { checksum }; },
    async getFiles() { return [{ index: '1', uris: links.map((uri) => ({ uri })) }]; },
    async changeUri(gid, index, del, add) {
      calls += 1;
      assert.equal(index, 1);
      assert.deepEqual(del, links);
      links = add;
      if (lost) throw new Error('reply lost');
      return [del.length, add.length];
    }
  };
}

function identity({ etag = '"v1"', lastModified = null, date = 'Mon, 01 Jan 2024 00:05:00 GMT', encoding = 'identity', totalLength = 1000, extra = {} } = {}) {
  const headers = {};
  if (etag !== null) headers.ETag = etag;
  if (lastModified) headers['Last-Modified'] = lastModified;
  if (date) headers.Date = date;
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  Object.assign(headers, extra);
  return identifyResource({ totalLength, headers });
}

function partialProbe(identityValue, { sampleSha256 = null } = {}) {
  return async () => ({
    ok: true,
    kind: 'partial-content',
    resumable: true,
    safeToAppend: true,
    identity: identityValue,
    sampleSha256
  });
}

async function expectRejectWithoutChange(fn, client, pattern = null) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /https?:\/\//i);
    assert.doesNotMatch(error.message, /ticket=/);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
  assert.equal(client.calls, 0);
  assert.equal(client.links[0], oldUrl);
}

const cases = [];
function scenario(name, fn) { cases.push({ name, fn }); }

scenario('cross-origin strong ETag + length alone cannot prove identity without SHA-256', async () => {
  const client = makeClient({ checksum: '' });
  const probed = [];
  const probe = async (url) => {
    probed.push(url);
    return { ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) };
  };
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /跨源|SHA-256/);
  assert.deepEqual(probed, [mirrorUrl, oldUrl]);
});

scenario('cross-origin strong ETag + length with trusted SHA-256 is checksum-guarded partial', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'a'.repeat(64) });
  const probed = [];
  const result = await refreshPausedLink(client, 'gid', mirrorUrl, {
    probe: async (url) => {
      probed.push(url);
      return { ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) };
    }
  });
  assert.deepEqual(result, { gid: 'gid', acknowledged: true });
  assert.equal(client.calls, 1);
  assert.deepEqual(probed, [mirrorUrl, oldUrl]);
  assert.equal(client.links[0], mirrorUrl);
});

scenario('cross-origin strong ETag collision with different length is still rejected', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'a'.repeat(64) });
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: '"v1"', totalLength: url === mirrorUrl ? 1001 : 1000 })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /长度/);
});

scenario('cross-origin changed strong ETag is rejected and original task remains intact', async () => {
  const client = makeClient();
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: url === mirrorUrl ? '"v2"' : '"v1"' })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /ETag/);
});

scenario('same path changed ETag is rejected when stored old identity is available', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'a'.repeat(64) });
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: url === samePathNew ? '"v2"' : '"v1"' })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', samePathNew, {
    probe,
    oldIdentity: identity({ etag: '"v1"' })
  }), client, /ETag/);
});

scenario('same-path checksum-gated query renewal probes only the replacement URL', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'a'.repeat(64) });
  const probed = [];
  const probe = async (url) => {
    probed.push(url);
    return { ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) };
  };
  const result = await refreshPausedLink(client, 'gid', samePathNew, { probe });
  assert.deepEqual(result, { gid: 'gid', acknowledged: true });
  assert.deepEqual(probed, [samePathNew]);
});

scenario('length change is rejected', async () => {
  const client = makeClient();
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: '"v1"', totalLength: url === mirrorUrl ? 1001 : 1000 })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /长度/);
});

scenario('weak ETag is insufficient for in-place resume', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'b'.repeat(64) });
  const probe = async () => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: 'W/"v1"' })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', samePathNew, { probe }), client, /弱 ETag|弱校验/);
});

scenario('strong Last-Modified match permits same-origin update without checksum but not cross-origin alone', async () => {
  const headersIdentity = identity({ etag: null, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', date: 'Mon, 01 Jan 2024 00:02:00 GMT' });
  const sameClient = makeClient({ checksum: '' });
  const result = await refreshPausedLink(sameClient, 'gid', samePathNew, {
    probe: partialProbe(headersIdentity)
  });
  assert.deepEqual(result, { gid: 'gid', acknowledged: true });
  assert.equal(sameClient.calls, 1);
  const crossClient = makeClient({ checksum: '' });
  await expectRejectWithoutChange(() => refreshPausedLink(crossClient, 'gid', mirrorUrl, {
    probe: partialProbe(headersIdentity)
  }), crossClient, /跨源|SHA-256/);
});

scenario('weak Last-Modified is rejected', async () => {
  const client = makeClient({ checksum: '' });
  const weak = identity({ etag: null, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT', date: 'Mon, 01 Jan 2024 00:00:30 GMT' });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe: partialProbe(weak) }), client, /弱校验/);
});

scenario('Content-Encoding change or encoded response is rejected safely', async () => {
  const client = makeClient();
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: '"v1"', encoding: url === mirrorUrl ? 'gzip' : 'identity' })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /Content-Encoding/);
  const client2 = makeClient();
  const encoded = identity({ etag: '"v1"', encoding: 'gzip' });
  await expectRejectWithoutChange(() => refreshPausedLink(client2, 'gid', mirrorUrl, { probe: partialProbe(encoded) }), client2, /Content-Encoding|压缩/);
});

scenario('200 replacement (Range ignored) is rejected without appending', async () => {
  const client = makeClient();
  const probe = async () => ({
    ok: true, kind: 'full-content', rangeIgnored: true, resumable: false, safeToAppend: false,
    identity: identity({ etag: '"v1"' })
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /200|Range/);
});

scenario('416 replacement and malformed headers are rejected', async () => {
  const client = makeClient();
  const probe416 = async () => ({ ok: false, kind: 'range-not-satisfiable', lengthChanged: true, resumable: false, safeToAppend: false });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe: probe416 }), client, /416|长度/);
  const client2 = makeClient();
  const probeBad = async () => ({ ok: false, kind: 'invalid-response', reason: 'range-start-mismatch' });
  await expectRejectWithoutChange(() => refreshPausedLink(client2, 'gid', mirrorUrl, { probe: probeBad }), client2, /响应头/);
});

scenario('probe transport failure falls back only for same-path checksum-gated update', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'c'.repeat(64) });
  const probe = async () => ({ ok: false, kind: 'probe-failed', reason: 'probe-unavailable' });
  const result = await refreshPausedLink(client, 'gid', samePathNew, { probe });
  assert.deepEqual(result, { gid: 'gid', acknowledged: true });
  assert.equal(client.calls, 1);

  const client2 = makeClient({ checksum: 'sha-256=' + 'c'.repeat(64) });
  await expectRejectWithoutChange(() => refreshPausedLink(client2, 'gid', mirrorUrl, { probe }), client2, /跨源|探测|链接/);
});

scenario('sample mismatch rejects even when strong ETags match', async () => {
  const client = makeClient();
  const probe = async (url) => ({
    ok: true, kind: 'partial-content', resumable: true, safeToAppend: true,
    identity: identity({ etag: '"v1"' }),
    sampleSha256: url === mirrorUrl ? 'b'.repeat(64) : 'a'.repeat(64)
  });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', mirrorUrl, { probe }), client, /抽样/);
});

scenario('stored oldIdentity validates same-origin update without probing old URL; cross-origin still needs SHA-256', async () => {
  const sameClient = makeClient({ checksum: '' });
  const probed = [];
  const result = await refreshPausedLink(sameClient, 'gid', samePathNew, {
    oldIdentity: identity({ etag: '"v1"' }),
    probe: async (url) => {
      probed.push(url);
      return { ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) };
    }
  });
  assert.deepEqual(result, { gid: 'gid', acknowledged: true });
  assert.deepEqual(probed, [samePathNew]);
  const crossClient = makeClient({ checksum: '' });
  await expectRejectWithoutChange(() => refreshPausedLink(crossClient, 'gid', mirrorUrl, {
    oldIdentity: identity({ etag: '"v1"' }),
    probe: async () => ({ ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) })
  }), crossClient, /跨源|SHA-256/);
});

scenario('post-changeUri verification failure rolls back to original URL and paused state', async () => {
  const checksum = 'sha-256=' + 'e'.repeat(64);
  let links = [oldUrl];
  let calls = 0;
  let mutated = false;
  const client = {
    get calls() { return calls; },
    get links() { return links; },
    async tellStatus() { return { status: 'paused', completedLength: mutated ? '50' : '100', totalLength: '1000' }; },
    async getOption() { return { checksum }; },
    async getFiles() { return [{ index: '1', uris: links.map((uri) => ({ uri })) }]; },
    async changeUri(gid, index, del, add) {
      calls += 1;
      assert.equal(index, 1);
      assert.deepEqual(del, links);
      links = add;
      if (calls === 1) {
        // Simulate the mutation succeeding while the post-check sees inconsistent progress.
        mutated = true;
      } else {
        mutated = false;
      }
      return [del.length, add.length];
    }
  };
  const probe = async () => ({ ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) });
  await assert.rejects(
    () => refreshPausedLink(client, 'gid', samePathNew, { probe }),
    (error) => {
      assert.match(error.message, /恢复原链接/);
      assert.doesNotMatch(error.message, /https?:\/\//i);
      return true;
    }
  );
  assert.equal(calls, 2);
  assert.equal(links[0], oldUrl);
});

scenario('same path without checksum and expired old URL rejects', async () => {
  const client = makeClient({ checksum: '' });
  const probe = async (url) => {
    if (url === samePathNew) {
      return { ok: true, kind: 'partial-content', resumable: true, safeToAppend: true, identity: identity({ etag: '"v1"' }) };
    }
    return { ok: false, kind: 'invalid-response', status: 403, reason: 'unexpected-status' };
  };
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', samePathNew, { probe }), client, /SHA-256/);
});

scenario('existing query-only guard still rejects identical URL and active task', async () => {
  const client = makeClient({ checksum: 'sha-256=' + 'd'.repeat(64) });
  await expectRejectWithoutChange(() => refreshPausedLink(client, 'gid', oldUrl), client, /相同/);
  const active = makeClient({ status: 'active', checksum: 'sha-256=' + 'd'.repeat(64) });
  await expectRejectWithoutChange(() => refreshPausedLink(active, 'gid', samePathNew), active, /暂停/);
});

let passed = 0;
let failed = 0;
for (const { name, fn } of cases) {
  try {
    await fn();
    passed += 1;
    console.log('[PASS] ' + name);
  } catch (error) {
    failed += 1;
    console.log('[FAIL] ' + name + ' - ' + error.message);
  }
}
console.log('');
console.log(`Summary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
