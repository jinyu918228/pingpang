const { appId, cloudEnv, cloudService, checkAccount } = require('./config');

const AUTH_PATHS = ['login', 'register', 'auth/wechat'];

const sessionKey = 'clubSession:' + appId + ':' + cloudEnv + ':' + cloudService;
const ownerKey=sessionKey+':owner';
const rightsKey=sessionKey+':rights';
let refreshing;
let notice,foreground;
let accountRevision = 0;
let renewalFailures = 0;

function changeAccount(){
  accountRevision++;
  refreshing=null;
  notice=foreground=null;
  wx.removeStorageSync(rightsKey);
}

function clearSession(){
  changeAccount();
  const owner=wx.getStorageSync(ownerKey);
  if(owner)wx.removeStorageSync('ranking-range-v1-'+owner);
  wx.removeStorageSync(sessionKey);
  wx.removeStorageSync(ownerKey);
}

function expireSession(session,revision){
  // A late failure from an old page must not clear a later login.
  if (revision!==accountRevision || session!==wx.getStorageSync(sessionKey)) return;
  clearSession();
  for(const key of ['draw-focus-event','publish-club-id','my-clubs','my-events']) wx.removeStorageSync(key);
  // Tab pages keep forms and authorizations in memory even when hidden.
  if (wx.reLaunch) wx.reLaunch({url:'/pages/profile/index'});
}

const policy='2.0.4';
const changes='手选地区还用于同城筛选、入驻核对和城市统计。搜索词发到云端查找相关内容。认证和成绩申诉原件在最终办结满30天后清理。';
// Concurrent startup reads share one check. Cache only a verified version.
let policyCheck, lastReachable;
// A foreground page can sit idle through a service restart. Share the anonymous
// version read before allowing the first action, without sending its payload.
// Three observed container init-to-listen intervals were 30s. Only a cold
// startup shares the longer window. An active session gets one short retry.
const readDelays = [800, 2200, 4000, 5000, 8000, 12000];
const quietMs = 5 * 60 * 1000;
const probeDelays = [...readDelays, 13000];
const wakeRead = /^(?:privacy\/status|meta|me|(?:official|draw)\/\d+|matches\?eventId=\d+)$/;
function verifyPolicy() {
  if (!policyCheck) {
    policyCheck = request('privacy/version').then(version => {
      if (!version?.policy) throw Error('暂时无法核对隐私协议，请稍后重试');
      if (version.policy !== policy) throw Error('隐私协议版本不匹配，请更新小程序或联系平台');
    }).catch(error => {
      policyCheck = null;
      throw error;
    });
  }
  return policyCheck;
}

function connectionError(message) {
  return Object.assign(new Error(message), {temporaryConnectionFailure:true});
}

// One decision per account and policy, including simultaneous page requests.
// Late responses to earlier reads can share the completed decision.
function confirmChanges(state){
  const revision=accountRevision,session=wx.getStorageSync(sessionKey);
  const {playerId,previousPolicy,age}=state;
  function checkOwner(){
    const owner=wx.getStorageSync(ownerKey);
    if(!session || !playerId || (owner && owner!==playerId) || revision!==accountRevision ||
       wx.getStorageSync(sessionKey)!==session)throw Error('账号已变化，请重新核对');
  }
  checkOwner();
  if(state.policy!==policy || !previousPolicy || !['adult','teen'].includes(age))
    throw Error('隐私协议版本不匹配，请更新小程序或联系平台');
  if(notice && notice.owner===playerId && notice.previous===previousPolicy)return notice.decision;
  const task={owner:playerId,previous:previousPolicy,pending:true};
  notice=task;
  task.decision=(async()=>{
    const choice=await wx.showModal({
      title:'隐私政策更新 · '+policy,
      content:changes+(age==='teen'?'参赛前需监护人重新确认。':'公开战绩需另行授权。')+
        '同意新版政策与协议后可继续使用账号。暂不同意可浏览公开内容，并在「我的」隐私中心查看全文和管理原资料。',
      confirmText:'同意继续',cancelText:'暂不同意'
    });
    checkOwner();
    if(typeof choice.confirm!=='boolean'&&!choice.cancel)throw Error('尚未确认，请重试');
    const agree=choice.confirm===true;
    const decision={policy,previousPolicy,playerId,agree};
    if(!agree){
      // Send once with the old token. Never wait for a reply or renew it before local sign-out.
      checkAccount();
      const receipt=send('privacy/decision','POST',session,decision).catch(()=>null);
      expireSession(session,revision);
      const signedOut=accountRevision;
      const response=await receipt;
      if(signedOut!==accountRevision || wx.getStorageSync(sessionKey))throw Error('账号已变化，请重新核对');
      if(!response?.statusCode)throw Error('网络中断，本机已退出，云端结果未确认');
      if(response.statusCode!==200 || response.data?.ok!==true)throw Error('本机已退出，云端结果未确认');
      throw Error('暂不同意，已切换为游客');
    }
    const result=await request('privacy/decision',decision);
    checkOwner();
    if(!result?.ok)throw Error('未能确认协议，请重试');
    wx.removeStorageSync(rightsKey);
    task.pending=false;
    return true;
  })().catch(err=>{
    if(notice===task)notice=null;
    throw err;
  });
  return task.decision;
}

