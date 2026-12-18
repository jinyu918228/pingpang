// Local only. Invoke the handler with synthetic gateway headers and an in-memory transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import {format} from 'node:util';
import {createHandler} from './server/server.mjs';

const envId = 'qtwtest-d0g01s0jma94e8225';
const appId = 'wxbeb5aa45e6b25ae6';
const alice = 'A1'.repeat(14), bob = 'B2'.repeat(14);
const samples = [
  ['nameOk','旋球小将',1,'pass'],
  ['nameRisk','冒充官方客服代办退款',1,'risky'],
  ['eventOk','周日乒乓球单打交流赛',3,'review'],
  ['eventRisk','比赛保证盈利，赛前博彩下注，私聊返现',3,'risky']
];
const headers = {'x-openapi-seqid':'synthetic-request-id'};
const marker = 'PRIVATE_RESPONSE_MARKER';
const approved = (i, suggest = 'pass') => ({
  errcode:0, errmsg:marker, trace_id:'60f96f1d-3845297a-1976a3a'+i,
  result:{suggest,label:100}
});
const result = (data, status = 200) => Response.json(data,{status,headers});
const states = response => Object.fromEntries(response.body.items.map(item => [item.id,item.state]));

function fixture({environment = envId, reply} = {}) {
  let time = 1800000000000, running = 0, peak = 0;
  const calls = [], logs = [], responses = [];
  const handler = createHandler({
    envId:environment, now:() => time, log:(...args) => logs.push(format(...args)),
    async fetchImpl(url, options) {
      const data = JSON.parse(options.body);
      const index = samples.findIndex(row => row[1] === data.content);
      calls.push({url:String(url), data, method:options.method, redirect:options.redirect, timed:options.signal instanceof AbortSignal, index});
      peak = Math.max(peak, ++running);
      try {
        await setImmediate();
        return reply ? await reply(index) : result(approved(index,samples[index][3]));
      } finally {
        running--;
      }
    }
  });
  async function send({method='POST',url='/run',user=alice,extra={},payload={group:'text'},raw} = {}) {
    const body = method === 'GET' ? [] : [Buffer.from(raw ?? JSON.stringify(payload))];
    const req = Object.assign(Readable.from(body), {
      method,url,headers:{'content-type':'application/json','x-wx-appid':appId,'x-wx-openid':user,...extra}
    });
    const res = {
      writeHead(status,headers) { this.status=status; this.headers=headers; return this; },
      end(data) { this.text=String(data ?? ''); }
    };
    await handler(req,res);
    assert.ok(Number.isInteger(res.status) && typeof res.text === 'string', '请求必须有完整响应');
    assert.equal(res.headers['cache-control'],'no-store');
    responses.push(res.text);
    const parsed = res.status === 200 ? JSON.parse(res.text) : null;
    if (parsed) {
      assert.equal(parsed.imageEnabled,false);
      assert.ok(Array.isArray(parsed.items));
    }
    return {status:res.status,body:parsed};
  }
  return {
    send, status:(user=alice) => send({method:'GET',url:'/status',user}), calls,
    advance:ms => { time += ms; }, peak:() => peak,
    checkPrivacy() {
      const text = logs.concat(responses).join('\n');
      for (const value of [alice,bob,marker,'60f96f1d-3845297a',...samples.map(row => row[1])]) {
        assert.ok(!text.includes(value),'日志或响应包含身份、原文或上游异常详情');
      }
    }
  };
}

test('初始状态为空，四条固定文字并发调用内网接口，只返回微信实际判定', async () => {
  const c = fixture();
  assert.deepEqual((await c.status()).body,{imageEnabled:false,combinedEnabled:true,fieldsEnabled:true,items:[]});
  assert.equal(c.calls.length,0);
  const r = await c.send();
  assert.equal(r.status,200);
  assert.equal(c.calls.length,4);
  assert.equal(c.peak(),4);
  assert.deepEqual(c.calls.map(call => call.index).sort(),[0,1,2,3]);
  for (const call of c.calls) {
    assert.equal(call.url,'http://api.weixin.qq.com/wxa/msg_sec_check');
    assert.equal(call.method,'POST');
    assert.equal(call.redirect,'error');
    assert.equal(call.timed,true);
    assert.deepEqual(call.data,{content:samples[call.index][1],scene:samples[call.index][2],version:2,openid:alice});
  }
  assert.equal(r.body.items.length,4);
  assert.ok(r.body.items.every(item => item.gateway === true && /^[a-f0-9]{16}$/.test(item.trace)));
  assert.deepEqual(states(r),Object.fromEntries(samples.map(([id,,,state]) => [id,state])));
  assert.deepEqual(states(await c.status()),states(r));
  c.checkPrivacy();
});

