import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { refreshPausedLink } from '../extension/lib/link-refresh.js';

const source = process.env.FD_ARIA2_BIN || path.join(process.env.LOCALAPPDATA || '', 'FastDownload', 'bin', 'aria2c.exe');
assert.ok(fs.existsSync(source), 'aria2 binary not found');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-link-refresh-'));
const secret = crypto.randomBytes(32).toString('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = body => crypto.createHash('sha256').update(body).digest('hex');
const MiB = 1024 * 1024;
const fixture = key => crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, key), Buffer.alloc(16, 1)).update(Buffer.alloc(8 * MiB));
const A = fixture(17), B = fixture(29);
const cases = new Map();
let child, server, rpcPort;
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function rpc(method, params = []) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 'integrity-test', method, params: ['token:' + secret, ...params] });
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: rpcPort, path: '/jsonrpc', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 2000 }, res => {
      let text = '';
      res.on('data', data => text += data);
      res.on('end', () => { try { const parsed = JSON.parse(text); if (parsed.error) reject(Error(parsed.error.message)); else resolve(parsed.result); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(Error('RPC timeout'))); req.end(payload);
  });
}
function serve(req, res) {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  const name = parsed.pathname.slice(1);
  const scenario = cases.get(name);
  if (!scenario) { res.writeHead(404).end(); return; }
  let start = 0, end = A.length - 1, status = 200;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) { res.writeHead(416, { 'Content-Range': 'bytes */' + A.length }).end(); return; }
    start = Number(match[1]); end = match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + A.length }).end(); return; }
    status = 206;
  }
  const renewed = parsed.searchParams.get('ticket') === 'new';
  if (scenario.expired && !renewed) { scenario.denied = (scenario.denied || 0) + 1; res.writeHead(403).end(); return; }
  const changed = (scenario.mutate && start > 0) || (scenario.newVersion && renewed);
  const body = changed ? B : A;
  const etag = changed ? '"version-b"' : '"version-a"';
  scenario.requests.push({ method: req.method, renewed, start, end, etag, ifRange: req.headers['if-range'] || null, ifMatch: req.headers['if-match'] || null });
  // Honor strong conditions if supplied: never silently ignore them.
  if (req.headers['if-match'] && req.headers['if-match'] !== etag) { res.writeHead(412).end(); return; }
  if (range && req.headers['if-range'] && req.headers['if-range'] !== etag) { start = 0; end = body.length - 1; status = 200; }
  const headers = { 'Content-Type': 'application/octet-stream', 'ETag': etag,
    'Last-Modified': changed ? 'Tue, 02 Jan 2024 00:00:00 GMT' : 'Mon, 01 Jan 2024 00:00:00 GMT',
    'Cache-Control': 'no-store', 'Accept-Ranges': scenario.chunked ? 'none' : 'bytes' };
  if (!scenario.chunked) headers['Content-Length'] = end - start + 1;
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + body.length;
  res.writeHead(status, headers); res.flushHeaders();
  if (req.method === 'HEAD') { res.end(); return; }
  let offset = start;
  const tick = () => {
    if (res.destroyed || res.writableEnded) return;
    if (offset > end) { res.end(); return; }
    const next = Math.min(end + 1, offset + 32768);
    const ok = res.write(body.subarray(offset, next)); offset = next;
    if (ok) setTimeout(tick, 15); else res.once('drain', () => setTimeout(tick, 15));
  };
  tick();
}
async function run(name, extra = {}, config = {}) {
  const scenario = { requests: [], ...config };
  cases.set(name, scenario);
  const url = 'http://127.0.0.1:' + server.address().port + '/' + name;
  const gid = await rpc('aria2.addUri', [[url], { out: name + '.bin', split: '2', 'max-connection-per-server': '2', ...extra }]);
  const result = await until(async () => {
    const task = await rpc('aria2.tellStatus', [gid, ['status','totalLength','completedLength','errorCode','connections']]);
    return ['complete', 'error', 'removed'].includes(task.status) ? task : null;
  }, name);
  const file = path.join(root, name + '.bin');
  const data = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  const digest = sha(data);
  const versions = [...new Set(scenario.requests.filter(r => r.method === 'GET').map(r => r.etag))];
  const conditions = scenario.requests.filter(r => r.ifRange || r.ifMatch).length;
  console.log(JSON.stringify({ name, status: result.status, errorCode: result.errorCode || null,
    total: result.totalLength, completed: result.completedLength, bytes: data.length,
    versions, conditionalRequests: conditions, shaA: digest === sha(A), shaB: digest === sha(B) }));
  return { result, data, digest, versions, conditions };
}
try {
  server = http.createServer(serve); await listen(server);
  const probe = net.createServer(); rpcPort = await listen(probe); await new Promise(resolve => probe.close(resolve));
  const bin = path.join(root, 'aria2c.exe'); fs.copyFileSync(source, bin);
  child = spawn(bin, ['--no-conf','--enable-rpc=true','--rpc-listen-all=false','--rpc-listen-port='+rpcPort,'--rpc-secret='+secret,
    '--dir='+root,'--file-allocation=none','--allow-overwrite=false','--auto-file-renaming=false','--max-tries=2',
    '--min-split-size=1M','--piece-length=1M','--disable-ipv6=true','--enable-dht=false','--enable-dht6=false',
    '--summary-interval=0','--console-log-level=warn','--no-proxy=127.0.0.1,localhost'], { stdio: 'ignore', windowsHide: true });
  await until(async () => { try { return await rpc('aria2.getVersion'); } catch { return false; } }, 'RPC startup');
  const conditional = await run('changed-if-match', { header: 'If-Match: "version-a"' }, { mutate: true });
  assert.ok(conditional.conditions > 0);
  assert.equal(conditional.versions.length, 2);
  if (conditional.result.status === 'complete') assert.equal(conditional.digest, sha(A), 'must not report mixed file complete');
  console.log('PASS If-Match: changed segment rejected or safely downgraded');

  async function refreshCase(name, newVersion) {
    const scenario = { requests: [], newVersion };
    cases.set(name, scenario);
    const base = 'http://127.0.0.1:' + server.address().port + '/' + name;
    const oldUrl = base + '?ticket=old', newUrl = base + '?ticket=new';
    const gid = await rpc('aria2.addUri', [[oldUrl], { out: name + '.bin', split: '1',
      'max-connection-per-server': '1', checksum: 'sha-256=' + sha(A) }]);
    await until(async () => {
      const t = await rpc('aria2.tellStatus',[gid]); return t.status === 'active' && Number(t.completedLength) >= MiB ? t : null;
    }, 'partial download');
    await rpc('aria2.pause',[gid]);
    const before = await until(async () => {
      const t = await rpc('aria2.tellStatus',[gid]); return t.status === 'paused' ? t : null;
    }, 'paused');
    scenario.expired = true;
    const files = await rpc('aria2.getFiles',[gid]);
    const oldUris = files[0].uris.map(u => u.uri);
    assert.ok(oldUris.length && oldUris.every(u => u === oldUrl));
    const client = {
      tellStatus: id => rpc('aria2.tellStatus', [id]),
      getOption: id => rpc('aria2.getOption', [id]),
      getFiles: id => rpc('aria2.getFiles', [id]),
      changeUri: (...args) => rpc('aria2.changeUri', args)
    };
    const changed = await refreshPausedLink(client, gid, newUrl);
    const after = await rpc('aria2.tellStatus',[gid]);
    const opts = await rpc('aria2.getOption',[gid]);
    const afterUris = (await rpc('aria2.getFiles',[gid]))[0].uris;
    console.log(JSON.stringify({name, changeResult:changed, beforeBytes:before.completedLength,
      afterBytes:after.completedLength, afterStatus:after.status, oldUriCount:afterUris.filter(u=>u.uri===oldUrl).length,
      newUriCount:afterUris.filter(u=>u.uri===newUrl).length, checksumPreserved:opts.checksum==='sha-256='+sha(A)}));
    assert.equal(after.status,'paused');
    assert.ok(Number(after.completedLength) >= Number(before.completedLength), 'pause buffer may settle, but existing progress must not reset');
    assert.ok(afterUris.length && afterUris.every(u=>u.uri===newUrl),'must remove old URLs');
    assert.equal(opts.checksum,'sha-256='+sha(A));
    await rpc('aria2.unpause',[gid]);
    const done=await until(async()=>{const t=await rpc('aria2.tellStatus',[gid]);return ['complete','error','removed'].includes(t.status)?t:null;},name);
    const resumed=scenario.requests.filter(r=>r.renewed && r.method==='GET' && r.start>0);
    assert.ok(resumed.length,'new URL must resume a nonzero range');
    assert.equal(scenario.denied||0,0,'must not retry expired URL');
    const digest=sha(fs.readFileSync(path.join(root,name+'.bin')));
    console.log(JSON.stringify({name, status:done.status,errorCode:done.errorCode, resumeOffset:resumed[0].start, shaA:digest===sha(A)}));
    if(newVersion){assert.equal(done.status,'error');assert.equal(done.errorCode,'32');}
    else {assert.equal(done.status,'complete');assert.equal(digest,sha(A));}
  }
  await refreshCase('refresh-same',false);
  await refreshCase('refresh-changed',true);
  const expired={requests:[],expired:true};cases.set('expired',expired);
  const oldUrl='http://127.0.0.1:'+server.address().port+'/expired?ticket=old';
  const newUrl='http://127.0.0.1:'+server.address().port+'/expired?ticket=new';
  const stoppedGid=await rpc('aria2.addUri',[[oldUrl],{out:'expired.bin'}]);
  await until(async()=>{const t=await rpc('aria2.tellStatus',[stoppedGid]);return t.status==='error'?t:null;},'expired terminal error');
  await assert.rejects(()=>rpc('aria2.changeUri',[stoppedGid,1,[oldUrl],[newUrl]]));
  console.log('PASS stopped error task cannot changeUri in-place');
  console.log('Summary: 4 verified cases');
} finally {
  if (child) {
    try { await rpc('aria2.shutdown'); } catch {}
    await sleep(300);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await until(() => child.exitCode !== null || child.signalCode !== null, 'isolated aria2 exit', 5000);
  }
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('CLEANUP=' + !fs.existsSync(root));
}
