import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {loadWechatPages} from './wechat-pages.mjs';

const version = '/api/privacy/version';
const me = '/api/me';
const current = '/api/events?view=current';
const login = '/api/auth/wechat';
const token = 'a'.repeat(64);

// Start with an existing admin session, before the first version check.
function phone(failures) {
  const storage = new Map(), calls = [], timers = [], launches = [];
  const wx = {
    getAccountInfoSync: () => ({miniProgram:{appId:config.appId}}),
    getStorageSync: key => storage.get(key),
    setStorageSync: (key,value) => storage.set(key,value),
    removeStorageSync: key => storage.delete(key),
    reLaunch: ({url}) => launches.push(url),
    cloud: {
      async callContainer(request) {
        calls.push(request);
        const {path} = request;
        const failure = await failures[path]?.shift();
        if (failure === 'offline') throw Error('callContainer:fail network error');
        if (failure) return {statusCode:failure};
        const data = {
          [version]: {policy:'2.0.4'},
          [me]: {id:9,isPlatformAdmin:true,review_status:'approved',cardSummary:{}},
          [login]: {playerId:9,sessionToken:'b'.repeat(64)},
          '/api/logout': {ok:true},
          '/api/meta': {season:{name:'测试赛季'}},
          '/api/matches?view=profile&page=1': {items:[],pending:[]},
          '/api/club-requests?view=profile&page=1': {items:[],pending:[]},
        }[path] ?? [];
        return {statusCode:200,data};
      },
    },
  };
  const {config,api,profile,openEvents} = loadWechatPages(wx, (resume,ms) => timers.push({resume,ms}));
  const sessionKey = ['clubSession',config.appId,config.cloudEnv,config.cloudService].join(':');
  storage.set(sessionKey,token);
  storage.set(sessionKey+':owner',9);
  const requests = path => calls.filter(call => call.path === path);
  async function pendingRetry(path) {
    await setImmediate();
    assert.equal(requests(path).length,1);
    assert.equal(timers.length,1);
    const {resume,ms} = timers.shift();
    assert.ok(ms > 0);
    return resume;
  }
  return {api,profile,events:openEvents(),requests,pendingRetry,launches,calls,storedToken:()=>storage.get(sessionKey)};
}

test('管理员首次打开赛事，协议、账号或近期赛事短暂失败时只延时补读失败项一次', async () => {
  for (const [path,issue] of [[version,'offline'],[me,502],[current,503],[current+'&focus=7',504]]) {
    const {events,requests,pendingRetry,calls} = phone({[path]:[issue]});
    events.onLoad(path.includes('focus') ? {event:'7'} : {});
    const loading = events.refresh();
    const resume = await pendingRetry(path);
    assert.equal(events.data.loading,true);
    resume();
    await loading;
    assert.equal(events.data.loadError,'');
    assert.equal(events.data.me?.canPublish,true);
    assert.equal(requests(path).length,2);
    assert.equal(calls.length,5);
    for (const request of calls) {
      assert.equal(request.method,'GET');
      assert.equal(request.header.Authorization,request.path === version ? undefined : 'Bearer '+token);
    }
  }
});

test('「我的」连续断网后可手动重新加载，恢复原账号和管理员入口', async () => {
  const {profile,requests,pendingRetry,api,calls} = phone({[me]:['offline','offline']});
  const loading = profile.refresh();
  const resume = await pendingRetry(me);
  resume();
  await loading;
  assert.equal(requests(me).length,2);
  assert.ok(profile.data.loadError);
  assert.equal(profile.data.loading,false);
  assert.equal(api.currentPlayerId(),9);
  await profile.refresh();
  assert.equal(requests(me).length,3);
  assert.equal(profile.data.loadError,'');
  assert.equal(profile.data.me?.isPlatformAdmin,true);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('赛事连续失败提示失败环节，重新加载后恢复发赛入口，不触发登录', async () => {
  const {events,requests,pendingRetry} = phone({[current]:[504,'offline']});
  const loading = events.refresh();
  const resume = await pendingRetry(current);
  resume();
  await loading;
  assert.match(events.data.loadError,/未能加载近期赛事/);
  assert.equal(events.data.loaded,false);
  assert.equal(events.data.loading,false);
  assert.equal(requests(current).length,2);
  await events.refresh();
  assert.equal(events.data.loadError,'');
  assert.equal(events.data.me.canPublish,true);
  assert.equal(requests(login).length,0);
});

test('等待补读期间退出或更换会话，不再发出旧账号请求', async () => {
  for (const logout of [true,false]) {
    const {api,profile,requests,pendingRetry,storedToken} = phone({[me]:['offline']});
    const loading = profile.refresh();
    const resume = await pendingRetry(me);
    if (logout) await api('logout',{});
    else await api.wechatLogin({resumePlayer:9});
    resume();
    await loading;
    assert.equal(requests(me).length,1);
    assert.equal(storedToken(),logout ? undefined : 'b'.repeat(64));
    assert.equal(profile.data.me,null);
  }
});

test('权限受限、其他服务错误和非首页查询不自动补读', async () => {
  for (const [path,status] of [[me,403],[current,500],['/api/events?view=history&page=1',503]]) {
    const {api,requests} = phone({[path]:[status]});
    await assert.rejects(api(path.slice('/api/'.length)));
    assert.equal(requests(path).length,1);
    assert.equal(requests(login).length,0);
  }
});

test('静默续期断网或网关故障不重发登录且保留会话，明确拒绝时清除会话', async () => {
  for (const issue of ['offline',502,503,504,401]) {
    const {profile,requests,api,storedToken,launches} = phone({[me]:[401],[login]:[issue]});
    await profile.refresh();
    assert.equal(requests(login).length,1);
    assert.equal(requests(login)[0].method,'POST');
    assert.equal(requests(login)[0].data.resumePlayer,9);
    assert.equal(requests(me).length,1);
    assert.equal(api.currentPlayerId(),issue === 401 ? null : 9);
    assert.equal(storedToken(),issue === 401 ? undefined : token);
    assert.deepEqual(launches,issue === 401 ? ['/pages/profile/index'] : []);
    if (issue !== 401) assert.ok(profile.data.loadError);
  }
});

test('同页较晚返回的登录过期不能重发刚失败的续期，手动刷新后可以重新核对', async () => {
  let finish;
  const late = new Promise(resolve=>{finish=resolve;});
  const {events,requests,api} = phone({[me]:[401,401],[current]:[late],[login]:['offline']});
  const loading = events.refresh();
  await setImmediate();
  assert.equal(requests(login).length,1);
  finish(401);
  await loading;
  assert.equal(requests(login).length,1);
  assert.ok(events.data.loadError);
  await events.refresh();
  assert.equal(requests(login).length,2);
  assert.equal(events.data.loadError,'');
  assert.equal(api.currentPlayerId(),9);
});
