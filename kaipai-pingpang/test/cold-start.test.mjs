// Replay the init-to-ready window in virtual time. No real phone or cloud calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {loadWechatPages, source} from './wechat-pages.mjs';

const version='/api/privacy/version', staff='/api/official/4', save=staff+'/mode';
const oldPath=fileURLToPath(new URL('../output/qtwtest-acdd26db-032f2052/qtw-test-trial-2.0.4.zip',import.meta.url));
const token='d'.repeat(64), button={currentTarget:{dataset:{action:'mode'}}};
function phone({old=false,readyAt=0,reply}={}){
  let now=1000, mode='admin';
  const sent=[], waits=[], notices=[], storage=new Map();
  const wx={
    getAccountInfoSync:()=>({miniProgram:{appId:client.config.appId,envVersion:'trial'}}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),removeStorageSync:k=>storage.delete(k),
    showToast:({title})=>notices.push(title), clock:()=>now,
    cloud:{async callContainer(r){
      sent.push({...r,at:now-1000});
      if(now-1000<readyAt) return {statusCode:503};
      const response=reply?.(r,{setMode:v=>{mode=v;},advance:ms=>{now+=ms;}});
      if(response)return response;
      const data=r.path===version?{policy:'2.0.4',rehearsal:client.config.cloudEnv}:
        r.path===staff?{title:'联测',mode,staff:[],ended:false}:r.path==='/api/me'?{id:3}:{ok:true};
      return {statusCode:200,data};
    }}
  };
  const read=name=>{
    // The review checkout carries the old modules that differ, without a trial ZIP.
    const fixture=new URL('./fixtures/acdd26db/'+name,import.meta.url);
    const code=!old ? source(name) : existsSync(oldPath)
      ? execFileSync('/usr/bin/unzip',['-p',oldPath,name],{encoding:'utf8'})
      : existsSync(fixture) ? readFileSync(fixture,'utf8') : source(name);
    return name==='api.js'?'const Date={now:wx.clock};\n'+code:code;
  };
  const client=loadWechatPages(wx,(resume,ms)=>{waits.push(ms);now+=ms;resume();},()=>[],read);
  const {appId,cloudEnv,cloudService}=client.config;
  const key=[old?'qtwtest:clubSession':'clubSession',appId,cloudEnv,cloudService].join(':');
  storage.set(key,token); storage.set(key+':owner',3);
  const page=client.openOfficial();
  page.onLoad({eventId:'4'});
  return {page, api:client.api, sent, waits, notices, advance:ms=>{now+=ms;}};
}

test('模拟 30 秒启动窗口，旧体验包 0.8 秒后失败，新版第 32 秒读到现场分工',async t=>{
  for (const old of [true,false]){
    const {page,sent,notices}=phone({old,readyAt:30000});
    await page.refresh();
    const reads=sent.filter(r=>r.path===version);
    assert.ok(reads.every(r=>r.method==='GET'&&!r.header.Authorization&&r.data===undefined));
    assert.ok(sent.every(r=>r.method==='GET'));
    assert.deepEqual(reads.map(r=>r.at),old?[0,800]:[0,800,3000,7000,12000,20000,32000]);
    if(old) assert.ok(page.data.error && !page.data.title);
    else{
      assert.equal(page.data.title,'联测');
      assert.equal(page.data.error,'');
      assert.equal(notices.length,1);
    }
    t.diagnostic((old?'原包':'本地候选')+'，模拟请求时刻（毫秒）'+reads.map(r=>r.at).join('、'));
  }
});

test('并发冷启动共享匿名探测，持续失败到上限就停止，不提交登录和业务资料',async()=>{
  const {api,sent}=phone({readyAt:90000});
  const results=await Promise.allSettled([api('me'),api('official/4/mode',{}),api('auth/wechat',{})]);
  assert.ok(results.every(r=>r.status==='rejected'));
  assert.equal(sent.length,8);
  assert.ok(sent.every(r=>r.path===version&&r.method==='GET'&&!r.header.Authorization&&!r.data));
});

test('网关请求本身耗时也占用等待窗口，不叠加完整延时',async()=>{
  const c=phone({reply:(r,{advance})=>{advance(10500);return {statusCode:504};}});
  await assert.rejects(c.api('me'));
  assert.deepEqual(c.sent.map(r=>r.at),[0,11300,24000,38500]);
  assert.ok(c.sent.every(r=>r.path===version));
});

