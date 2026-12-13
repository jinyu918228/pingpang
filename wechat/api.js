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

async function request(path, data, renewed=false) {
  const revision=accountRevision;
  if (refreshing && !AUTH_PATHS.includes(path) && path!=='logout') {
    await refreshing;
    if (revision!==accountRevision) throw Error('账号已切换，请重新加载');
    if (data!==undefined) throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
  const session = wx.getStorageSync(sessionKey);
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

module.exports = request;
