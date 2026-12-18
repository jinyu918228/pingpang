// Standalone audit. A genuine receipt and a correct decision are separate checks.
// All three batches are archived, no calls to WeChat or the business service.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
const groups=[
  ['text','微信文字四条脱敏回执.json'],
  ['combined','微信完整文案脱敏回执.json'],
  ['fields','微信补充字段脱敏回执.json']
];
const traces=new Set(),items=[],batches=new Map();
for(const [group,file] of groups){
  const receipt=JSON.parse(read('../../output/验收-上架前-20261217/'+file));
  assert.equal(receipt.code,200);
  assert.equal(receipt.imageEnabled,false);
  assert.equal(receipt.items.length,4);
  const ids=[];
  for(const entry of receipt.items){
    assert.equal(entry.length,4);
    const [id,state,gateway,trace]=entry;
    assert.ok(['pass','review','risky'].includes(state));
    assert.equal(gateway,true);
    assert.match(trace,/^[a-f0-9]{16}$/);
    assert.ok(!traces.has(trace),'跨批回执重复，单独核对');
    traces.add(trace);
    ids.push(id);
    items.push({id,state,gateway,trace});
  }
  batches.set(group,ids);
}
const {samples,sections}=runInNewContext(read('client/pages/check/index.js')+'\n;({samples,sections})',{Page(){}});
const panels=sections({items},true,true);
let unexpected=0;
const names=new Set();
for(const [group] of groups){
  const panel=panels.find(s=>s.group===group);
  const samplesForGroup=samples.find(s=>s.group===group).items;
  assert.deepEqual(batches.get(group).slice().sort(),Array.from(samplesForGroup,x=>x[0]).sort());
  for(const [id,kind,name,expected] of samplesForGroup){
    const entry=items.find(x=>x.id===id);
    const row=panel.rows.find(r=>r.id===id);
    const correct=entry.state===expected;
    assert.equal(row.comparison,correct?'符合预期':entry.state==='review'?'':'与预期不符');
    if(!correct){unexpected++; names.add(name);}
    console.log(panel.label,kind,id,'预期',expected,'微信',entry.state,correct?'符合预期':'未达预期');
  }
}
console.log('12 条真实回执，网关标志全部有效，独立摘要 '+traces.size+' 个。');
console.log('符合预期 '+(items.length-unexpected)+' 条，未达预期 '+unexpected+' 条，涉及 '+names.size+' 个不同样本。');
if(unexpected)process.exitCode=1;
