import assert from 'node:assert/strict';
import test from 'node:test';
import {loadWechatPages, source} from './wechat-pages.mjs';
import {active, policy, validateConsent} from '../cloudrun/features/privacy.js';
import {numberOf} from '../cloudrun/features/public.js';

// Run the actual pages and their shared client. Only wx, navigation and HTTP are simulated.
function client({choice = 0, agree = true, confirmLogout = true, failAfterLogin = false, failPrivacy = false, loginDelay, phoneDelay, duplicatePhone} = {}) {
  const storage = new Map(), sheets = [], dialogs = [], routes = [], logins = [], writes = [];
  const launches = [];
  const consents = new Map([[9, {policy}], [10, {policy}]]);
  let playerId = 9, session;
  const wx = {
    getAccountInfoSync: () => ({miniProgram:{appId:config.appId}}),
    getStorageSync: k => storage.get(k),
    setStorageSync: (k,v) => storage.set(k,v),
    removeStorageSync: k => storage.delete(k),
    navigateTo: ({url}) => routes.push(url),
    switchTab: ({url}) => routes.push(url),
    reLaunch: ({url}) => launches.push(url),
    showToast() {},
    async showActionSheet({itemList}) {
      sheets.push([...itemList]);
      return {tapIndex:choice};
    },
    async showModal({title}) {
      dialogs.push(title);
      if (title === '请核对登记手机号' && duplicatePhone) return duplicatePhone();
      return {confirm:title === '退出登录' ? confirmLogout : agree};
    },
    cloud: {
      async callContainer({path,header,data,method}) {
        if (method === 'POST') writes.push(path);
        const ok = data => ({statusCode:200,data});
        const tokenMatches = session && header.Authorization === 'Bearer ' + session.token;
        const signedIn = tokenMatches && !session.expired && session.owner === playerId;
        const consent = consents.get(playerId);
        const privacyReady = active(consent);
        const expired = {statusCode:401,data:{error:'登录已过期'}};
        if (header.Authorization && !signedIn && path !== '/api/me' && path !== '/api/auth/wechat') return expired;
        switch (path) {
          case '/api/privacy/version': return ok({policy});
          case '/api/privacy':
            if (!signedIn) return expired;
            if (failPrivacy) {
              failPrivacy = false;
              return {statusCode:503,data:{error:'模拟授权信息暂不可用'}};
            }
            return ok({number:numberOf(playerId),accepted:!!consent.age_band,
              age:consent.age_band,ready:privacyReady,checks:[],queue:[]});
          case '/api/meta': return ok({startingLevels:[],wechatPhoneConfigured:true});
          case '/api/clubs': return ok([]);
          case '/api/matches?view=profile&page=1':
          case '/api/club-requests?view=profile&page=1': return ok({items:[],pending:[]});
          case '/api/me':
            if (signedIn && failAfterLogin) {
              failAfterLogin = false;
              return {statusCode:503,data:{error:'模拟账号信息暂不可用'}};
            }
            return ok(signedIn ? {id:playerId,nickname:'模拟球员'+playerId,review_status:'incomplete',privacyReady,cardSummary:{}} : null);
          case '/api/auth/wechat':
            logins.push(data);
            if (loginDelay) await loginDelay;
            if (data.resumePlayer != null) {
              if (!tokenMatches || session.owner !== playerId || data.resumePlayer !== playerId) return expired;
            } else {
              validateConsent(data, (_,message) => { throw Error(message); });
              consent.age_band = data.age;
            }
            session = {owner:playerId, token:logins.length.toString(16).padStart(64,'0')};
            return ok({playerId,sessionToken:session.token,needsProfile:true});
          case '/api/logout':
            if (!signedIn) return expired;
            session = null;
            return ok({ok:true});
          case '/api/auth/wechat-phone':
            if (!signedIn || !privacyReady) return {statusCode:403,data:{error:'未完成授权'}};
            if (phoneDelay) await phoneDelay();
            return ok({phone:'13000000000'});
          case '/api/reapply':
            if (!signedIn || !privacyReady) return {statusCode:403,data:{error:'未完成授权'}};
            if (duplicatePhone && !data.confirm_separate) return ok({needsPhoneConfirmation:true});
            return ok({review_status:'approved'});
          default: throw Error('未模拟的请求 ' + path);
        }
      },
    },
  };

  const {config,api,openProfile,profile,auth,privacy,identity} = loadWechatPages(wx);
  return {
    profile,auth,privacy,identity,sheets,dialogs,routes,logins,writes,consent:consents.get(playerId),
    storage,launches,openProfile,currentPlayerId:api.currentPlayerId,
    switchWechat(id) { playerId = id; },
    expireSession() { session.expired = true; },
  };
}

