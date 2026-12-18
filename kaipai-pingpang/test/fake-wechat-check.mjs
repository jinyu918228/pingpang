// Loaded with --import only in the disposable API child. No network fallback.
import assert from 'node:assert/strict';

assert.ok(process.connected && process.send);
assert.equal(process.env.HOST, '127.0.0.1');
assert.match(process.env.MYSQL_ADDRESS, /^127\.0\.0\.1:\d+$/);
assert.ok(process.env.WECHAT_SECRET === 'offline-check-only');

let next = 0;
const pending = new Map();
process.on('message', ({ id, suggest }) => {
  assert.ok(['review', 'risky', 'pass'].includes(suggest) && pending.has(id));
  pending.get(id)(suggest);
});

async function offline(url, options) {
  assert.equal(options.method, 'POST');
  const body = JSON.parse(options.body);
  if (url === 'https://api.weixin.qq.com/cgi-bin/stable_token') {
    assert.deepEqual(body, {
      appid: process.env.WECHAT_APPID, secret: 'offline-check-only',
      grant_type: 'client_credential', force_refresh: false,
    });
    return Response.json({ access_token: 'offline-token' });
  }
  assert.ok(url === 'https://api.weixin.qq.com/wxa/msg_sec_check?access_token=offline-token');
  assert.deepEqual(Object.keys(body).sort(), ['content', 'openid', 'scene', 'version']);
  assert.match(body.openid, /^synthetic-races-/);
  assert.equal(body.scene, 1);
  assert.equal(body.version, 2);
  const id = ++next;
  const suggest = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('检测回包超时')), 3500);
    pending.set(id, value => { clearTimeout(timer); resolve(value); });
    process.send({ id, openid: body.openid, text: body.content.trim() });
  }).finally(() => pending.delete(id));
  return Response.json({ errcode: 0, result: { suggest } });
}

// inspectText catches transport errors and falls back to manual review. Make
// unexpected calls visible to the harness even when the service catches them.
Object.defineProperty(globalThis, 'fetch', {
  configurable: false, writable: false,
  value: (...args) => offline(...args).catch(error => {
    process.send({ unexpected: true });
    throw error;
  }),
});
