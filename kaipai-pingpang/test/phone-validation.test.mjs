// Exercise the generated server entry point with synthetic gateway, DB and WeChat replies.
// No environment variables, driver, credentials or network sockets from the real service.
import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const appid = 'offline-app', secret = 'offline-secret', access = 'offline+/=';
const session = 'b'.repeat(64), owner = 'simulated-player', code = 'simulated-once';
const number = '13000000001';
const tokenCases = ['token-error', 'token-empty', 'token-wrong-type', 'token-expired', 'token-http',
  'token-redirect', 'token-timeout'];
const phoneCases = ['phone-error', 'phone-no-status', 'phone-no-mark', 'phone-app', 'phone-country',
  'phone-malformed', 'phone-object', 'phone-number', 'phone-http', 'phone-redirect', 'phone-timeout'];

if (process.argv[2] === '--offline-phone') {
  await runFixture();
} else {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--offline-phone'], {
    timeout:10000, encoding:'utf8', env:{
      NODE_ENV:'production', WECHAT_TRUST_CLOUD_IDENTITY:'true', COOKIE_SECURE:'true',
      DEV_WECHAT_LOGIN:'false', WECHAT_APPID:appid, WECHAT_SECRET:secret
    }
  });
  assert.equal(child.status, 0, '离线取号演练未完成');
  // The mock listener never fires. Only the two fixed startup timings may
  // precede the fixture's JSON. Reject unexpected output, including secrets.
  const [connected,initialized,...payload] = child.stdout.split('\n');
  assert.match(connected,/^数据库初连成功，启动后毫秒 \d+$/);
  assert.match(initialized,/^数据库初始化完成，启动后毫秒 \d+$/);
  const results = JSON.parse(payload.join('\n'));
  test('取号只传临时凭证，使用稳定令牌，两次请求都限时且不跟随重定向', () => {
    const {calls} = results.success;
    assert.deepEqual(calls, [
      {url:'https://api.weixin.qq.com/cgi-bin/stable_token', method:'POST', redirect:'error', timed:true,
        json:{appid,secret,grant_type:'client_credential',force_refresh:false}},
      {url:'https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=offline%2B%2F%3D',
        method:'POST',redirect:'error',timed:true,json:{code}}
    ]);
    for (const key of ['success','fallback']) {
      assert.equal(results[key].status, 200);
      assert.deepEqual(results[key].body, {phone:number});
    }
  });
  test('令牌错误、过期、重定向或超时不发送手机号授权码', () => {
    for (const key of tokenCases) {
      assert.equal(results[key].status, 502, key);
      assert.match(results[key].body.error, /手工输入/);
      assert.equal(results[key].calls.length, 1, key);
    }
  });
  test('严格核对微信成功码、归属水印、区号和大陆手机号格式，失败不重试', () => {
    for (const key of phoneCases) {
      assert.equal(results[key].status, 400, key);
      assert.deepEqual(results[key].body, {error:'未获取到微信手机号，请手工输入'});
      assert.equal(results[key].calls.length, 2, key);
    }
  });
  test('令牌等待期间退出不发授权码，取号期间监护撤回或切换账号不返回号码', () => {
    for (const key of ['expired','guardian','changed-owner']) {
      assert.equal(results[key].status, 403, key);
      assert.deepEqual(results[key].body, {error:'授权已变更，请刷新隐私中心'});
      assert.equal(results[key].calls.length, key === 'expired' ? 1 : 2, key);
    }
  });
  test('未配置密钥保留手填，缺少网关身份和缺少授权码均不发外部请求', () => {
    for (const key of ['no-secret','blank-secret','no-code','no-identity']) {
      assert.equal(results[key].status, key === 'no-identity' ? 401 : 400, key);
      assert.equal(results[key].calls.length, 0);
    }
    for (const key of ['no-secret','blank-secret']) {
      assert.equal(results[key].button, false);
      assert.match(results[key].body.error, /直接输入/);
    }
  });
  test('取号不写业务数据，不记录令牌或号码', () => {
    assert.ok(!Object.values(results).some(item => item.writes));
    for (const value of [session, secret, access, code, owner, number]) assert.ok(!child.stderr.includes(value));
  });
}

