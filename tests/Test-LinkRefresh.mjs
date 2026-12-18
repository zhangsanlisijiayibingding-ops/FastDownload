import assert from 'node:assert/strict';
import { refreshPausedLink } from '../extension/lib/link-refresh.js';

const old = 'https://example.com/file.zip?ticket=old';
const renewed = 'https://example.com/file.zip?ticket=new';
function fake({status='paused', checksum='sha-256='+'a'.repeat(64), uris=[old,old], lost=false, partial=false}={}) {
  let links = uris;
  let calls = 0;
  return {
    get calls(){return calls;},
    async tellStatus(){return {status,completedLength:'1048576'};},
    async getOption(){return {checksum};},
    async getFiles(){return [{index:'1',uris:links.map(uri=>({uri}))}];},
    async changeUri(gid,index,del,add) {
      calls++;
      assert.equal(index,1);
      assert.deepEqual(del,links);
      links=partial?[]:add;
      if(lost)throw Error('reply lost');
      return [del.length,add.length];
    }
  };
}
let client=fake();
assert.deepEqual(await refreshPausedLink(client,'gid',renewed),{gid:'gid',acknowledged:true});
assert.equal(client.calls,1);
client=fake({lost:true});
assert.deepEqual(await refreshPausedLink(client,'gid',renewed),{gid:'gid',acknowledged:false});
assert.equal(client.calls,1);
for(const [config,url] of [
 [{status:'active'},renewed],
 [{status:'error'},renewed],
 [{checksum:''},renewed],
 [{uris:[old,'https://other.example/file.zip']},renewed],
 [{},'https://other.example/file.zip?ticket=new'],
 [{},'http://example.com/file.zip?ticket=new'],
 [{},'https://example.com/other.zip?ticket=new'],
 [{},'https://user:pass@example.com/file.zip?ticket=new'],
 [{},renewed+'#fragment'],
 [{},old],
 [{},'file:///test'],
 [{},'https://example.com/file.zip?ticket=bad\nnew']
]) {
 client=fake(config);
 await assert.rejects(()=>refreshPausedLink(client,'gid',url));
 assert.equal(client.calls,0);
}
client=fake({partial:true});
await assert.rejects(()=>refreshPausedLink(client,'gid',renewed));
assert.equal(client.calls,1);
console.log('Link refresh guards: 15 scenarios passed, including lost acknowledgement and partial failure');
