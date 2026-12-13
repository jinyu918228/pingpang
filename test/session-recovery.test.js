import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../wechat/api.js',import.meta.url),'utf8');
const token='b'.repeat(64);
function client(respond,cloud=true){
  const calls=[];
  let stored='expired';
  const send=async({path,url,method,header})=>{
    const key=(path||url).slice(5);
    calls.push([key,method]);
    return respond(key,header.Authorization);
  };
  const wx={
    cloud:{callContainer:send},
    request:opts=>send(opts).then(opts.success,opts.fail),
    login:opts=>opts.success({code:'test'}),
    getStorageSync:k=>k.endsWith(':owner')?2:stored,setStorageSync:(k,value)=>{if(!k.endsWith(':owner'))stored=value;},removeStorageSync:k=>{if(!k.endsWith(':owner'))stored=null;},
  };
  const module={exports:{}};
  runInNewContext(source,{wx,module,require:()=>({cloudEnv:cloud?'test':'',apiBase:'/api/'})});
  return {api:module.exports,calls,session:()=>stored};
}

for (const cloud of [true,false]) test((cloud?'云端':'本地')+'并发过期只续期一次，重取只读结果，不重复报名',async()=>{
  const {api,calls,session}=client((path,authorization)=>{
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
