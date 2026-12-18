import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {mediaHandler} from './server/media-server.mjs';

const envId='qtwtest-d0g01s0jma94e8225',appid='wxbeb5aa45e6b25ae6';
const ids=['avatarOk','avatarRisk','posterOk','posterRisk'];
const link='https://7174-qtwtest-d0g01s0jma94e8225-1562389489.cos.ap-shanghai.myqcloud.com/qt-check-20261217-6cdd2f34/';
const auth={'x-wx-appid':appid,'x-wx-openid':'test_account_not_real','x-qt-trial':'test-proof','x-wx-source':'test'};
const path='/media-'+'f'.repeat(24),input={group:'image'};
const event=(index,suggest='pass')=>({MsgType:'event',Event:'wxa_media_check',appid,version:2,
  trace_id:'test-task-'+index,errcode:0,result:{suggest},unknown:'not-for-display'});

function create(options={}) {
  let time=1, staged=0, cleaned=0;
  const calls=[];
  const config={path,proof:createHash('sha256').update('test-proof').digest('hex'),until:4000000};
  const handler=mediaHandler({now:()=>time,envId:options.environment||envId,config,store:{
    async precheck(){if(options.noAccess)throw Error('not-for-display');return true},
    async stage() {
      staged++;
      return Object.fromEntries(ids.map(id=>[id,(options.origin||link)+id+'.jpg?sign=not-for-display']));
    },
    async cleanup(){cleaned++;return !(options.retry&&cleaned===1)}
  },async fetchImpl(url,opts){
    const i=calls.length;
    calls.push({url,opts});
    if(options.early)await send(path,event(i),{});
    return Response.json({errcode:0,trace_id:'test-task-'+(options.duplicate?1:i)},
      {headers:options.noGateway?{}:{'x-openapi-seqid':'ok'}});
  }});
  async function send(url,body=input,headers=auth) {
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
      method:url==='/status'?'GET':'POST',headers,url});
    const res={writeHead(code){this.code=code;return this},end(s){this.body=s}};
    await handler(req,res);
    assert.doesNotMatch(res.body,/test-task-|not-for-display|test_account|test-proof|myqcloud|media-/);
    return {code:res.code,...(res.body==='success'?{reply:res.body}:JSON.parse(res.body))};
  }
  return {send,calls,push:e=>send(path,e,{}),stats:()=>[staged,calls.length,cleaned],
    advance:ms=>{time+=ms},status:async()=>{await tick();return send('/status')}};
}

test('接收消息前可只读核对临时权限，拒绝时不外泄细节，不上传图片',async()=>{
  for(const noAccess of [false,true]){
    const c=create({noAccess});
    assert.equal((await c.send('/precheck')).ready,!noAccess);
    assert.deepEqual(c.stats(),[0,0,0]);
  }
});

test('图片组拒绝非测试环境、未知访客、非持有人、过期确认和自选链接',async()=>{
  assert.equal((await create({environment:'other'}).send('/run')).code,403);
  const c=create();
  for(const h of [{},{'x-wx-openid':''},{'x-wx-appid':'other'},{'x-qt-trial':''},{'x-wx-from-appid':'other'}])
    assert.equal((await c.send('/run',input,Object.keys(h).length?{...auth,...h}:{})).code,403);
  for(const body of [{...input,media_url:'external'},{group:'text'},null])assert.equal((await c.send('/run',body)).code,400);
  c.advance(2400000);
  assert.equal((await c.send('/run')).code,403);
  assert.deepEqual(c.stats(),[0,0,0]);
});

