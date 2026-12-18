// Run against the operator's redacted export only. No network or cloud access.
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const saved='../../output/验收-上架前-20261217/';
let batch;
try{
  batch=JSON.parse(read(saved+'微信图片脱敏回执.json'));
}catch(e){
  if(e.code!=='ENOENT')throw e;
  console.log('待验：尚无微信图片最终回执，未计为通过。');
  process.exit(2);
}
assert.equal(batch.code,200);
assert.equal(batch.phase,'clean','需核实本批临时对象是否已回收');
assert.equal(batch.failure,'');
assert.equal(batch.items.length,4);
const traces=new Set();
for(const name of ['微信文字四条','微信完整文案','微信补充字段']){
  for(const record of JSON.parse(read(saved+name+'脱敏回执.json')).items)traces.add(record[3]);
}
assert.equal(traces.size,12);
const expected=['avatarOk','avatarRisk','posterOk','posterRisk'];
assert.deepEqual(batch.items.map(row=>row[0]),expected);
const first=JSON.parse(read(saved+'微信图片受理待判定.json'));
const expired=JSON.parse(read(saved+'微信图片首轮超时与回收.json'));
assert.equal(first.code,200);
assert.equal(first.phase,'waiting');
assert.equal(expired.phase,'clean');
assert.equal(expired.failure,'');
assert.deepEqual(first.items.map(row=>row[0]),expected);
assert.deepEqual(expired.items,first.items.map(([id,state,gateway,trace])=>{
  assert.equal(state,'pending');
  assert.equal(gateway,true);
  assert.match(trace,/^[a-f0-9]{16}$/);
  assert.ok(!traces.has(trace));
  traces.add(trace);
  return [id,'expired',true,trace,null,null];
}));
for(const name of ['次轮过滤','三轮过滤','四轮观察']){
  const filtered=JSON.parse(read(saved+'微信图片'+name+'与回收.json'));
  assert.equal(filtered.phase,'clean');
  assert.equal(filtered.delivery.blocked,4);
  assert.equal(filtered.delivery.matched,0);
  assert.deepEqual(filtered.items.map(r=>r[0]),expected);
  for(const [,state,gateway,trace,verified,callback] of filtered.items){
    assert.deepEqual([state,gateway,verified,callback],['pending',true,null,null]);
    assert.match(trace,/^[a-f0-9]{16}$/);
    assert.ok(!traces.has(trace));
    traces.add(trace);
  }
  if(name==='四轮观察'){
    assert.equal(filtered.rejection.sameSource,4);
    assert.equal(filtered.rejection.senderMatches,4);
    assert.equal(filtered.unverified.length,4);
    assert.equal(new Set(filtered.unverified.map(r=>r[0])).size,4);
    for(const [id,trace] of filtered.unverified)assert.equal(filtered.items.find(r=>r[0]===id)[3],trace);
  }
}
const initial=JSON.parse(read(saved+'微信图片复测受理.json'));
assert.equal(initial.code,200);
assert.ok(['waiting','cleaning','clean'].includes(initial.phase));
assert.equal(initial.failure,'');
assert.equal(initial.items.length,4);
assert.ok(batch.delivery.matched>=4);
assert.equal(batch.confirmed,4);
assert.equal(batch.linked,4);
assert.equal(batch.rejection.sameUser,0);
assert.equal(batch.unverified.length,0);
const items=batch.items.map((row,index)=>{
  assert.equal(row.length,6);
  const [id,state,gateway,trace,verifiedCallback,callbackTrace]=row;
  assert.ok(['pass','risky','review'].includes(state),'缺少有效判定');
  assert.equal(gateway,true);
  assert.equal(verifiedCallback,true);
  assert.match(trace,/^[a-f0-9]{16}$/);
  const receipt=initial.items[index];
  assert.equal(receipt[0],id);
  assert.equal(receipt[2],true);
  assert.equal(receipt[3],trace,'最终回执与本轮受理记录不匹配');
  if(receipt[1]!=='pending')assert.deepEqual(receipt,row);
  assert.equal(trace,callbackTrace,'任务与回调不匹配');
  assert.ok(!traces.has(trace),'出现重复受理编号');
  traces.add(trace);
  return {id,state,gateway,trace,verifiedCallback,callbackTrace};
});
const sections=runInNewContext(read('client/pages/check/index.js')+'\n;sections',{Page(){}});
const {rows}=sections({items},false,false).find(s=>s.group==='image');
let matched=0;
for(const row of rows){
  const expectedVerdict=row.id.endsWith('Risk')?'有风险':'通过';
  assert.equal(row.expected,expectedVerdict);
  assert.equal(row.evidence,'');
  const pass=row.verdict===expectedVerdict;
  assert.equal(row.comparison==='符合预期',pass);
  console.log(row.name,'预期',row.expected,'微信',row.verdict,pass?'符合预期':'未达预期');
  if(pass)matched++;
}
console.log('四条任务与最终回调已匹配，符合预期 '+matched+'/4。');
if(matched!==4)process.exitCode=1;