async function fromProfile(options) {
  const app = client(options);
  await app.profile.refresh();
  await app.profile.wechatLogin();
  return app;
}

test('从「我的」登录，进入参赛登记页并保存，只选一次年龄并确认一次协议', async () => {
  const {auth,sheets,dialogs,logins,writes,routes} = await fromProfile();
  assert.equal(routes.at(-1), '/pages/auth/index');
  await Promise.all([auth.onLoad(),auth.onShow()]);
  assert.equal(auth.data.me?.id, 9);
  assert.equal(auth.data.me.privacyReady, true);
  auth.setData({real_name:'模拟球员',phone:'13000000000'});
  await auth.submitProfile();
  assert.deepEqual(writes, ['/api/auth/wechat', '/api/reapply']);
  assert.equal(logins[0].age, 'adult');
  assert.equal(sheets.length, 1);
  assert.match(sheets[0][0], /已满\s*18/);
  assert.match(sheets[0][1], /14.*17/);
  assert.match(sheets[0][2], /未满\s*14/);
  assert.deepEqual(dialogs, ['隐私政策与服务协议']);
});

test('等待账号状态时以及登录后，登记页都不能再次触发微信登录', async () => {
  const {auth,sheets,dialogs,logins} = await fromProfile();
  const loading = auth.loadInit();
  await auth.handleWechatLogin();
  await loading;
  assert.equal(auth.data.me?.id, 9);
  await auth.handleWechatLogin();
  assert.equal(sheets.length, 1);
  assert.equal(dialogs.length, 1);
  assert.equal(logins.length, 1);
  const template = source('pages/auth/index.wxml');
  assert.match(template, /<view\b[^>]*>微信已登录[^<]*me\.nickname/);
  assert.match(template, /<button\b[^>]*wx:if="{{!me}}"[^>]*bindtap="handleWechatLogin"/);
});

test('登录后账号信息读取失败，只重试读取，不重复征求同意或提交资料', async () => {
  const {auth,sheets,writes} = client({failAfterLogin:true});
  await auth.loadInit();
  await auth.handleWechatLogin();
  assert.equal(auth.data.me, null);
  assert.ok(auth.data.loadError);
  await auth.handleWechatLogin();
  await auth.retryLoad();
  assert.equal(auth.data.me?.id, 9);
  assert.equal(sheets.length, 1);
  assert.deepEqual(writes, ['/api/auth/wechat']);
});

test('游客取号和资料保存回调都不隐式发起登录', async () => {
  const {auth,sheets,writes} = client();
  await auth.loadInit();
  await auth.onGetPhoneNumber({detail:{code:'mock-code'}});
  auth.setData({real_name:'模拟球员',phone:'13000000000'});
  await auth.submitProfile();
  assert.equal(sheets.length, 0);
  assert.deepEqual(writes, []);
});

test('从「我的」重新进入补填资料并取号，沿用登录状态', async () => {
  const {profile,auth,routes,sheets,writes} = await fromProfile();
  await Promise.all([profile.refresh(),profile.wechatLogin()]);
  assert.equal(profile.data.me?.id, 9);
  await profile.wechatLogin();
  profile.handleReviewTap();
  assert.deepEqual(routes, ['/pages/auth/index', '/pages/auth/index']);
  await auth.loadInit();
  await auth.onGetPhoneNumber({detail:{code:'mock-code'}});
  assert.equal(auth.data.phone, '13000000000');
  assert.equal(sheets.length, 1);
  assert.deepEqual(writes, ['/api/auth/wechat','/api/auth/wechat-phone']);
});

