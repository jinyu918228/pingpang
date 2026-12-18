import target from './target.json' with {type:'json'};

function checkEnvironment(env) {
  // The local harness and offline command-line tools have no CloudRun variable.
  if (env.CBR_ENV_ID !== undefined && env.CBR_ENV_ID !== target.cloudEnv) {
    throw Error('当前云环境与部署包不匹配，已停止连接');
  }
}

// This also guards the command-line administrator and audit tools before they open a pool.
export function checkDatabase(env) {
  checkEnvironment(env);
  if (env.DATABASE_URL || env.MYSQL_DATABASE !== target.database ||
      env.MYSQL_USERNAME !== target.dbUser || !env.MYSQL_PASSWORD ||
      !/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(env.MYSQL_ADDRESS || '')) {
    throw Error(`${target.displayName}只允许独立库和专用账号，请检查 MYSQL_* 并移除 DATABASE_URL`);
  }
}

export function checkServer(env) {
  checkEnvironment(env);
  if (env.WECHAT_APPID !== target.appId || env.NODE_ENV !== 'production' ||
      env.WECHAT_TRUST_CLOUD_IDENTITY !== 'true' || env.DEV_WECHAT_LOGIN !== 'false' ||
      env.COOKIE_SECURE !== 'true' || env.PINGPANG_VERIFY_UPGRADE === '1') {
    throw Error(`请核对${target.displayName} AppID、私有云网关和生产安全设置`);
  }
}

// Only enable this service behind the private WeChat gateway. Headers alone are not authentication.
export function checkGateway(headers, path, token, fail) {
  if (headers['x-wx-appid'] !== target.appId ||
      (headers['x-wx-from-appid'] && headers['x-wx-from-appid'] !== target.appId)) {
    fail(403, `请从${target.displayName}访问`);
  }
  if ((token || path === '/api/auth/wechat' || path === '/api/identity/link') &&
      !headers['x-wx-openid']?.trim()) {
    fail(401, `未获取到微信身份，请重新进入${target.displayName}`);
  }
}