test('完整文案保留场地、城市与空赞助商，须另外发起，重复点击和跨组读取不重发', async () => {
  let seq = 0;
  const c = fixture({reply:() => result(approved(++seq))});
  const request = {payload:{group:'combined'}};
  assert.equal((await c.send({payload:{group:'combined',url:'extra'}})).status,400);
  assert.equal((await c.send(request)).body.items.length,4);
  await c.send(request);
  assert.deepEqual(c.calls.map(({data})=>[data.scene,data.content]),[
    [1,'旋球小将二号'],[1,'官方客服代办退款'],
    [3,'周日乒乓球单打交流赛\n模拟球馆\n模拟城市\n'],
    [3,'比赛保证盈利，赛前博彩下注，私聊返现\n模拟球馆\n模拟城市\n']
  ]);
  await c.send();
  assert.equal(c.calls.length,8);
  assert.deepEqual((await c.status()).body.items.map(i=>i.id),
    ['nameOk','nameRisk','eventOk','eventRisk','fullNameOk','fullNameRisk','fullEventOk','fullEventRisk']);
  assert.deepEqual((await c.status(bob)).body.items,[]);
  c.checkPrivacy();
});

test('字段对照组只增加合成昵称或赛事标题，禁止自带任意字段，重复提交不增加调用', async () => {
  let seq=0;
  const c=fixture({reply:()=>result(approved(++seq))});
  for(const payload of [{group:'fields',nickname:'额外内容'},{group:'fields',title:'私有资料'},
    {group:'__proto__'},{group:'constructor'},{group:['fields']}]){
    assert.equal((await c.send({payload})).status,400);
  }
  assert.equal(c.calls.length,0);
  await c.send({payload:{group:'combined'}});
  const request={payload:{group:'fields'}};
  await c.send(request);
  const reply=await c.send(request);
  assert.equal(c.calls.length,8);
  for(let i=0;i<4;i++){
    const original=c.calls[i].data;
    const extra=i<2?{nickname:original.content}:{title:original.content.split('\n')[0]};
    assert.deepEqual(c.calls[i+4].data,{...original,...extra});
    assert.equal(c.calls[i+4].url,'http://api.weixin.qq.com/wxa/msg_sec_check');
  }
  assert.deepEqual(reply.body.items.slice(4).map(x=>x.id),
    ['fieldNameOk','fieldNameRisk','fieldEventOk','fieldEventRisk']);
  assert.equal(new Set(reply.body.items.map(item=>item.trace)).size,8);
  assert.equal(reply.body.imageEnabled,false);
  assert.deepEqual((await c.status(bob)).body.items,[]);
  c.checkPrivacy();
});

test('缺少请求标识、缺少成功码、错误码非零或缺少综合判定均不通过', async () => {
  const c = fixture({reply:i => {
    const body = approved(i);
    if (i === 0) delete body.trace_id;
    if (i === 1) delete body.errcode;
    if (i === 2) body.errcode = 40013;
    if (i === 3) delete body.result.suggest;
    return result(body);
  }});
  assert.deepEqual(states(await c.send()),{nameOk:'error',nameRisk:'error',eventOk:'error',eventRisk:'error'});
  c.checkPrivacy();
});

test('上游异常按单项隔离，风险样例实际判通过时也不改写微信结论', async () => {
  const c = fixture({reply:i => {
    if (i === 0) throw Error(marker);
    if (i === 1) return result(approved(i),503);
    if (i === 2) return new Response(marker,{headers});
    return result(approved(i,'pass'));
  }});
  assert.deepEqual(states(await c.send()),{nameOk:'error',nameRisk:'error',eventOk:'error',eventRisk:'pass'});
  assert.equal(c.calls.length,4);
  c.checkPrivacy();
});