async function send(path,method,session,data){
  const header={'content-type':'application/json','X-WX-SERVICE':cloudService,'X-Club-Client':'miniprogram'};
  if(session)header.Authorization='Bearer '+session;
  return wx.cloud.callContainer({config:{env:cloudEnv},path:'/api/'+path,method,header,data});
}

async function request(path, data, renewed=false, afterNotice=false) {
  checkAccount();
  const initialRevision=accountRevision;
  const versionRead = path === 'privacy/version' && data === undefined;
  if (!versionRead) {
    const idle = lastReachable != null && Date.now()-lastReachable >= quietMs;
    if (idle) {
      lastReachable = null;
      policyCheck = null;
    }
    await verifyPolicy();
    if(initialRevision!==accountRevision)throw Error('账号已切换，请重新加载');
  }
  const business=!/^privacy(?:\/|$)/.test(path) && !AUTH_PATHS.includes(path) && path!=='logout';
  const readingPrivacy=path==='privacy' && data===undefined;
  const gate=foreground || (notice?.pending && notice.decision);
  if((business || readingPrivacy) && gate){
    // A privacy page opening in parallel must display the new decision.
    // Preserve access to rights if the foreground status check fails.
    const changed=await (readingPrivacy?gate.catch(()=>false):gate);
    if(initialRevision!==accountRevision)throw Error('账号已切换，请重新加载');
    if(changed && data!==undefined)throw Error('协议已更新，请核对后重新提交');
  }
  const revision=accountRevision;
  const priorFailures=renewalFailures;
  if (refreshing && path!=='privacy/version' && !AUTH_PATHS.includes(path) && path!=='logout') {
    await refreshing;
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (data!==undefined) throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
  const session = path==='privacy/version'?null:wx.getStorageSync(sessionKey);
  const method = data === undefined ? 'GET' : 'POST';
  let response;
  if (!wx.cloud || !wx.cloud.callContainer) throw new Error('请更新微信后再访问赛事服务');
  // Retry only named reads. Never replay a POST, even if the reply was lost.
  const currentEvents = /^events\?view=current(?:&focus=\d+)?$/.test(path);
  const retryRead = method === 'GET' && (versionRead || currentEvents || wakeRead.test(path));
  const started = Date.now();
  const cold = lastReachable == null || started-lastReachable >= quietMs;
  const probing = cold && versionRead;
  const delays = probing ? probeDelays : readDelays;
  const windowMs = probing ? 45000 : 32000;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await send(path,method,session,data);
    } catch (err) {
      // Only classify a known signal. Never show raw gateway or SDK messages.
      const sdkStart = /\bSERVICE_NOT_READY\b/.test(String(err?.errMsg || err?.message || ''));
      response = sdkStart
        ? {statusCode:503, data:{code:'SERVICE_NOT_READY'}} : null;
    }
    // Only this anonymous GET has a constant answer and no business side effects.
    // Unknown 5xx bodies must not suppress recovery. Explicit refusals still stop.
    const gateway = probing && [500,502,503,504].includes(response?.statusCode)
      && !response?.data?.code;
    if (path==='auth/wechat' && data?.resumePlayer!=null && response?.statusCode===500) {
      throw connectionError('登录状态暂时无法核对，请重新加载');
    }
    const unavailable = gateway || !response?.statusCode || [502,503,504].includes(response.statusCode);
    if (!unavailable) {
      if (response.statusCode >= 200 && response.statusCode < 300) lastReachable = Date.now();
      break;
    }
    const interrupted = response?.statusCode===503 && response?.data?.code==='TEMPORARY_CONNECTION';
    const starting = response?.data?.code==='SERVICE_NOT_READY' || response?.data?.error==='SERVICE_NOT_READY';
    const transient = interrupted || starting || gateway || (!response?.data?.error && !(probing && response?.data?.code));
    const remaining = windowMs - (Date.now()-started);
    if (retryRead && transient && attempt < (cold || starting ? delays.length : 1) && remaining > 0) {
      if (attempt===1) wx.showToast?.({title:'正在连接赛事服务，首次启动可能需要约 45 秒',icon:'none',duration:3000});
      await new Promise(resolve => setTimeout(resolve, Math.min(delays[attempt],remaining)));
      checkAccount();
      if (revision !== accountRevision || (!versionRead && session !== wx.getStorageSync(sessionKey))) {
        throw Error('登录状态已更新，请重新加载');
      }
      // The OS may suspend a scheduled callback while the app is in the background.
      if (Date.now()-started < windowMs+3000) continue;
    }
    const stage = starting ? '服务启动中' : interrupted ? '服务连接中断' :
      response?.statusCode ? '网关 '+response.statusCode : '未收到响应';
    if (method==='POST' && transient) {
      throw Object.assign(connectionError('云端连接失败（'+stage+'），提交结果未确认，请先刷新核对，勿重复提交'),{uncertainWrite:true});
    }
    if (starting) throw connectionError('赛事服务仍在启动，请稍后下拉刷新');
    if (probing && transient) throw connectionError('暂时无法连接赛事服务，未能核对隐私协议，请稍后重新加载');
    if (versionRead && response?.statusCode) throw Error('暂时无法核对隐私协议，请稍后重试');
    const reason = versionRead ? '未能核对隐私协议' : path === 'me' ? '未能读取账号信息' :
      currentEvents ? '未能加载近期赛事' : path.startsWith('official/') ? '未能读取现场分工' :
      path.startsWith('draw/') ? '未能读取赛程' : '请检查网络';
    throw connectionError(response?.data?.error || '云端连接失败（'+stage+'），' + reason + '，请稍后重试');
  }
  if (versionRead && response?.statusCode !== 200) {
    if ([401,403].includes(response?.statusCode)) throw Error('隐私服务访问受限，请联系平台');
    throw Error('暂时无法核对隐私协议，请稍后重试');
  }
  // Renew only a session that was already present. Never repeat a write
  // implicitly, especially after changing the signed-in WeChat account.
  const expired=response.statusCode===401 || (path==='me' && response.statusCode===200 && !response.data);
  if (session && expired && !AUTH_PATHS.includes(path) && path!=='logout' && path!=='identity/link') {
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (wx.getStorageSync(sessionKey)===session) {
      if (renewed) {
        expireSession(session,revision);
        throw Error('登录已过期，请重新登录');
      }
      if (!refreshing) {
        // A slower 401 from the same page must not start a second failed renewal.
        if (priorFailures !== renewalFailures) throw connectionError('登录状态暂时无法核对，请重新加载');
        const resumePlayer=wx.getStorageSync(ownerKey)||0;
        refreshing=request.wechatLogin({resumePlayer}).catch(err=>{
          if (err.temporaryConnectionFailure && revision===accountRevision) renewalFailures++;
          else expireSession(session,revision);
          throw err;
        }).finally(()=>{if (revision===accountRevision) refreshing=null;});
      }
      await refreshing;
    }
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (method==='GET' && !renewed && wx.getStorageSync(sessionKey)) return request(path,undefined,true,afterNotice);
    throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
  if(business && session && response.statusCode===428 && response.data?.code==='POLICY_REQUIRED' && !afterNotice){
    if(revision!==accountRevision || session!==wx.getStorageSync(sessionKey))throw Error('账号已变化，请重新加载');
    if(wx.getStorageSync(rightsKey))throw Error('请在隐私中心确认协议或退出后继续浏览');
    await confirmChanges(response.data);
    if(revision!==accountRevision)throw Error('账号已切换，请重新加载');
    if(method==='GET')return request(path,undefined,renewed,true);
    throw Error('协议已更新，请核对后重新提交');
  }
  if(path==='privacy/accept' && response.statusCode===200 && revision===accountRevision)wx.removeStorageSync(rightsKey);
  if(['privacy/withdraw','privacy/close','privacy/delete'].includes(path)&&response.statusCode===200){
    if(revision!==accountRevision)throw Error('账号已切换');
    expireSession(session,revision);
    return {ok:true};
  }
  if (path==='logout' && (expired || response.statusCode===200)) {
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    clearSession();
    return {ok:true};
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw Object.assign(new Error((response.data && response.data.error) || '请求失败，请刷新重试'),{statusCode:response.statusCode});
  }
  if (AUTH_PATHS.includes(path)) {
    if (revision!==accountRevision) throw Error('登录状态已改变，请重新登录');
    const token = response.data && response.data.sessionToken;
    const playerId=response.data && response.data.playerId;
    if (data?.resumePlayer!=null) {
      if (!playerId || (data.resumePlayer && playerId!==data.resumePlayer)) throw Error('账号已变化，请重新微信登录');
    } else changeAccount();
    if (token && /^[a-f0-9]{64}$/.test(token)) {
      if (playerId) wx.setStorageSync(ownerKey,playerId);
      else wx.removeStorageSync(ownerKey);
      if(data?.rightsOnly)wx.setStorageSync(rightsKey,true);
      wx.setStorageSync(sessionKey, token);
      const safe = { ...response.data };
      delete safe.sessionToken;
      return safe;
    }
    throw new Error('登录会话无效，请核对云端服务版本');
  }

  if(revision!==accountRevision && !AUTH_PATHS.includes(path)) throw Error('账号已切换，请重新加载');
  if (path==='me' && response.data?.id && session===wx.getStorageSync(sessionKey)) {
    const previous=request.currentPlayerId();
    if (previous && previous!==response.data.id) {
      expireSession(session,revision);
      throw Error('账号已变化，请重新微信登录');
    }
    wx.setStorageSync(ownerKey,response.data.id);
  }
  return response.data;
}

