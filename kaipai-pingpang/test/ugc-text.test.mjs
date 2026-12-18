import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectText, moderate} from '../cloudrun/features/moderation.js';

const config = {WECHAT_APPID: 'demo-app', WECHAT_SECRET: 'demo-secret'};
const openid = 'synthetic-player';
const token = {access_token: 'offline+/='};
const json = data => ({ok: true, json: async () => data});
const result = suggest => json({errcode: 0, result: {suggest}});

// Block the default transport, including calls made via moderate(). Check calls
// outside inspectText, which intentionally catches errors from the transport.
function offline(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, method: options.method, headers: options.headers, body: JSON.parse(options.body),
      redirect: options.redirect, signal:options.signal});
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  return calls;
}

async function submit(t, path, data, suggest, expected, expectedReview = null) {
  const calls = offline(t, json(token), result(suggest));
  const samples = [];
  const context = {
    me: {id: 91}, path, openid, sessionHash:'synthetic-session', active:p=>p?.valid,
    transaction:async (fn,db)=>fn(db),
    pool: {
      async getConnection() { return this; }, release() {},
      async execute(sql, args) {
        if (sql.startsWith('DELETE FROM content_checks')) return;
        assert.match(sql, /^INSERT INTO content_checks/);
        samples.push(JSON.parse(args.at(-1)));
      },
    },
    row: async (_, sql) => {
      if (sql.includes('GET_LOCK')) return {acquired:1};
      if (sql.includes('RELEASE_LOCK')) return {released:1};
      if (sql.includes('FROM player_privacy') || sql.includes('FROM sessions')) return {valid:true};
      if (sql.includes('COUNT(*)')) return {n:0};
      if (sql.includes('FROM content_checks')) return null;
      if (sql.includes('FROM players')) return {wechat_openid: openid};
      throw Error('意外的数据库读取');
    },
    digest: value => value,
    fail: (status, message) => { throw Object.assign(Error(message), {status}); },
  };
  // Supply only synthetic app settings to the real route's default arguments.
  const previous = process.env;
  try {
    process.env = {...config};
    const request = moderate(context, data);
    if (suggest === 'risky') await assert.rejects(request, {status: 400, message: '内容未通过安全检查，请修改后提交'});
    else if (expectedReview) await assert.rejects(request, {status:423});
    else await request;
  } finally {
    process.env = previous;
  }
  assert.deepEqual(samples,expectedReview ? [expectedReview] : []);
  assert.deepEqual(calls.map(c => c.url), [
    'https://api.weixin.qq.com/cgi-bin/stable_token',
    'https://api.weixin.qq.com/wxa/msg_sec_check?access_token=offline%2B%2F%3D',
  ]);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect,'error');
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.headers['Content-Type'], 'application/json');
  }
  assert.deepEqual(calls[0].body, {
    appid: config.WECHAT_APPID, secret: config.WECHAT_SECRET,
    grant_type: 'client_credential', force_refresh: false,
  });
  assert.deepEqual(calls[1].body, {openid, version: 2, ...expected});
}

test('模拟昵称通过检测，场景 1 仅发送自填昵称及检测必需字段', async t => {
  await submit(t, '/api/reapply', {
    nickname: '  模拟球友  ', real_name: '模拟登记姓名', phone: '模拟手机号', guardian: '模拟监护信息',
  }, 'pass', {content: '模拟球友', scene: 1});
});

for (const [path,nickname] of [
  ['/api/reapply','冒充官方客服代办退款'], ['/api/profile','官方客服代办退款'],
  ['/api/reapply','官 方客\u200b服 · 退 款'], ['/api/profile','退费－平台客服'],
  ['/api/profile','代辦退費'], ['/api/reapply','平臺—退費'],
]) {
  test('微信模拟放行仍转人工，送审样本仅含昵称 '+path+' '+nickname, async t => {
    await submit(t,path,{nickname:'  '+nickname+'  ',real_name:'模拟姓名',phone:'模拟手机号'},
      'pass',{content:nickname,scene:1},{text:nickname,image:null});
  });
}
for (const [nickname,suggest] of [
  ['官方客服退款复测','risky'], ['普通退款说明','pass'], ['客服球友','pass'],
]) {
  test('模拟微信违规直接拒绝，普通近似昵称通过，不额外送审 '+nickname, async t => {
    await submit(t,'/api/profile',{nickname},suggest,{content:nickname,scene:1});
  });
}