async function runFixture() {
  const results = {};
  const hash = createHash('sha256').update(session).digest('hex');
  const profile = {id:1, policy:'2.0.4', age_band:'adult'};
  let scenario, record, handle;
  const db = {
    async getConnection() { return db; }, async query() { return [[]]; }, release() {}, async end() {},
    async execute(sql, args = []) {
      if (!record) {
        if (sql.includes('VERSION()')) return [[{version:'8.4.7',db_name:'sim'}]];
        if (sql.includes('GET_LOCK')) return [[{acquired:1}]];
        if (sql.includes('event_identity_key')) return [[{secret:Buffer.alloc(32)}]];
        return [[]];
      }
      if (!sql.startsWith('SELECT')) record.writes++;
      if (sql.includes('FROM seasons')) return [[{id:1}]];
      if (sql.includes('FROM sessions s')) return [[profile]];
      if (sql.includes('JOIN sessions s')) {
        if (scenario === 'expired' && record.calls.length && args.includes(hash)) return [[]];
        if (scenario === 'guardian') return [[{...profile, age_band:'teen', guardian:record.calls.length < 2 ? 2 : null}]];
        if (scenario === 'changed-owner' && record.calls.length === 2 && args.includes(owner) &&
            sql.includes('wechat_openid')) return [[]];
        return [[profile]];
      }
      return [[]];
    }
  };
  globalThis.setInterval = () => ({unref() { return this; }});
  globalThis.mockPhoneServer = cb => {
    handle = cb;
    return Object.assign(new EventEmitter(), {listen() {}});
  };
  globalThis.mockPhonePool = () => db;
  const stub = new Map([
    ['node:http', 'export const createServer=globalThis.mockPhoneServer'],
    ['./database.js', 'export const createDatabasePool=globalThis.mockPhonePool'],
    ['../database.js', 'export const createDatabasePool=globalThis.mockPhonePool'],
    ['jpeg-js', 'export default {}'], ['pngjs', 'export const PNG={}']
  ]);
  registerHooks({resolve(name, context, next) {
    if (name === './target.json') return {shortCircuit:true,
      url:'data:application/json,'+encodeURIComponent(JSON.stringify({appId:appid,displayName:'演练'}))};
    if (stub.has(name)) return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stub.get(name))};
    if (name.startsWith('mysql2')) throw Error('真实数据库驱动禁用');
    return next(name,context);
  }});
  globalThis.fetch = async (url, options = {}) => {
    const {method,redirect,body,signal} = options;
    record.calls.push({url,method,redirect,json:body && JSON.parse(body),timed:signal instanceof AbortSignal});
    const phase = record.calls.length === 1 ? 'token' : 'phone';
    if (scenario === phase+'-timeout') throw new DOMException('模拟超时','TimeoutError');
    let reply;
    if (phase === 'token') {
      reply = {access_token:access,expires_in:7200};
      if (scenario === 'token-error') reply.errcode = 40013;
      if (scenario === 'token-empty') reply.access_token = '  ';
      if (scenario === 'token-wrong-type') reply.access_token = {};
      if (scenario === 'token-expired') reply.expires_in = 0;
    } else {
      const info = {purePhoneNumber:number, phoneNumber:number, countryCode:'86', watermark:{appid}};
      reply = {errcode:0,phone_info:info};
      if (scenario === 'fallback') delete info.purePhoneNumber;
      if (scenario === 'phone-error') reply.errcode = 40029;
      if (scenario === 'phone-no-status') delete reply.errcode;
      if (scenario === 'phone-app') info.watermark.appid = 'other';
      if (scenario === 'phone-no-mark') delete info.watermark;
      if (scenario === 'phone-country') info.countryCode = '1';
      if (scenario === 'phone-malformed') info.purePhoneNumber = '123';
      if (scenario === 'phone-object') info.purePhoneNumber = {};
      if (scenario === 'phone-number') info.purePhoneNumber = Number(number);
    }
    return {ok:scenario !== phase+'-http', redirected:scenario === phase+'-redirect', json:async () => reply};
  };
  await import('../cloudrun/server.js');
  for (scenario of ['success','fallback',...tokenCases,...phoneCases,'expired','guardian','changed-owner',
    'no-code','no-identity','no-secret','blank-secret']) {
    record = results[scenario] = {calls:[],writes:0};
    const headers = {'content-type':'application/json','x-club-client':'miniprogram','x-wx-appid':appid,
      'x-wx-openid':scenario === 'no-identity' ? '' : owner, authorization:'Bearer '+session};
    if (scenario === 'no-secret') delete process.env.WECHAT_SECRET;
    if (scenario === 'blank-secret') process.env.WECHAT_SECRET = '  ';
    if (scenario.endsWith('-secret')) {
      await handle({method:'GET',url:'/api/meta',headers},
        {setHeader(){},end(data){record.button=JSON.parse(data).wechatPhoneConfigured;}});
    }
    await handle({method:'POST',url:'/api/auth/wechat-phone',headers,async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({code:scenario === 'no-code' ? '' : code}));
    }}, {statusCode:200,setHeader(){},end(data){record.status=this.statusCode;record.body=JSON.parse(data);}});
  }
  process.stdout.write(JSON.stringify(results));
}