test('游客直接进入登记页仍可登录，连续点击仅请求一次', async () => {
  const {auth,sheets,logins} = client();
  await auth.loadInit();
  assert.equal(auth.data.me, null);
  await Promise.all([auth.handleWechatLogin(),auth.handleWechatLogin()]);
  assert.equal(auth.data.me?.id, 9);
  assert.equal(sheets.length, 1);
  assert.equal(logins.length, 1);
});

test('隐私中心在读取中、读取失败和已同意时都不会二次登录或询问年龄', async () => {
  const {privacy,sheets,writes,dialogs} = await fromProfile({failPrivacy:true});
  const tap = action => privacy.act({currentTarget:{dataset:{action}}});
  const loading = privacy.onShow();
  assert.equal(privacy.data.showLogin, false);
  await tap('accept');
  await loading;
  assert.ok(privacy.data.error);
  assert.equal(privacy.data.showLogin, false);
  await tap('accept');
  await tap('login');
  await privacy.refresh();
  assert.equal(privacy.data.state?.accepted, true);
  await tap('accept');
  await tap('login');
  await tap('rights');
  assert.equal(sheets.length, 1);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(writes, ['/api/auth/wechat']);
});

test('隐私中心登录请求未返回时刷新状态，成功后显示本人授权信息并恢复操作', async () => {
  let respond;
  const loginDelay = new Promise(resolve => { respond = resolve; });
  const {privacy,sheets,writes,dialogs,currentPlayerId} = client({loginDelay});
  await privacy.onShow();
  assert.equal(privacy.data.showLogin, true);
  const login = privacy.act({currentTarget:{dataset:{action:'login'}}});
  // Let version checks and consent finish, keeping only the login response pending.
  await new Promise(setImmediate);
  assert.deepEqual(writes, ['/api/auth/wechat']);
  assert.equal(privacy.data.busy, true);
  const refresh = privacy.refresh();
  respond();
  await Promise.all([login,refresh]);
  assert.equal(currentPlayerId(), 9);
  const {busy,showLogin,state} = privacy.data;
  assert.deepEqual({busy,showLogin,number:state?.number,ready:state?.ready},
    {busy:false,showLogin:false,number:'QT-00000009',ready:true});
  assert.equal(sheets.length, 1);
  assert.deepEqual(dialogs, ['隐私政策与服务协议']);
  assert.deepEqual(writes, ['/api/auth/wechat']);
});

test('找回原账号页读取微信状态失败后，只需重试读取', async () => {
  const {identity,sheets,writes} = await fromProfile({failAfterLogin:true});
  await identity.load();
  assert.ok(identity.data.error);
  assert.equal(identity.data.showLogin, false);
  assert.equal(identity.data.eligible, false);
  await identity.login();
  await identity.retry();
  assert.equal(identity.data.eligible, true);
  assert.equal(identity.data.showLogin, false);
  assert.equal(sheets.length, 1);
  assert.deepEqual(writes, ['/api/auth/wechat']);
});

test('14 至 17 周岁同意后仍须监护确认，无需重复选择年龄', async () => {
  const {auth,logins,routes,sheets,consent,writes} = client({choice:1});
  await auth.loadInit();
  await auth.handleWechatLogin();
  assert.equal(logins[0].age, 'teen');
  assert.equal(auth.data.me?.privacyReady, false);
  assert.equal(routes.at(-1), '/pages/privacy/index');
  await auth.onShow();
  assert.equal(auth.data.me?.privacyReady, false);
  await auth.onGetPhoneNumber({detail:{code:'mock-code'}});
  auth.setData({real_name:'模拟球员',phone:'13000000000'});
  await auth.submitProfile();
  assert.deepEqual(writes, ['/api/auth/wechat']);
  consent.guardian = 12;
  await auth.onShow();
  assert.equal(auth.data.me?.privacyReady, true);
  await auth.submitProfile();
  assert.deepEqual(writes, ['/api/auth/wechat','/api/reapply']);
  assert.equal(sheets.length, 1);
  assert.equal(logins.length, 1);
});

