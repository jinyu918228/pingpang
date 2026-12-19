import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {checkDatabase, checkServer} from '../cloudrun/guard.js';

const file = name => readFileSync(new URL('../'+name, import.meta.url), 'utf8');
const target = JSON.parse(file('target.json'));
const appId = 'wxbeb5aa45e6b25ae6';
const cloudEnv = 'qtwprod-d1gjhryr711fe7524';
const old = 'wx4bcf9477f3b7080c';

function simulate(runtimeId, env, respond) {
  const storage = new Map(), calls = [], init = [], prompts = [];
  const wx = {
    getAccountInfoSync:()=>({miniProgram:{appId:runtimeId}}),
    getStorageSync:k=>storage.get(k),
    setStorageSync:(k,v)=>storage.set(k,v),
    removeStorageSync:k=>storage.delete(k),
    showActionSheet:async()=>{prompts.push('age');return {tapIndex:0};},
    showModal:async()=>{prompts.push('consent');return {confirm:true};},
    cloud:{
      init:arg=>init.push(arg.env),
      async callContainer(opts) {
        calls.push(opts);
        if (respond) {
          const custom = await respond(opts);
          if (custom) return custom;
        }
        const data={
          '/api/privacy/version':{policy:'2.0.4'},
          '/api/auth/wechat':{playerId:9,sessionToken:'b'.repeat(64)},
          '/api/me':{id:9},
        }[opts.path];
        return {statusCode:data?200:404,data};
      }
    }
  };
  const load = (name, deps) => {
    const module={exports:{}};
    runInNewContext(file('wechat/'+name+'.js'),{module,wx,setTimeout:fn=>fn(),require:key=>deps[key],App:app=>app.onLaunch()});
    return module.exports;
  };
  const client = load('target');
  if(env!==undefined)client.cloudEnv=env;
  const config=load('config',{'./target':client});
  load('app',{'./config':config});
  return {api:load('api',{'./config':config}),calls,init,storage,client,prompts};
}

const versionPath = '/api/privacy/version';

test('首次同时加载赛事、账号和配置只核对一次协议，短暂断网或网关繁忙时只补查一次', async () => {
  for (const issue of [null,'offline',502,503,504]) {
    let reads = 0;
    const {api,calls} = simulate(appId,undefined,({path})=>{
      if (path === versionPath) {
        if (++reads === 1 && issue) {
          if (issue === 'offline') throw Error('offline');
          return {statusCode:issue};
        }
      } else return {statusCode:200,data:[]};
    });
    await Promise.all([api('me'),api('events?view=current'),api('meta')]);
    assert.equal(reads,issue ? 2 : 1);
    assert.deepEqual(calls.slice(0,reads).map(c=>c.path),Array(reads).fill(versionPath));
    assert.equal(calls.length,reads+3);
    await api('me');
    assert.equal(calls.length,reads+4);
  }
});

test('首次网络连续失败，恢复后再点登录只选一次年龄，版本请求不携带登录信息',async()=>{
  let offline = true;
  const {api,calls,prompts,storage} = simulate(appId,undefined,()=>{
    if (offline) throw Error('offline');
  });
  storage.set('clubSession:'+appId+':'+cloudEnv+':kaipai-pp-api','c'.repeat(64));
  await assert.rejects(api.wechatLogin(),/暂时无法连接赛事服务/);
  assert.equal(calls.length,8);
  assert.deepEqual(prompts,[]);
  offline=false;
  await api.wechatLogin();
  assert.deepEqual(prompts,['age','consent']);
  assert.deepEqual(calls.map(c=>c.path),[...Array(9).fill(versionPath),'/api/auth/wechat']);
  for(const c of calls.slice(0,9)){
    assert.equal(c.method,'GET');
    assert.equal(c.header.Authorization,undefined);
    assert.equal(c.data,undefined);
  }
});

test('版本不符、缺失或访问受限时拦截全部业务请求，不弹年龄和协议，不自动重试',async()=>{
  for (const [statusCode,data,reason] of [
    [200,{policy:'2.0.2'},/版本不匹配/],[200,{},/无法核对/],
    [403,{error:'untrusted'},/访问受限/],[404,{},/无法核对/]
  ]) {
    const {api,calls,prompts} = simulate(appId,undefined,()=>({statusCode,data}));
    const outcomes = await Promise.allSettled([api('me'),api('reapply',{}),api.wechatLogin()]);
    for(const result of outcomes) {
      assert.equal(result.status,'rejected');
      assert.match(result.reason.message,reason);
    }
    assert.deepEqual(calls.map(c=>c.path),[versionPath]);
    assert.deepEqual(prompts,[]);
  }
});

test('协议检查通过后不自动重发失败的登录或报名请求',async()=>{
  const {api,calls} = simulate(appId,undefined,({path})=>{
    if(path === '/api/auth/wechat')throw Error('offline');
    if(path !== versionPath) return {statusCode:503};
  });
  await assert.rejects(api.wechatLogin());
  await assert.rejects(api('events/1/join',{waiver_agreed:true}));
  assert.deepEqual(calls.map(c=>c.path),[versionPath,'/api/auth/wechat','/api/events/1/join']);
});