request.currentPlayerId = () => (wx.getStorageSync(sessionKey) && wx.getStorageSync(ownerKey)) || null;

// An explicit sign-out or new login invalidates drafts even for the same player.
request.accountGuard = id => {
  const revision=accountRevision;
  return () => !!id && revision===accountRevision && request.currentPlayerId()===id;
};

request.checkUpdates=async function(){
  checkAccount();
  if(foreground)return foreground;
  policyCheck=null;
  if(!wx.getStorageSync(sessionKey) || wx.getStorageSync(rightsKey))return;
  const rev=accountRevision;
  const task=request('privacy/status').then(async state=>{
    if(rev!==accountRevision)throw Error('账号已变化，请重新加载');
    if(state?.policy!==policy)throw Error('隐私协议版本不匹配，请更新小程序或联系平台');
    if(!state.needsConfirmation)return false;
    await confirmChanges(state);
    return true;
  });
  foreground=task;
  try{return await task;}
  finally{if(foreground===task)foreground=null;}
};

request.wechatLogin = async function wechatLogin(extra = {}) {
  checkAccount();
  if(extra.resumePlayer==null&&!extra.rightsOnly){
    const revision = accountRevision;
    await verifyPolicy();
    if (revision !== accountRevision) throw Error('账号已切换，请重新加载');
    extra=await request.agreement();
    if (revision !== accountRevision) throw Error('账号已切换，请重新加载');
  }
  return request('auth/wechat', extra);
};