test('空闲后先重新核对服务，登录、保存、报名、确认、结赛断线均只发一次',async()=>{
  for (const route of ['auth/wechat','events/4/join','official/4/mode','official/1/confirm','draw/4/finish']){
    const c=phone({reply:r=>{if(r.method==='POST')throw Error('no response');}});
    await c.api('me');
    c.advance(301000);
    await assert.rejects(c.api(route,{x:1}),/提交结果未确认/);
    assert.deepEqual(c.sent.map(r=>r.path),[version,'/api/me',version,'/api/'+route]);
    assert.equal(c.sent[2].header.Authorization,undefined);
    assert.equal(c.sent[2].data,undefined);
    assert.equal(c.sent.filter(r=>r.method==='POST').length,1);
  }
});

test('保存时回包丢失，刷新前不能再点，刷新后按实际保存结果显示',async()=>{
  for(const committed of [false,true]){
    const {page,sent}=phone({reply:(r,{setMode})=>{
      if(r.path===save){if(committed)setMode(r.data.mode);throw Error('lost reply');}
    }});
    await page.refresh();
    page.setData({mode:2});
    await page.save(button);
    assert.match(page.data.error,/先刷新核对/);
    await page.save(button);
    assert.equal(sent.filter(r=>r.path===save).length,1);
    await page.refresh();
    assert.equal(page.data.mode,committed?2:0);
    assert.equal(page.data.error,'');
  }
});

test('临时连接错误允许补读现场、赛程和对阵，明确业务错误不重试',async()=>{
  for(const route of ['privacy/status','meta','official/4','draw/4','matches?eventId=4']){
    for(const code of ['TEMPORARY_CONNECTION','BUSINESS']){
      let count=0;
      const c=phone({reply:r=>{
        if(r.path==='/api/'+route && ++count===1)return {statusCode:503,data:{error:'请联系平台',code}};
      }});
      if(code==='BUSINESS')await assert.rejects(c.api(route),/请联系平台/);
      else await c.api(route);
      assert.equal(count,code==='BUSINESS'?1:2);
    }
  }
});

test('活跃页仅在收到明确的服务未就绪信号时延长等待，不展示原始错误',async()=>{
  let n=0;
  const c=phone({reply:r=>{
    if(r.path!==staff)return;
    if(++n===1)throw {errMsg:'SERVICE_NOT_READY synthetic-private'};
    if(n<4)return {statusCode:503,data:{error:'SERVICE_NOT_READY'}};
  }});
  await c.api('me');
  await c.page.refresh();
  assert.equal(c.page.data.title,'联测');
  assert.equal(c.sent.filter(r=>r.path===staff).length,4);
  assert.equal(c.notices.length,1);
  assert.doesNotMatch(c.notices.join(' '),/synthetic-private/);
});

test('长时间停留后两个操作共用一次探测，服务未恢复时不发出写入',async()=>{
  let quiet=false;
  const c=phone({reply:r=>{
    if(quiet && r.path===version)throw Error('offline');
  }});
  await c.api('me');
  c.advance(300000);
  quiet=true;
  const attempts=await Promise.allSettled([c.api('official/4/mode',{}),c.api('draw/4/finish',{})]);
  assert.ok(attempts.every(r=>r.status==='rejected'));
  assert.equal(c.sent.filter(r=>r.path===version).length,9);
  assert.ok(c.sent.every(r=>r.method==='GET'));
});

test('首访匿名核对遇网关错误可恢复，拒绝和业务错误立即停止',async()=>{
  for(const statusCode of [500,502,503,504]){
    let first=true;
    const c=phone({reply:(r,{advance})=>{
      if(r.path!==version||!first)return;
      first=false;advance(20000);
      return {statusCode,data:{error:'模拟网关启动失败'}};
    }});
    await c.api('me');
    assert.deepEqual(c.sent.map(r=>r.path),[version,version,'/api/me']);
    assert.equal(c.sent[1].at,20800);
  }
  for(const statusCode of [401,403,429,503]){
    const c=phone({reply:()=>({statusCode,data:{code:'BUSINESS',error:'private'}})});
    await assert.rejects(c.api('me'),error=>!error.message.includes('private'));
    assert.equal(c.sent.length,1);
  }
});

test('续期遇 500 保留本地会话，不重放登录',async()=>{
  const c=phone({reply:r=>r.path==='/api/me'?{statusCode:401}:r.path==='/api/auth/wechat'?{statusCode:500}:null});
  await assert.rejects(c.api('me'),/暂时无法核对/);
  assert.equal(c.api.currentPlayerId(),3);
  assert.equal(c.sent.filter(r=>r.method==='POST').length,1);
});
