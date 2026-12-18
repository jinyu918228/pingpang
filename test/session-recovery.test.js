import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../wechat/api.js',import.meta.url),'utf8');
const token='b'.repeat(64);
function client(respond,cloud=true,onLaunch){
  const calls=[],launches=[],cleared=[];
  let stored='expired',owner=2;
  const send=async({path,url,method,header})=>{
    const key=(path||url).slice(5);
    if(key==='privacy/version')return {statusCode:200,data:{policy:'2.0.2'}};
    calls.push([key,method]);
    return respond(key,header.Authorization);
  };
  const wx={
    showModal:async()=>({confirm:true}),showActionSheet:async()=>({tapIndex:0}),
    cloud:{callContainer:send},
    request:opts=>send(opts).then(opts.success,opts.fail),
    login:opts=>opts.success({code:'test'}),
    reLaunch:({url})=>{launches.push(url);onLaunch?.();},
    getStorageSync:k=>k.endsWith(':owner')?owner:stored,
    setStorageSync:(k,value)=>{if(k.endsWith(':owner'))owner=value;else stored=value;},
    removeStorageSync:k=>{
      cleared.push(k);
      if(k.endsWith(':owner'))owner=null;
      else if(k.startsWith('clubSession'))stored=null;
    },
  };
  const module={exports:{}};
  runInNewContext(source,{wx,module,require:()=>({cloudEnv:cloud?'test':'',apiBase:'/api/'})});
  return {api:module.exports,calls,launches,cleared,session:()=>stored};
}

for (const cloud of [true,false]) test((cloud?'云端':'本地')+'并发过期只续期一次，重取只读结果，不重复报名',async()=>{
  const {api,calls,session,launches}=client((path,authorization)=>{
    if(path==='auth/wechat')return {statusCode:200,data:{playerId:2,sessionToken:token}};
    if(authorization==='Bearer '+token)return {statusCode:200,data:{id:2}};
    return path==='me'?{statusCode:200,data:null}:{statusCode:401};
  },cloud);
  const [me,matches]=await Promise.all([
    api('me'),api('matches?view=profile&page=1'),
    assert.rejects(api('events/1/join',{}),/核对/),
  ]);
  assert.equal(me.id,2);
  assert.equal(matches.id,2);
  assert.equal(session(),token);
  assert.equal(api.currentPlayerId(),2);
  assert.deepEqual(launches,[]);
  assert.equal(calls.filter(([s])=>s==='auth/wechat').length,1);
  assert.equal(calls.filter(([s])=>s==='events/1/join').length,1);
});

test('过期续期失败清理无效会话，游客不触发自动登录',async()=>{
  const {api,calls,session}=client(path=>path==='auth/wechat'?{statusCode:403,data:{error:'未获授权'}}:{statusCode:401});
  await assert.rejects(api('me'),/未获授权/);
  assert.equal(session(),null);
  await assert.rejects(api('matches'));
  assert.equal(calls.filter(([s])=>s==='auth/wechat').length,1);
});

test('续期后再次 401 停止重试，退出时已过期也可清除本机会话',async()=>{
  const {api,calls,session}=client(path=>path==='auth/wechat'?{statusCode:200,data:{playerId:2,sessionToken:token}}:{statusCode:401});
  await assert.rejects(api('matches'),/过期/);
  assert.equal(calls.length,3);
  assert.equal(session(),null);
  const guest=client(()=>({statusCode:401}));
  await guest.api('logout',{});
  assert.equal(guest.session(),null);
  assert.equal(guest.calls.length,1);
});

test('退出登录后才到达的续期响应不得恢复旧账号',async()=>{
  let finish;
  const {api,session}=client(path=>path==='auth/wechat'?new Promise(resolve=>{finish=resolve;}):{statusCode:401});
  const result=api('me');
  await new Promise(resolve=>setImmediate(resolve));
  await api('logout',{});
  finish({statusCode:200,data:{playerId:2,sessionToken:token}});
  await assert.rejects(result,/登录状态已改变/);
  assert.equal(session(),null);
});