request.agreement=async function(age){
  const choice=age==='teen'||age==='adult'?{tapIndex:age==='teen'?1:0}:
    await wx.showActionSheet({itemList:['已满 18 周岁','14 至 17 周岁','未满 14 周岁','查看隐私政策与服务协议']}).catch(()=>null);
  if(!choice)throw Error('已取消，可继续浏览');
  if(choice.tapIndex===3){wx.navigateTo({url:'/pages/privacy/index'});throw Error('请阅读后再操作');}
  if(![0,1].includes(choice.tapIndex))throw Error('未满14周岁暂不开放注册和参赛');
  const teen=choice.tapIndex===1;
  const result=await wx.showModal({title:'隐私政策与服务协议',content:
    '徐州卡派商贸有限公司通过微信身份识别账号并保存登录状态。参赛登记用于核验身份和计分，个人榜单默认关闭。正式赛展示比分，未授权公开战绩时每场赛事使用独立的匿名编号。'+
    (teen?'14至17周岁需监护人另行确认。':'')+changes+'请先阅读隐私中心的政策与协议，确认年龄属实并同意后继续。',confirmText:'同意继续',cancelText:'暂不同意'});
  if(!result.confirm)throw Error('未同意，可继续浏览');
  return {policy,agree:true,age:teen?'teen':'adult'};
};
module.exports = request;