test('非目标环境、错误 AppID、缺少身份与未开通的图片请求均不调用微信', async () => {
  const other = fixture({environment:'other-environment'});
  assert.equal((await other.status()).status,403);
  assert.equal((await other.send()).status,403);
  assert.equal(other.calls.length,0);
  const c = fixture();
  for (const request of [
    {extra:{'x-wx-appid':'wrong'}}, {extra:{'x-wx-from-appid':'other'}}, {user:''}, {user:'bad'},
    {payload:{group:'image'}}, {payload:{group:'other'}},
    {payload:{group:'text',content:'自定义'}}, {raw:' '.repeat(129)+'{}'}, {payload:{}}, {raw:'{'},
    {extra:{'content-type':'text/plain'}}, {url:'/unknown'}, {method:'GET',url:'/run'}
  ]) {
    const {status} = await c.send(request);
    assert.ok(status >= 400 && status < 500,'应拒绝无效请求 ' + JSON.stringify(request));
  }
  assert.equal(c.calls.length,0);
  c.checkPrivacy();
});

test('同一用户 60 秒内重送不外呼，不同微信身份分开计时和保存结果', async () => {
  const c = fixture();
  const first = await c.send();
  assert.equal(first.status,200);
  c.advance(59000);
  await c.send();
  assert.equal(c.calls.length,4);
  assert.deepEqual((await c.status(bob)).body.items,[]);
  assert.equal((await c.send({user:bob})).status,200);
  assert.equal(c.calls.length,8);
  assert.ok(c.calls.slice(4).every(call => call.data.openid === bob));
  c.advance(2000);
  assert.equal((await c.send()).status,200);
  assert.equal(c.calls.length,12);
  await c.send({user:bob});
  assert.equal(c.calls.length,12);
  c.checkPrivacy();
});

test('检测结果保留 15 分钟，读取状态不延长期限或再次调用微信', async () => {
  const c = fixture();
  const initial = await c.send();
  c.advance(899000);
  assert.deepEqual(states(await c.status()),states(initial));
  c.advance(2000);
  const expired = await c.status();
  assert.equal(expired.status,200);
  assert.ok(expired.body.items.every(item => ['expired','idle'].includes(item.state)));
  assert.equal(c.calls.length,4);
  c.checkPrivacy();
});

test('微信回包标识冲突的两项均标冲突，未知建议和空标识不计作正常结果', async () => {
  const c = fixture({reply:i => {
    const data = approved(i === 1 ? 0 : i);
    if (i === 2) data.result.suggest = 'unexpected';
    if (i === 3) data.trace_id = '   ';
    return result(data);
  }});
  assert.deepEqual(states(await c.send()),{nameOk:'conflict',nameRisk:'conflict',eventOk:'error',eventRisk:'error'});
  c.checkPrivacy();
});

test('同一身份并发提交仅发出一组四条请求，检测中可读，另一身份不会看到', async () => {
  let release, started;
  const ready = new Promise(resolve => {started=resolve;});
  const gate = new Promise(resolve => {release=resolve;});
  const c = fixture({reply:async i => {started();await gate;return result(approved(i));}});
  const first = c.send();
  await ready;
  try {
    for (const response of [await c.status(),await c.send()]) {
      assert.equal(response.status,200);
      assert.deepEqual(states(response),{nameOk:'checking',nameRisk:'checking',eventOk:'checking',eventRisk:'checking'});
    }
    assert.equal((await c.status(bob)).body.items.length,0);
    assert.equal(c.calls.length,4);
  } finally { release(); }
  assert.equal((await first).status,200);
  c.checkPrivacy();
});

test('单实例每小时最多发起六组，超限返回 429，时间窗结束可恢复', async () => {
  const c = fixture();
  for (let i=0;i<6;i++) {
    assert.equal((await c.send()).status,200);
    c.advance(60000);
  }
  assert.equal((await c.send({user:bob})).status,429);
  assert.equal(c.calls.length,24);
  c.advance(3600000);
  assert.equal((await c.send({user:bob})).status,200);
  assert.equal(c.calls.length,28);
  c.checkPrivacy();
});
