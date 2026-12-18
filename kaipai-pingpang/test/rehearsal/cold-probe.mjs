// Exact opt-in trial ZIP, simulated responses and clock only. No real network or disk storage.
import {loadWechatPages} from '../wechat-pages.mjs';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const zip=fileURLToPath(new URL('../../output/qtwtest-d6376d96-bc5a53c5/qtw-test-trial-2.0.4.zip',import.meta.url));
assert.equal(createHash('sha256').update(readFileSync(zip)).digest('hex'),'d6376d96da6f171f184c02467b09104169432a9355addc021b8c8c28d368cbc0');
const files=new Map();
function read(name) {
  if (!files.has(name)) files.set(name,execFileSync('/usr/bin/unzip',['-p',zip,name],{encoding:'utf8'}));
  return (name==='api.js'?'const Date={now:wx.clock};\n':'')+files.get(name);
}
const version='/api/privacy/version', renew='/api/auth/wechat', token='f'.repeat(64);
function phone(reply,guest=false,source=read) {
  let now=0;
  const sent=[],storage=new Map();
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:client.config.appId,envVersion:'trial'}}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    showToast:()=>{},clock:()=>now,
    cloud:{async callContainer(r){
      sent.push({...r,at:now});
      const result=reply(r,now,ms=>{now+=ms;});
      if(result)return result;
      const data=r.path===version?{policy:'2.0.4',rehearsal:client.config.cloudEnv}:
        r.path==='/api/privacy/status'?{policy:'2.0.4'}:r.path==='/api/me'?(guest?null:{id:3,managedClubIds:[]}):
        r.path.startsWith('/api/events?')?[]:{};
      return {statusCode:200,data};
    }}
  };
  const client=loadWechatPages(wx,(next,ms)=>{now+=ms;next();},()=>[],source);
  const {appId,cloudEnv,cloudService}=client.config;
  const key=['clubSession',appId,cloudEnv,cloudService].join(':');
  if(!guest){storage.set(key,token); storage.set(key+':owner',3);}
  const page=client.openEvents();
  return {...client,sent,page,storage,launch:()=>Promise.all([client.app.onShow(),page.refresh()])};
}
function checkProbes(c) {
  const probes=c.sent.filter(r=>r.path===version);
  assert.ok(probes.length&&probes.every(r=>r.method==='GET'&&!r.data&&!r.header.Authorization));
  assert.doesNotMatch(c.api.firstProbeSummary(),/sensitive|Bearer|ffff/);
  return probes.map(r=>r.at);
}
for (const status of [500,502,503,504]) {
  test('首个请求 20 秒后收到 '+status+' 及文本，服务已就绪后自动加载',async()=>{
    const c=phone((r,now,advance)=>{
      if(now===0){advance(20000);return {statusCode:status,data:{error:'sensitive'}};}
    });
    await c.launch();
    assert.equal(c.page.data.loadError,'');
    assert.ok(c.page.data.loaded);
    assert.deepEqual(checkProbes(c),[0,20800]);
    assert.equal(c.page.data.probeSummary,'联测首访核对 · 请求 2 次 · 20.8 秒 · '+status+' → 200');
    assert.ok(c.sent.every(r=>r.method==='GET'));
    assert.ok(c.sent.find(r=>r.path==='/api/me').header.Authorization);
    assert.equal(c.storage.size,2);
  });
}
test('模拟扫码 20 秒后仍在启动，原体验包两台报错，诊断包恢复后自动读到列表',async()=>{
  const old=fileURLToPath(new URL('../../output/qtwtest-e8ae7f2e-bc5a53c5/qtw-test-trial-2.0.4.zip',import.meta.url));
  assert.equal(createHash('sha256').update(readFileSync(old)).digest('hex'),'e8ae7f2e56d43c0a3795793629306e42a6a4c39a2ee9c7b0efbbc8e4903123d7');
  const original=name=>(name==='api.js'?'const Date={now:wx.clock};\n':'')+execFileSync('/usr/bin/unzip',['-p',old,name],{encoding:'utf8'});
  const simulated=(r,now,advance)=>{
    if(now>=35000)return;
    if(!now)advance(20000);
    return {statusCode:503,data:{error:'sensitive'}};
  };
  for(const source of [original,read]){
    const pair=[phone(simulated,false,source),phone(simulated,false,source)];
    await Promise.all(pair.map(c=>c.launch()));
    for(const c of pair){
      if(source===original){
        assert.match(c.page.data.loadError,/暂时无法核对隐私协议/);
        assert.deepEqual(c.sent.map(r=>r.path),[version]);
      }else{
        assert.deepEqual(checkProbes(c),[0,20800,23000,27000,32000,40000]);
        assert.ok(c.page.data.loaded&&!c.page.data.loadError);
      }
      assert.ok(c.sent.every(r=>r.method==='GET'));
      assert.equal(c.api.currentPlayerId(),3);
    }
  }
});
test('两台分别等待至第 45 秒，仅共享各自账号内的核对', async()=>{
  const wait=(r,now)=>now<36000?{statusCode:503}:null;
  const a=phone(wait), b=phone(wait,true);
  await Promise.all([a.launch(),b.launch()]);
  for(const c of [a,b]){
    assert.equal(c.page.data.loadError,'');
    assert.deepEqual(checkProbes(c),[0,800,3000,7000,12000,20000,32000,45000]);
  }
  assert.equal(a.api.currentPlayerId(),3);
  assert.equal(b.api.currentPlayerId(),null);
});
test('等待到期停止，拒绝发送业务资料，手动刷新保留首访诊断',async()=>{
  let down=true;
  const c=phone(()=>down?{statusCode:503,data:{error:'sensitive'}}:null);
  await Promise.all([c.launch(),assert.rejects(c.api('events/4/join',{}))]);
  assert.match(c.page.data.loadError,/无法连接赛事服务/);
  assert.equal(checkProbes(c).length,8);
  assert.ok(c.sent.every(r=>r.path===version));
  const original=c.page.data.probeSummary;
  down=false; await c.page.refresh();
  assert.ok(c.page.data.loaded&&!c.page.data.loadError);
  assert.equal(c.page.data.probeSummary,original);
});
test('权限拒绝、限流、业务否决、错环境和协议不匹配均不补发',async()=>{
  for(const res of [401,403,404,429].map(statusCode=>({statusCode})).concat([
    {statusCode:503,data:{code:'BUSINESS',error:'sensitive'}},
    {statusCode:200,data:{policy:'2.0.4',rehearsal:'other'}},
    {statusCode:200,data:{policy:'older',rehearsal:'qtwtest-d0g01s0jma94e8225'}}])){
    const c=phone(()=>res);
    await c.launch();
    assert.ok(c.page.data.loadError);
    assert.deepEqual(checkProbes(c),[0]);
    assert.equal(c.sent.length,1);
  }
});
test('平台未就绪与断网只展示固定标记，无原始错误',async()=>{
  const c=phone((r,now)=>{
    if(!now)throw Error('SERVICE_NOT_READY sensitive');
    if(now<3000)throw Error('sensitive');
  });
  await c.launch();
  assert.deepEqual(checkProbes(c),[0,800,3000]);
  assert.match(c.page.data.probeSummary,/启动中 → 无响应 → 200/);
});
test('续期遇 500 保留本机记录，401 清除，两者都不重发登录',async()=>{
  for(const statusCode of [500,401]){
    const c=phone(r=>r.path==='/api/me'?{statusCode:401}:r.path===renew?{statusCode}:null);
    await assert.rejects(c.api('me'));
    assert.equal(c.sent.filter(r=>r.method==='POST').length,1);
    assert.equal(c.api.currentPlayerId(),statusCode===500?3:null);
  }
});
test('报名、录分确认、结赛遇临时错误均只发送一次',async()=>{
  for(const route of ['events/4/join','official/1/confirm','draw/4/finish']){
    const c=phone(r=>r.method==='POST'?{statusCode:503}:null);
    await assert.rejects(c.api(route,{}),/提交结果未确认/);
    assert.equal(c.sent.filter(r=>r.method==='POST').length,1);
  }
});