test('换微信账号时中止续期，不重取原账号的私有页面',async()=>{
  const {api,session,calls}=client(path=>path==='auth/wechat'?{statusCode:200,data:{playerId:3,sessionToken:token}}:{statusCode:401});
  await assert.rejects(api('matches?view=profile&page=1'),/账号已变化/);
  assert.equal(session(),null);
  assert.equal(calls.length,2);
});


test('并发续期失败只清理一次旧账号导航和草稿，迟到的成功响应不能恢复旧数据',async()=>{
  let release;
  const {api,launches,cleared}=client(path=>{
    if(path==='club-requests')return new Promise(resolve=>{release=resolve;});
    return {statusCode:401};
  });
  const privateResult=api('club-requests');
  const results=await Promise.allSettled([api('me'),api('events?view=current'),api('clubs')]);
  assert.ok(results.every(r=>r.status==='rejected'));
  assert.equal(api.currentPlayerId(),null);
  assert.deepEqual(launches,['/pages/profile/index']);
  for(const key of ['draw-focus-event','publish-club-id','my-clubs','my-events'])assert.ok(cleared.includes(key));
  release({statusCode:200,data:[{id:1}]});
  await assert.rejects(privateResult,/账号已切换/);
});

test('服务返回的账号和本地不一致时不展示新资料，旧退出响应不清掉新账号',async()=>{
  const switched=client(()=>({statusCode:200,data:{id:3}}));
  await assert.rejects(switched.api('me'),/账号已变化/);
  assert.deepEqual(switched.launches,['/pages/profile/index']);
  assert.equal(switched.api.currentPlayerId(),null);
  let finish;
  const {api,session}=client(path=>path==='logout'
    ?new Promise(resolve=>{finish=resolve;})
    :{statusCode:200,data:{playerId:3,sessionToken:token}});
  const old=api('logout',{});
  await api.wechatLogin();
  finish({statusCode:200});
  await assert.rejects(old,/账号已切换/);
  assert.equal(session(),token);
  assert.equal(api.currentPlayerId(),3);
});

test('续期失败返回我的时，游客页面可以立即读取公开资料',async()=>{
  let guest;
  const {api}=client((path,authorization)=>authorization?{statusCode:401}:{statusCode:200,data:[]},
    true,()=>{guest=api('events');});
  await assert.rejects(api('me'));
  assert.deepEqual(await guest,[]);
});

test('退出后新账号可立即加载，不受上一账号尚未返回的续期影响',async()=>{
  let release;
  const {api}=client((path,authorization)=>{
    if(path==='auth/wechat'){
      if(!release)return new Promise(resolve=>{release=resolve;});
      return {statusCode:200,data:{playerId:3,sessionToken:token}};
    }
    if(path==='logout')return {statusCode:200};
    return authorization==='Bearer '+token ? {statusCode:200,data:{id:3}} : {statusCode:401};
  });
  const old=api('me');
  await new Promise(resolve=>setImmediate(resolve));
  await api('logout',{});
  await api.wechatLogin();
  const current=api('me');
  release({statusCode:200,data:{playerId:2,sessionToken:'c'.repeat(64)}});
  await assert.rejects(old,/登录状态已改变/);
  assert.equal((await current).id,3);
  assert.equal(api.currentPlayerId(),3);
});

test('隐私 · 未满14或拒绝协议不发登录请求，旧服务不能接收资料',async()=>{
  const calls=[];
  const module={exports:{}};
  const wx={
    showActionSheet:async()=>({tapIndex:2}),showModal:async()=>({confirm:false}),
    cloud:{callContainer:async({path})=>{calls.push(path);return {statusCode:404};}}
  };
  runInNewContext(source,{wx,module,require:()=>({cloudEnv:'test'})});
  await assert.rejects(module.exports.wechatLogin(),/未满14/);
  wx.showActionSheet=async()=>({tapIndex:1});
  await assert.rejects(module.exports.wechatLogin(),/未同意/);
  assert.equal(calls.length,0);
  wx.showModal=async()=>({confirm:true});
  await assert.rejects(module.exports.wechatLogin(),/隐私服务/);
  await assert.rejects(module.exports('reapply',{}),/隐私服务/);
  assert.deepEqual(calls,['/api/privacy/version','/api/privacy/version']);
});