test('未满 14 周岁不发起登录，拒绝协议也不发起登录', async () => {
  for (const options of [{choice:2},{choice:0,agree:false}]) {
    const {auth,logins,sheets,dialogs} = client(options);
    await auth.loadInit();
    await auth.handleWechatLogin();
    assert.equal(sheets.length, 1);
    assert.equal(dialogs.length, options.choice === 2 ? 0 : 1);
    assert.equal(logins.length, 0);
    assert.equal(auth.data.me, null);
    assert.match(auth.data.error, options.choice === 2 ? /未满\s*14/ : /未同意/);
  }
});

test('取消退出保留原账号，无需重选年龄或重新登录', async () => {
  const {profile,writes,launches,sheets,currentPlayerId,dialogs} = await fromProfile({confirmLogout:false});
  await profile.refresh();
  await profile.logout();
  assert.equal(dialogs.at(-1), '退出登录');
  assert.equal(currentPlayerId(), 9);
  assert.equal(profile.data.me?.id, 9);
  await profile.refresh();
  assert.equal(profile.data.me?.id, 9);
  assert.deepEqual(launches, []);
  assert.deepEqual(writes, ['/api/auth/wechat']);
  assert.equal(sheets.length, 1);
});

test('确认退出清空账号与导航状态，同一微信重新登录只确认一次年龄与协议', async () => {
  const {profile,storage,launches,currentPlayerId,openProfile,writes,sheets,dialogs} = await fromProfile();
  await profile.refresh();
  assert.equal(profile.data.me?.id, 9);
  storage.set('pingpang-font','large');
  storage.set('ranking-range-v1-9',{region:['模拟地区']});
  profile.myClubs();
  profile.myEvents();
  await profile.logout();
  assert.equal(currentPlayerId(), null);
  assert.equal(profile.data.me, null);
  assert.deepEqual([...storage], [['pingpang-font','large']]);
  assert.deepEqual(launches, ['/pages/profile/index']);

  const next = openProfile();
  await next.refresh();
  assert.equal(next.data.loadError, '');
  assert.equal(next.data.me, null);
  assert.deepEqual(writes, ['/api/auth/wechat','/api/logout']);
  await next.wechatLogin();
  await next.refresh();
  assert.equal(next.data.me?.id, 9);
  assert.equal(currentPlayerId(), 9);
  assert.deepEqual(writes, ['/api/auth/wechat','/api/logout','/api/auth/wechat']);
  assert.equal(sheets.length, 2);
  assert.deepEqual(dialogs, ['隐私政策与服务协议','退出登录','隐私政策与服务协议']);
});

test('微信身份改变时终止原会话，旧资料页的延迟操作不得写入新账号', async () => {
  const {auth,profile,switchWechat,currentPlayerId,openProfile,launches,writes,logins,sheets} = await fromProfile();
  await auth.loadInit();
  assert.equal(auth.data.me?.id, 9);
  auth.setData({real_name:'原用户草稿',phone:'13000000000'});
  switchWechat(10);
  await profile.refresh();
  assert.equal(currentPlayerId(), null);
  assert.deepEqual(launches, ['/pages/profile/index']);
  assert.equal(logins[1].resumePlayer, 9);
  assert.equal(sheets.length, 1);

  const next = openProfile();
  await next.refresh();
  assert.equal(next.data.loadError, '');
  assert.equal(next.data.me, null);
  await next.wechatLogin();
  await next.refresh();
  assert.equal(next.data.me?.id, 10);
  assert.equal(currentPlayerId(), 10);
  assert.equal(sheets.length, 2);
  await auth.onGetPhoneNumber({detail:{code:'old-callback'}});
  await auth.submitProfile();
  assert.deepEqual(writes, ['/api/auth/wechat','/api/auth/wechat','/api/auth/wechat']);
});

