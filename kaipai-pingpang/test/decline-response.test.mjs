import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {loadWechatPages} from './wechat-pages.mjs';
import {policy} from '../cloudrun/features/public.js';

const ok=data=>({statusCode:200,data});
const original='a'.repeat(64),next='b'.repeat(64);

// Restart the app against the same device storage. A server that received
// the refusal will consider the original token expired even if its reply was lost.
function phone(reply,agree=false){
  const storage=new Map(),calls=[],errors=[],launches=[];
  const status={policy,playerId:11,previousPolicy:'2.0.3',age:'adult',needsConfirmation:true};
  let revoked=false;
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:'wxbeb5aa45e6b25ae6'}}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    showModal:async()=>({confirm:agree,cancel:!agree}),
    showToast:({title})=>errors.push(title),reLaunch:({url})=>launches.push(url),
    cloud:{async callContainer(req){
      calls.push(req);
      const {path,data,header}=req;
      if(path==='/api/privacy/version')return ok({policy});
      if(path==='/api/privacy/status')return revoked && header.Authorization==='Bearer '+original
        ?{statusCode:401}:ok(status);
      if(path==='/api/privacy/decision'){
        revoked=!data.agree;
        return reply();
      }
      if(path==='/api/auth/wechat')return ok({playerId:data.resumePlayer||12,sessionToken:next});
      if(path==='/api/me')return header.Authorization
        ?{statusCode:428,data:{...status,code:'POLICY_REQUIRED'}}:ok(null);
      throw Error('unexpected '+path);
    }}
  };
  const restart=()=>loadWechatPages(wx);
  const pages=restart(),{appId,cloudEnv,cloudService}=pages.config;
  const key=['clubSession',appId,cloudEnv,cloudService].join(':');
  storage.set(key,original);
  storage.set(key+':owner',11);
  storage.set('ranking-range-v1-11','city');
  storage.set('draw-focus-event',2);
  return {...pages,restart,storage,key,errors,launches,requests:path=>calls.filter(c=>c.path==='/api/'+path)};
}

test('拒绝已受理但回包丢失，本机退出，冷启动不静默续登或重放拒绝',async()=>{
  const c=phone(()=>{throw Error('offline');});
  await c.app.onShow();
  const cold=c.restart();
  await cold.app.onShow();
  assert.equal(c.requests('auth/wechat').length,0);
  assert.equal(c.requests('privacy/status').length,1);
  assert.equal(c.requests('privacy/decision').length,1);
  const sent=c.requests('privacy/decision')[0];
  assert.equal(sent.header.Authorization,'Bearer '+original);
  assert.equal(sent.method,'POST');
  assert.equal(sent.data.agree,false);
  assert.equal(sent.data.playerId,11);
  assert.equal(cold.api.currentPlayerId(),null);
  assert.equal(await cold.api('me'),null);
  assert.equal(c.storage.size,0);
  assert.deepEqual(c.launches,['/pages/profile/index']);
  assert.match(c.errors[0],/网络.*本机已退出.*云端.*未确认/);
});

test('拒绝回包未到时重启仍是游客，迟到的回包不能清除后来登录的账号',async()=>{
  let finish;
  const c=phone(()=>new Promise(resolve=>{finish=resolve;}));
  const show=c.app.onShow();
  await setImmediate();
  assert.equal(c.restart().api.currentPlayerId(),null);
  await c.api.wechatLogin({rightsOnly:true});
  finish(ok({ok:true}));
  await show;
  assert.equal(c.api.currentPlayerId(),12);
  assert.equal(c.storage.get(c.key),next);
  assert.equal(c.storage.get(c.key+':rights'),true);
  assert.equal(c.launches.length,1);
  assert.match(c.errors[0],/账号已/);
});

test('业务请求遇到新政策后拒绝，401 不续登，失败或无效回包不宣称云端已处理',async()=>{
  for(const response of [{statusCode:401},{statusCode:503},ok({ok:false})]){
    const c=phone(()=>response);
    await assert.rejects(c.api('me'),/本机已退出.*云端.*未确认/);
    assert.equal(c.api.currentPlayerId(),null);
    assert.equal(c.requests('auth/wechat').length,0);
    assert.equal(c.requests('privacy/decision').length,1);
    assert.equal(c.requests('me').length,1);
  }
});

test('正常拒绝原提示不变，同意时无论回包是否丢失均保留会话',async()=>{
  const decline=phone(()=>ok({ok:true}));
  await decline.app.onShow();
  assert.deepEqual(decline.errors,['暂不同意，已切换为游客']);
  assert.equal(decline.api.currentPlayerId(),null);
  for(const lost of [false,true]){
    const accept=phone(()=>{if(lost)throw Error('offline');return ok({ok:true});},true);
    await accept.app.onShow();
    assert.equal(accept.storage.get(accept.key),original);
    assert.equal(accept.api.currentPlayerId(),11);
    assert.equal(accept.launches.length,0);
    assert.equal(accept.errors.length,Number(lost));
  }
});