test('开发者工具、客户端和后端固定为新账号，客户端不含数据库配置',()=>{
  const project=JSON.parse(file('wechat/project.config.json'));
  assert.equal(project.appid,appId);
  assert.equal(target.appId,appId);
  assert.deepEqual(JSON.parse(file('cloudrun/target.json')),target);
  const {client}=simulate(appId);
  assert.deepEqual({...client},{appId,cloudEnv:target.cloudEnv,cloudService:'kaipai-pp-api',displayName:'球台网'});
  assert.doesNotMatch(file('wechat/api.js'),/wx\.request|apiBase|127\.0\.0\.1/);
});

test('未配置、旧号或测试号均不能初始化云服务、访问赛事或发起登录',async()=>{
  for(const [id,env] of [[appId,''],[old,cloudEnv],['anonymous',cloudEnv]]){
    const {api,calls,init}=simulate(id,env);
    const error = env?/账号不匹配/:/尚未连接/;
    await assert.rejects(api('events'),error);
    await assert.rejects(api.wechatLogin(),error);
    assert.equal(calls.length+init.length,0);
  }
});

test('小程序按实际配置初始化上海 qtwprod，登录和查询走专用服务，保留旧号会话',async()=>{
  const {api,storage,calls,init}=simulate(appId);
  const oldKey='clubSession:prod-d1gs40nlv582ec5b7:pingpang-api';
  storage.set(oldKey,'a'.repeat(64));
  assert.deepEqual(init,[cloudEnv]);
  const player=await api.wechatLogin();
  assert.equal(player.playerId,9);
  assert.ok(!('sessionToken' in player));
  assert.equal((await api('me')).id,9);
  assert.equal(storage.get(oldKey),'a'.repeat(64));
  assert.equal(storage.get('clubSession:'+appId+':'+cloudEnv+':kaipai-pp-api'),'b'.repeat(64));
  assert.deepEqual(calls.map(c=>c.path),['/api/privacy/version','/api/auth/wechat','/api/me']);
  for(const c of calls){
    assert.equal(c.config.env,cloudEnv);
    assert.equal(c.header['X-WX-SERVICE'],'kaipai-pp-api');
    assert.equal(c.header.Authorization,c.path==='/api/me'?'Bearer '+'b'.repeat(64):undefined);
  }
});

test('云托管可复制配置只包含九项固定值，地址和密码由部署者单独填写',()=>{
  const fixed = JSON.parse(file('cloudrun-env.example.json'));
  const example = Object.fromEntries(file('.env.example').split('\n').filter(s=>/^[A-Z_]+=/.test(s)).map(s=>s.split('=')));
  assert.deepEqual(Object.keys(fixed).sort(),[
    'COOKIE_SECURE','DEV_WECHAT_LOGIN','HOST','MYSQL_DATABASE','MYSQL_USERNAME',
    'NODE_ENV','PORT','WECHAT_APPID','WECHAT_TRUST_CLOUD_IDENTITY'
  ]);
  assert.deepEqual({...fixed,MYSQL_ADDRESS:'',MYSQL_PASSWORD:''}, example);
  assert.equal(fixed.PORT,'3000');
  assert.equal(fixed.HOST,'0.0.0.0');
  checkServer(fixed);
  assert.throws(()=>checkDatabase(fixed));
  checkDatabase({...fixed,MYSQL_ADDRESS:'db.internal:3306',MYSQL_PASSWORD:'test-only'});
});

test('拒绝数据库地址覆盖、旧库、错误账号、模拟登录和非私有配置',()=>{
  const env = Object.fromEntries(file('.env.example').split('\n').filter(s=>/^[A-Z_]+=/.test(s)).map(s=>s.split('=')));
  assert.throws(()=>checkDatabase(env));
  env.MYSQL_ADDRESS='db.internal:3306';
  env.MYSQL_PASSWORD='test-only';
  checkDatabase(env);
  checkServer(env);
  for(const bad of [{DATABASE_URL:'mysql://invalid'},{MYSQL_DATABASE:'pingpang'},{MYSQL_USERNAME:'root'},{MYSQL_ADDRESS:'name@host'},{MYSQL_PASSWORD:''}]){
    assert.throws(()=>checkDatabase({...env,...bad}));
  }
  for(const bad of [{WECHAT_APPID:old},{WECHAT_TRUST_CLOUD_IDENTITY:'false'},{DEV_WECHAT_LOGIN:'true'},{NODE_ENV:'development'},{COOKIE_SECURE:'false'},{PINGPANG_VERIFY_UPGRADE:'1'}]){
    assert.throws(()=>checkServer({...env,...bad}));
  }
});

test('名称覆盖首页、登录、分享、战绩、隐私和服务提示，保留运营主体和实际球台用语',()=>{
  for(const path of ['wechat/app.json','wechat/pages/events/index.json','wechat/pages/events/index.js',
    'wechat/pages/team/index.js','wechat/pages/auth/index.wxml','wechat/pages/profile/index.js',
    'wechat/pages/privacy/index.wxml','cloudrun/server.js']){
    assert.ok(file(path).includes(target.displayName),path);
    assert.doesNotMatch(file(path),/卡派乒乓|乒友赛场|球台网网/);
  }
  assert.match(file('wechat/pages/privacy/index.wxml'),/徐州卡派商贸有限公司/);
  assert.match(file('wechat/pages/events/index.js'),/可用球台数/);
  assert.match(file('wechat/pages/official/index.js'),/指定球台'/);
  assert.equal(JSON.parse(file('wechat/pages/events/index.json')).navigationBarTitleText,'球台网 · 赛事');
  assert.match(file('wechat/pages/profile/index.js'),/【球台网战绩】/);
});