test('账号切换后若登记页被复用，不显示上一账号未提交的姓名、电话、地区和俱乐部',async()=>{
  const {auth,profile,switchWechat,openProfile}=await fromProfile();
  await auth.onLoad();
  auth.setData({real_name:'甲的草稿',phone:'13000000000',nickname:'甲的昵称',gender:'F',city:'测试市',
    region:['测试省','测试市','测试区'],regionText:'测试省 · 测试市 · 测试区',initial_rating:1350,
    club_id:3,clubDisplay:'甲的球馆'});
  switchWechat(10);
  await profile.refresh();
  const next=openProfile();
  await next.refresh();
  await next.wechatLogin();
  await auth.onShow();
  assert.equal(auth.data.me?.id,10);
  for (const key of ['real_name','phone','city','regionText','club_id','clubDisplay']) assert.equal(auth.data[key],'',key);
  assert.equal(auth.data.nickname,'模拟球员10');
  assert.equal(auth.data.region.length,0);
  assert.equal(auth.data.gender,'M');
  assert.equal(auth.data.initial_rating,1100);
});

test('微信取号回包较慢时，保留用户新输入的号码，拒绝时也可手填',async()=>{
  const waiting=Promise.withResolvers(), arrived=Promise.withResolvers();
  const {auth,writes}=await fromProfile({phoneDelay:()=>{arrived.resolve();return waiting.promise;}});
  await auth.onLoad();
  await auth.onGetPhoneNumber({detail:{}});
  assert.deepEqual(writes,['/api/auth/wechat']);
  const pending=auth.onGetPhoneNumber({detail:{code:'synthetic-code'}});
  await arrived.promise;
  auth.onInput({currentTarget:{dataset:{key:'phone'}},detail:{value:'13000000099'}});
  waiting.resolve();
  await pending;
  assert.equal(auth.data.busy,false);
  assert.equal(auth.data.phone,'13000000099');
  assert.deepEqual(writes,['/api/auth/wechat','/api/auth/wechat-phone']);
});

test('确认独立登记时切换账号，旧弹窗不能代新账号提交资料', async()=>{
  const choice=Promise.withResolvers(), opened=Promise.withResolvers();
  const {auth,profile,switchWechat,openProfile,writes}=await fromProfile({duplicatePhone:()=>{
    opened.resolve();
    return choice.promise;
  }});
  await auth.onLoad();
  auth.setData({real_name:'模拟甲',phone:'13000000098'});
  const pending=auth.submitProfile();
  await opened.promise;
  switchWechat(10);
  await profile.refresh();
  const next=openProfile();
  await next.refresh();
  await next.wechatLogin();
  await auth.onShow();
  assert.equal(auth.data.me?.id,10);
  choice.resolve({confirm:true});
  await pending;
  assert.equal(writes.filter(s=>s==='/api/reapply').length,1);
});

test('同账号多页同时过期仅静默续期一次，不再弹出年龄和协议', async () => {
  const {profile,auth,expireSession,launches,sheets,dialogs,logins} = await fromProfile();
  expireSession();
  await Promise.all([profile.refresh(),auth.loadInit()]);
  assert.equal(profile.data.me?.id, 9);
  assert.equal(auth.data.me?.id, 9);
  assert.equal(logins.length, 2);
  assert.deepEqual({...logins[1]}, {resumePlayer:9});
  assert.equal(sheets.length, 1);
  assert.deepEqual(dialogs, ['隐私政策与服务协议']);
  assert.deepEqual(launches, []);
});

test('保存时会话过期，续期后等待用户核对再提交，不自动重发资料', async () => {
  const {auth,sheets,writes,expireSession,routes} = await fromProfile();
  await auth.loadInit();
  auth.setData({real_name:'模拟球员',phone:'13000000000'});
  expireSession();
  await auth.submitProfile();
  assert.match(auth.data.error, /核对.*再提交/);
  assert.equal(auth.data.real_name, '模拟球员');
  assert.deepEqual(writes, ['/api/auth/wechat','/api/reapply','/api/auth/wechat']);
  assert.equal(routes.at(-1), '/pages/auth/index');
  await auth.submitProfile();
  assert.equal(auth.data.error, '');
  assert.equal(routes.at(-1), '/pages/events/index');
  assert.equal(writes.filter(p => p === '/api/reapply').length, 2);
  assert.equal(sheets.length, 1);
});
