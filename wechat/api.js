const { apiBase, cloudEnv, cloudService } = require('./config');

const AUTH_PATHS = ['login', 'register', 'auth/wechat'];

let refreshing;
async function request(path, data, renewed=false) {
  const sessionKey = cloudEnv ? 'clubSession:' + cloudEnv + ':' + cloudService : 'clubSession';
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
  if(cloudEnv && session && !renewed && !AUTH_PATHS.includes(path) && path!=='logout' &&
      (response.statusCode===401 || (path==='me' && response.statusCode===200 && !response.data))) {
    if(wx.getStorageSync(sessionKey)===session) {
      if(!refreshing)refreshing=request.wechatLogin().finally(()=>{refreshing=null;});
      await refreshing;
    }
    if(method==='GET')return request(path,undefined,true);
    throw Error('登录状态已更新，请核对本人资料及当前进度后再提交');
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error((response.data && response.data.error) || '请求失败，请刷新重试');
  }
  if (AUTH_PATHS.includes(path)) {
    const token = response.data && response.data.sessionToken;
    if (token && /^[a-f0-9]{64}$/.test(token)) {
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
  if (path === 'logout') wx.removeStorageSync(sessionKey);
  return response.data;
}

request.wechatLogin = async function wechatLogin(extra = {}) {
  if (cloudEnv) return request('auth/wechat', extra);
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
  return request('auth/wechat', { code, ...extra });
};

module.exports = request;
