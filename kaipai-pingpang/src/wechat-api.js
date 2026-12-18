// Server-side only. Do not log a URL, credential, code, payload or WeChat reply.
// Only this module determines whether a token is usable for either service.
export async function wechatPost(endpoint, payload, send = fetch) {
  const signal = AbortSignal.timeout(4000);
  try {
    const response = await send('https://api.weixin.qq.com/' + endpoint, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload), redirect: 'error', signal
    });
    if (!response.ok || response.redirected) return null;
    return await response.json();
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError' || error instanceof TypeError) return null;
    throw error;
  }
}

export async function stableToken(appid, secret, send = fetch) {
  if (!appid || !secret?.trim()) return null;
  const credential = await wechatPost('cgi-bin/stable_token', {
    grant_type: 'client_credential', appid, secret, force_refresh: false
  }, send);
  const access = credential?.access_token;
  if (typeof access !== 'string' || !access || /\s/.test(access) ||
      (credential.errcode !== undefined && credential.errcode !== 0) ||
      (credential.expires_in !== undefined && (!Number.isSafeInteger(credential.expires_in) || credential.expires_in < 1))) {
    return null;
  }
  return access;
}
