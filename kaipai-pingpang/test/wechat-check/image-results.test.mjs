import test from 'node:test';
import assert from 'node:assert/strict';
import { imageBatch } from './image-results.mjs';

const ack = trace_id => ({errcode:0,trace_id});
const event = (id,suggest='pass') => ({
  ...ack(id), MsgType:'event', Event:'wxa_media_check', appid:'wxbeb5aa45e6b25ae6',
  version:2, result:{suggest}
});

test('四张合成图仅收到受理编号时均为待审，乱序事件只更新对应任务',()=>{
  const batch = imageBatch();
  const ids = ['avatarOk','avatarRisk','posterOk','posterRisk'];
  ids.forEach((id,i)=>{
    assert.ok(batch.begin(id,ack('s'+i)));
    assert.deepEqual(batch.status(id),{state:'pending'});
  });
  for (const i of [3,1,2,0]) batch.acceptEvent(event('s'+i,i%2?'risky':'pass'));
  assert.deepEqual(ids.map(id=>batch.status(id).state),['pass','risky','pass','risky']);
});

test('其他小程序、其他消息、错误版本、未知编号均不改变结果',()=>{
  const batch = imageBatch();
  batch.begin('posterOk',ack('s1'));
  for (const change of [{appid:'other'}, {MsgType:'text'}, {version:1}, {Event:'other'}, {trace_id:'s2'}]) {
    assert.equal(batch.acceptEvent({...event('s1'),...change}),false);
    assert.equal(batch.status('posterOk').state,'pending');
  }
});

test('下载失败、异常回包、需复核、受理失败均不能变成通过',()=>{
  for(const change of [{errcode:-1008},{errcode:undefined},{result:{}},{result:{suggest:'review'}}]){
    const batch = imageBatch();
    batch.begin('avatarOk',ack('s1'));
    batch.acceptEvent({...event('s1'),...change});
    assert.equal(batch.status('avatarOk').state,change.result?.suggest==='review'?'review':'error');
    assert.equal(batch.begin('posterOk',{errcode:0}),false);
    assert.equal(batch.status('posterOk').state,'error');
  }
});

test('相同推送可重复，矛盾结论或受理编号冲突不能覆盖为通过',()=>{
  const batch = imageBatch();
  batch.begin('avatarRisk',ack('s1'));
  for(let i=0;i<2;i++) batch.acceptEvent(event('s1','risky'));
  assert.equal(batch.status('avatarRisk').state,'risky');
  batch.acceptEvent(event('s1'));
  assert.equal(batch.status('avatarRisk').state,'conflict');
  batch.begin('avatarOk',ack('s2'));
  batch.begin('posterOk',ack('s2'));
  assert.equal(batch.acceptEvent(event('s2')),false);
  for(const id of ['avatarOk','posterOk']) assert.equal(batch.status(id).state,'conflict');
});

test('模拟等待满 30 分钟仍未收到结果，迟到的推送不得放行',()=>{
  let time=0;
  const batch=imageBatch(()=>time);
  batch.begin('posterRisk',ack('s1'));
  time=30*60*1000-1;
  assert.equal(batch.status('posterRisk').state,'pending');
  time++;
  assert.equal(batch.acceptEvent(event('s1')),false);
  assert.equal(batch.status('posterRisk').state,'expired');
});