test('图片仅送四张指定图，重复点击只送一次，受理后均为待审，回调完成清理',async()=>{
  const c=create();
  assert.equal((await c.push({action:'CheckContainerPath'})).reply,'success');
  assert.equal((await c.push({MsgType:'text'})).reply,'success');
  assert.deepEqual(c.stats(),[0,0,0]);
  await Promise.all([c.send('/run'),c.send('/run')]);
  const status=await c.status();
  assert.deepEqual(c.stats(),[1,4,0]);
  assert.deepEqual(status.items.map(i=>i.state),ids.map(()=>'pending'));
  assert.equal((await c.send('/status',{}, {...auth,'x-wx-openid':'another_test_visitor'})).code,403);
  for(const [i,{url,opts}] of c.calls.entries()){
    assert.equal(url,'http://api.weixin.qq.com/wxa/media_check_async');
    assert.equal(opts.redirect,'error');
    assert.deepEqual(JSON.parse(opts.body),{version:2,scene:i<2?1:3,openid:auth['x-wx-openid'],
      media_type:2,media_url:link+ids[i]+'.jpg?sign=not-for-display'});
  }
  await c.send(path,event(0));
  await c.push({...event(1),appid:'other'});
  assert.ok((await c.status()).items.every(i=>i.state==='pending'&&!i.verifiedCallback));
  for(const i of [3,2,0,1])await c.push(event(i,i%2?'risky':'pass'));
  const result=await c.status();
  assert.equal(result.phase,'clean');
  assert.deepEqual(result.items.map(i=>i.state),['pass','risky','pass','risky']);
  assert.ok(result.items.every(i=>i.verifiedCallback&&i.gateway&&i.trace===i.callbackTrace));
  await c.send('/run');
  await c.send('/cleanup');
  assert.deepEqual(c.stats(),[1,4,1]);
  await c.push(event(3,'pass'));
  assert.equal((await c.status()).items[3].state,'conflict');
});

test('同应用推送可携带来源应用字段，拒绝普通用户和其他应用，仅向持有人显示计数',async()=>{
  const c=create();
  await c.send('/run');
  await c.status();
  const source={'x-wx-from-appid':appid,'x-wx-appid':appid,'x-wx-source':'test'};
  for(const h of [{'x-wx-openid':'user'},{'x-wx-from-openid':'user'},
                  {'x-wx-from-appid':'other'},{'x-wx-appid':'other'}]){
    assert.deepEqual(await c.send(path,event(0),{...source,...h}),{code:200,reply:'success'});
  }
  await c.push({action:'CheckContainerPath'});
  await c.push({...event(0),appid:'other'});
  await c.push({...event(0),version:'2'});
  await c.push(event(4));
  assert.ok((await c.status()).items.every(i=>i.state==='pending'));
  assert.deepEqual(await c.send('/status',{},{}),{code:403});
  assert.equal((await c.send(path+'/other',event(0),source)).code,403);
  for(const i of [2,0,1,3])await c.send(path+(i?'':'?test=not-for-display'),event(i,i%2?'risky':'pass'),source);
  const result=await c.status();
  assert.deepEqual(result.items.map(i=>i.state),['pass','risky','pass','risky']);
  assert.deepEqual(result.delivery,{received:12,blocked:4,invalid:2,other:1,unmatched:1,matched:4,downloadFailed:0,
    sameApp:7,caller:2,wrongRoute:1,withQuery:1,badJson:0});
  assert.equal(result.phase,'clean');
});

test('允许带平台身份的独立来源回调，普通调用、缺来源、缺信封或重放其他任务均无效',async()=>{
  const c=create();
  await c.send('/run');
  await c.status();
  const gateway={'x-wx-appid':appid,'x-wx-openid':'platform-not-for-display','x-wx-source':'platform'};
  const envelope=i=>({...event(i,i%2?'risky':'pass'),FromUserName:'platform-not-for-display',ToUserName:'test-app',CreateTime:2});
  for(const extra of [{'x-wx-source':''},{'x-wx-source':'test'},{'x-wx-openid':auth['x-wx-openid']},
                      {'x-qt-trial':'test-proof'},{'x-wx-from-appid':'other'}])
    await c.send(path,envelope(0),{...gateway,...extra});
  await c.send(path,event(0),gateway);
  await c.send(path,envelope(4),gateway);
  assert.ok((await c.status()).items.every(i=>i.state==='pending'));
  for(const i of [0,1,2,3])await c.send(path,envelope(i),gateway);
  const result=await c.status();
  assert.equal(result.phase,'clean');
  assert.equal(result.delivery.matched,4);
  assert.deepEqual(result.items.map(i=>i.state),['pass','risky','pass','risky']);
});

