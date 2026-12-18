import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {loadWechatPages} from './wechat-pages.mjs';
import {policy} from '../cloudrun/features/public.js';

function mock({prompt,decision,foreground,guest=false}={}){
  const calls=[],modals=[],storage=new Map(),errors=[];
  const status={policy,playerId:11,age:'adult',previousPolicy:'2.0.3',needsConfirmation:true};
  const ok=data=>({statusCode:200,data});
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:'wxbeb5aa45e6b25ae6'}}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    showModal:async args=>{modals.push(args);return prompt?prompt():{confirm:true};},
    showToast:({title})=>errors.push(title),
    cloud:{async callContainer(req){
      calls.push(req);
      const {path}=req;
      if(path==='/api/privacy/version')return ok({policy});
      if(path==='/api/privacy/status')return foreground?foreground():ok({...status});
      if(path==='/api/privacy/decision'){
        if(decision)await decision();
        status.needsConfirmation=false;
        return ok({ok:true});
      }
      if(path==='/api/logout')return ok({ok:true});
      if(status.needsConfirmation)return {statusCode:428,data:{...status,code:'POLICY_REQUIRED'}};
      if(path.startsWith('/api/community/evidence?'))return ok({files:['模拟证明新副本']});
      return ok({id:11});
    }}
  };
  const pages=loadWechatPages(wx);
  const {appId,cloudEnv,cloudService}=pages.config;
  if(!guest){
    const session=['clubSession',appId,cloudEnv,cloudService].join(':');
    storage.set(session,'a'.repeat(64));
    storage.set(session+':owner',11);
  }
  return {...pages,modals,errors,requests:path=>calls.filter(c=>c.path==='/api/'+path)};
}

test('并发读取及写入遇到用途变更只弹一次，确认后仅补读，写入不重放',async()=>{
  const c=mock();
  const [me,events,action]=await Promise.all([c.api('me'),c.api('events'),c.api('reapply',{}).catch(e=>e)]);
  assert.equal(me.id,11);
  assert.equal(events.id,11);
  assert.match(action.message,/重新提交/);
  assert.equal(c.requests('reapply').length,1);
  assert.equal(c.requests('privacy/decision').length,1);
  assert.equal(c.modals.length,1);
  assert.equal(c.requests('privacy/version')[0].header.Authorization,undefined);
});

test('前台弹窗等待时不发送业务数据，中途退出后不写入过期选择',async()=>{
  let finish;
  const c=mock({prompt:()=>new Promise(done=>{finish=done;})});
  const show=c.app.onShow();
  const editing=c.api('reapply',{nickname:'合成资料'}).catch(e=>e);
  await setImmediate();
  assert.equal(c.modals.length,1);
  assert.equal(c.requests('reapply').length,0);
  await c.api('logout',{});
  finish({confirm:true});
  await show;
  assert.match((await editing).message,/账号已/);
  assert.equal(c.requests('privacy/decision').length,0);
  assert.equal(c.requests('reapply').length,0);
});

test('变更决定网络异常不重发或放行，回到前台可重试',async()=>{
  let network=false;
  const c=mock({decision:()=>{if(!network)throw Error('offline');}});
  const show=c.app.onShow();
  await assert.rejects(c.api('me'),/连接失败/);
  await show;
  assert.equal(c.requests('me').length,0);
  assert.equal(c.requests('privacy/decision').length,1);
  assert.equal(c.api.currentPlayerId(),11);
  network=true;
  await c.app.onShow();
  assert.equal(c.modals.length,2);
  assert.equal((await c.api('me')).id,11);
});

test('服务端要求确认后，等待期间新增的写入也不会发送',async()=>{
  let answer;
  const c=mock({prompt:()=>new Promise(done=>{answer=done;})});
  const reading=c.api('me');
  await setImmediate();
  const write=c.api('community/feedback',{detail:'延迟提交'}).catch(e=>e);
  await setImmediate();
  assert.equal(c.requests('community/feedback').length,0);
  answer({confirm:true});
  assert.equal((await reading).id,11);
  assert.match((await write).message,/重新提交/);
  assert.equal(c.requests('community/feedback').length,0);
});

test('查看证明期间切到后台，已展示的图片和延迟返回的原件都不保留在页面',async()=>{
  let finish;
  const c=mock({prompt:()=>new Promise(done=>{finish=done;})});
  const list=c.openManage();
  list.pageOwner=c.api.accountGuard(c.api.currentPlayerId());
  list.setData({status:'',items:[{kind:'certify',id:3,hasProof:true}],images:['模拟证明']});
  const showing=list.evidence({currentTarget:{dataset:{index:0}}});
  await setImmediate();
  list.onHide();
  assert.equal(list.data.images,null);
  finish({confirm:true});
  await showing;
  assert.equal(c.requests('community/evidence?id=3').length,2);
  assert.equal(list.data.images,null);
});

test('游客不弹窗。未知版本、系统关闭弹窗均不代用户决定',async()=>{
  const guest=mock({guest:true});
  await guest.app.onShow();
  assert.equal(guest.requests('privacy/status').length,0);
  assert.equal(guest.modals.length,0);
  for(const options of [
    {foreground:()=>({statusCode:200,data:{policy:'future',needsConfirmation:true}})},
    {prompt:async()=>({})}
  ]){
    const c=mock(options);
    await c.app.onShow();
    assert.equal(c.errors.length,1);
    assert.equal(c.requests('privacy/decision').length,0);
    assert.equal(c.api.currentPlayerId(),11);
  }
});
