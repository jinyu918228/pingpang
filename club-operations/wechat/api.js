const { apiBase, cloudEnv, cloudService } = require('./config');

const AUTH_PATHS = ['login', 'register', 'auth/wechat'];

const sessionKey = cloudEnv ? 'clubSession:' + cloudEnv + ':' + cloudService : 'clubSession';
const ownerKey=sessionKey+':owner';
let refreshing;
let accountRevision = 0;

function changeAccount(){
  accountRevision++;
  refreshing=null;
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

const policy='2.0.3';
let compatible;
async function request(path, data, renewed=false) {
  const initialRevision=accountRevision;
  if(path!=='privacy/version'&&!compatible){
    const version=await request('privacy/version').catch(()=>null);
    if(version?.policy!==policy)throw Error('隐私服务暂不可用，请稍后重试或联系平台');
    if(initialRevision!==accountRevision)throw Error('账号已切换，请重新加载');
    compatible=true;
  }
  const revision=accountRevision;
  if (refreshing && path!=='privacy/version' && !AUTH_PATHS.includes(path) && path!=='logout') {
    await refreshing;
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (data!==undefined) throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
  const session = path==='privacy/version'?null:wx.getStorageSync(sessionKey);
  const method = data === undefined ? 'GET' : 'POST';
  const header = { 'content-type': 'application/json' };
  let response;
  if (cloudEnv) {
    if (!wx.cloud || !wx.cloud.callContainer) throw new Error('请更新微信后再访问赛事服务');
    header['X-WX-SERVICE'] = cloudService;
    header['X-Club-Client'] = 'miniprogram';
    if (session) header.Authorization = 'Bearer ' + session;
    try {
      response = await wx.cloud.callContainer({
        config: { env: cloudEnv }, path: '/api/' + path, method, header, data
      });
    } catch {
      throw new Error('云端赛事服务连接失败，请下拉刷新重试');
    }
  } else {
    header['X-Club-Client'] = 'miniprogram';
    if (session) header.Authorization = 'Bearer ' + session;
    response = await new Promise((resolve, reject) => wx.request({
      url: apiBase + path, method, header, data, success: resolve,
      fail() { reject(new Error('连接失败，请检查服务地址和网络后下拉刷新')); }
    }));
  }
  // Renew only a session that was already present. Never repeat a write
  // implicitly, especially after changing the signed-in WeChat account.
  const expired=response.statusCode===401 || (path==='me' && response.statusCode===200 && !response.data);
  if (session && expired && !AUTH_PATHS.includes(path) && path!=='logout' && path!=='identity/link') {
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (wx.getStorageSync(sessionKey)===session) {
      if (renewed || (!cloudEnv && !wx.login)) {
        expireSession(session,revision);
        throw Error('登录已过期，请重新登录');
      }
      if (!refreshing) {
        const resumePlayer=wx.getStorageSync(ownerKey)||0;
        refreshing=request.wechatLogin({resumePlayer}).catch(err=>{
          expireSession(session,revision);
          throw err;
        }).finally(()=>{if (revision===accountRevision) refreshing=null;});
      }
      await refreshing;
    }
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (method==='GET' && !renewed && wx.getStorageSync(sessionKey)) return request(path,undefined,true);
    throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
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
    throw new Error((response.data && response.data.error) || '请求失败，请刷新重试');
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
      wx.setStorageSync(sessionKey, token);
      const safe = { ...response.data };
      delete safe.sessionToken;
      return safe;
    }
    if (cloudEnv) {
      throw new Error('登录会话无效，请核对云端服务版本');
    }
    const headers = response.header || {};
    const cookies = [].concat(response.cookies || [], headers['Set-Cookie'] || headers['set-cookie'] || []);
    const cookie = cookies.join('; ').match(/(?:^|[;,]\s*)club_session=([a-f0-9]{64})/);
    if (cookie) wx.setStorageSync(sessionKey, 'club_session=' + cookie[1]);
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

request.wechatLogin = async function wechatLogin(extra = {}) {
  if(extra.resumePlayer==null&&!extra.rightsOnly){
    extra=await request.agreement();
  }
  if (cloudEnv) return request('auth/wechat', extra);
  const revision=accountRevision;
  const code = await new Promise((resolve, reject) => {
    if (!wx.login) return reject(new Error('当前环境不支持微信登录'));
    wx.login({
      success(res) {
        if (res && res.code) resolve(res.code);
        else reject(new Error('未能获取微信登录凭证'));
      },
      fail() {
        reject(new Error('微信登录调起失败，请重试'));
      },
    });
  });
  if(revision!==accountRevision) throw Error('账号已切换，请重新加载');
  return request('auth/wechat', { code, ...extra });
};

request.agreement=async function(){
  const choice=await wx.showActionSheet({itemList:['已满 18 周岁','14 至 17 周岁','未满 14 周岁','查看隐私政策与服务协议']}).catch(()=>null);
  if(!choice)throw Error('已取消，可继续浏览');
  if(choice.tapIndex===3){wx.navigateTo({url:'/pages/privacy/index'});throw Error('请阅读后再操作');}
  if(![0,1].includes(choice.tapIndex))throw Error('未满14周岁暂不开放注册和参赛');
  const teen=choice.tapIndex===1;
  const result=await wx.showModal({title:'隐私政策与服务协议',content:
    '徐州卡派商贸有限公司通过微信身份识别账号并保存登录状态。参赛登记用于核验身份和计分，个人榜单默认关闭。正式赛展示比分，未授权公开战绩时每场赛事使用独立的匿名编号。'+
    (teen?'14至17周岁需监护人另行确认。':'')+'请先阅读隐私中心的政策与协议，确认年龄属实并同意后继续。',confirmText:'同意继续',cancelText:'暂不同意'});
  if(!result.confirm)throw Error('未同意，可继续浏览');
  return {policy,agree:true,age:teen?'teen':'adult'};
};
module.exports = request;