test('来源未核实只计观察，完整编号匹配也不通过，超时及清理后不能改写观察结果',async()=>{
  const c=create();
  await c.send('/run');await c.status();
  const h={'x-wx-openid':auth['x-wx-openid']};
  await c.send(path,event(0),auth);
  await c.send(path,event(0),{...h,'x-wx-appid':'wrong'});
  await c.send(path,event(4),h);
  assert.deepEqual((await c.status()).unverified,[]);
  for(const i of [2,0,1,3,2])await c.send(path,event(i),h);
  const status=await c.status();
  assert.equal(status.phase,'waiting');
  assert.equal(status.delivery.matched,0);
  assert.ok(status.items.every(t=>t.state==='pending'&&!t.verifiedCallback&&!t.callbackTrace));
  assert.equal(status.unverified.length,4);
  for(const o of status.unverified)assert.equal(o.trace,status.items.find(i=>i.id===o.id).trace);
  await c.send(path,event(2,'risky'),h);
  assert.equal((await c.status()).unverified[0].seen,'conflict');
  await c.push(event(2,'risky'));
  assert.equal((await c.status()).items[2].state,'risky');
  c.advance(1800001);
  await c.send(path,event(0,'risky'),h);
  assert.equal((await c.status()).unverified[1].seen,'pass');
  await c.send('/cleanup');
  assert.deepEqual(c.stats(),[1,4,1]);
});

test('同源推送仅在四个服务端原始任务、同一收发方、身份和时间窗都匹配后才采信',async()=>{
  for(const scenario of ['ok','sender','owner','recipient','foreign','trace','stale','conflict','claimed']){
    const c=create();
    await c.send('/run');await c.status();
    const push=async(i,overrides={})=>{
      const sender=scenario==='owner'?auth['x-wx-openid']:scenario==='sender'&&i===3?'another-platform':'platform';
      const body={...event(i,i%2?'risky':'pass'),FromUserName:scenario==='claimed'?'claimed':sender,
        ToUserName:scenario==='recipient'&&i===3?'wrong':'recipient',CreateTime:scenario==='stale'?-999:0,...overrides};
      if(scenario==='trace'&&i===3)body.trace_id='unrelated';
      if(scenario==='foreign')body.appid='wrong';
      return c.send(path,body,{'x-wx-appid':appid,'x-wx-openid':sender,'x-wx-source':'test'});
    };
    for(const i of [2,1,0,0])await push(i);
    if(scenario==='conflict')await push(0,{result:{suggest:'risky'}});
    assert.ok((await c.status()).items.every(i=>i.state==='pending'&&!i.verifiedCallback));
    await push(3);
    const status=await c.status();
    assert.equal(status.confirmed,scenario==='ok'?4:0);
    if(scenario==='ok'){
      assert.deepEqual(status.items.map(i=>i.state),['pass','risky','pass','risky']);
      assert.ok(status.items.every(i=>i.verifiedCallback&&i.cohort&&i.trace===i.callbackTrace));
      assert.equal(status.phase,'clean');
    }else{
      assert.ok(status.items.every(i=>i.state==='pending'&&!i.verifiedCallback));
      await c.send('/cleanup');
    }
  }
});

test('下载失败能与消息未抵达区分，错误不计通过，诊断不记录原始消息',async()=>{
  const c=create();
  await c.send('/run');
  await c.status();
  await c.push({...event(1),errcode:-1008,errmsg:'not-for-display'});
  const result=await c.status();
  assert.deepEqual(result.items.map(i=>i.state),['pending','error','pending','pending']);
  assert.equal(result.delivery.downloadFailed,1);
  assert.equal(result.delivery.matched,1);
  assert.equal(result.phase,'waiting');
  await c.send('/cleanup');
});

test('提前返回的图片结论须匹配真实受理摘要，缺网关或重复编号不得误放',async()=>{
  for(const [flags,state] of [[{},'pass'],[{noGateway:true},'error'],[{duplicate:true},'conflict']]){
    const c=create({early:true,...flags});
    await c.send('/run');
    const data=await c.status();
    assert.deepEqual(data.items.map(i=>i.state),ids.map(()=>state));
    assert.equal(data.phase,'clean');
  }
});

test('地址错误整组不发送，清理失败如实报告并可重试',async()=>{
  const c=create({origin:'https://example.invalid/',retry:true});
  await c.send('/run');
  const result=await c.status();
  assert.equal(result.failure,'link');
  assert.equal(result.phase,'cleanupFailed');
  assert.equal((await c.send('/cleanup')).phase,'clean');
  assert.deepEqual(c.stats(),[1,0,2]);
});

test('未收到回调时过期保持未通过，可主动回收，实例重启也能主动清理',async()=>{
  const c=create();
  await c.send('/run');
  await c.status();
  c.advance(1800001);
  await c.push(event(1));
  assert.ok((await c.status()).items.every(i=>i.state==='expired'));
  await c.send('/cleanup');
  assert.deepEqual(c.stats(),[1,4,1]);
  const restarted=create();
  await restarted.send('/cleanup');
  assert.deepEqual(restarted.stats(),[0,0,1]);
});