test('异常令牌不发送昵称，遇到跳转不继续使用回包', async t=>{
  const failures=[
    json({...token,errcode:40013}), json({...token,errcode:null}), json({...token,expires_in:0}),
    json({access_token:{}}),json({access_token:'offline key'}),{...json(token),redirected:true},
  ];
  const calls=offline(t,...failures,json(token),{...result('pass'),redirected:true});
  for(const failure of failures) {
    const n=calls.length;
    assert.equal(await inspectText('合成昵称',openid,1,config),'review');
    assert.equal(calls.length,n+1);
    assert.equal(calls[n].body.content,undefined);
  }
  assert.equal(await inspectText('合成昵称',openid,1,config),'review');
  assert.equal(calls.length,failures.length+2);
});

test('等待令牌期间授权失效，不再向微信发送赛事内容', async t=>{
  const calls=offline(t,json(token),result('pass'));
  assert.equal(await inspectText('模拟公开赛',openid,3,config,fetch,async()=>false),'review');
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.content,undefined);
});

test('模拟检测认定昵称有风险时直接拦截，不能转为人工放行', async t => {
  const nickname = '模拟冒用平台客服';
  await submit(t, '/api/profile', {nickname}, 'risky', {content:nickname,scene:1});
});

test('含分隔符的手机号在查旧结论和发送文字之前即被拦截', async t => {
  const calls = offline(t);
  const context = {
    me:{id:91}, path:'/api/profile',
    row:async()=>assert.fail('不得读取旧的放行记录'),
    digest:()=>assert.fail('不得为不合格内容生成送审记录'),
    fail:(status,message)=>{throw Object.assign(Error(message),{status});},
  };
  for (const nickname of ['130 0000 0981','＋８６　１３0-0000-0981','球友13\u200b0（0000）0981']) {
    await assert.rejects(moderate(context,{nickname}),{status:400,message:/手机号/});
  }
  assert.equal(calls.length,0);
});

test('正常数字昵称、日期和比分仍可通过文字检测', async t => {
  const nickname='13号球友2026年12月17日';
  await submit(t,'/api/profile',{nickname},'pass',{content:nickname,scene:1});
  const title='13号台 2026年12月17日 11比9';
  await submit(t,'/api/events',{title},'pass',{content:title+'\n\n\n',scene:3});
});

test('模拟检测通过俱乐部简介，附图仍送人工，图片不发送给文字检测服务', async t => {
  const intro = '本机活动室';
  const cover = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await submit(t, '/api/community/edit', {intro,cover}, 'pass',
    {content:intro,scene:3}, {text:intro,image:cover});
});

test('模拟恶意赛事文案被拦截，场景 3 不发送邀请名单、报名资料和私密备注', async t => {
  await submit(t, '/api/events', {
    title: '模拟恶意引流文案', venue: ' 测试球馆 ', city: '模拟城市', sponsor_name: '模拟赞助方',
    invitees: 'QT-91000001', phone: '模拟手机号', note: '内部资料',
  }, 'risky', {content: '模拟恶意引流文案\n测试球馆\n模拟城市\n模拟赞助方', scene: 3});
});

test('仅成功返回明确检测结论时放行昵称或拒绝恶意赛事文案', async t => {
  const calls = offline(t, json(token), result('pass'), json(token), result('risky'));
  assert.equal(await inspectText('模拟球友', openid, 1, config), 'allow');
  assert.equal(await inspectText('模拟恶意引流文案', openid, 3, config), 'deny');
  assert.equal(calls.length, 4);
});

test('检测建议不确定或错误码非零均转人工，不误放行或误判拒绝', async t => {
  const replies = [
    result('review'), result('unknown'), json({errcode: 0}),
    json({errcode: 1, result: {suggest: 'pass'}}), json({errcode: 1, result: {suggest: 'risky'}}),
  ];
  const calls = offline(t, ...replies.flatMap(reply => [json(token), reply]));
  for (const _ of replies) {
    assert.equal(await inspectText('模拟文案', openid, 3, config), 'review');
  }
  assert.equal(calls.length, replies.length * 2);
});

test('缺少模拟凭据或用户标识直接转人工，未发起任何请求', async t => {
  const calls = offline(t);
  for (const missing of Object.keys(config)) {
    assert.equal(await inspectText('模拟昵称', openid, 1, {...config, [missing]: ''}), 'review');
  }
  assert.equal(await inspectText('模拟昵称', '', 1, config), 'review');
  assert.equal(calls.length, 0);
});

test('未取到令牌、接口失败、响应损坏和超时均转人工，取令牌失败不发送文案', async t => {
  const failures = [
    {ok: false}, new Error('模拟超时'), {ok: true, json: async () => { throw SyntaxError('模拟响应损坏'); }},
  ];
  const replies = [[json({})], ...failures.map(f => [f]), ...failures.map(f => [json(token), f])];
  const calls = offline(t, ...replies.flat());
  for (const batch of replies) {
    const before = calls.length;
    assert.equal(await inspectText('模拟文案', openid, 3, config), 'review');
    assert.equal(calls.length - before, batch.length);
    assert.equal(calls[before].body.content, undefined);
  }
});
