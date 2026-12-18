import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {imageFixtures} from './image-fixtures.mjs';
import {privateImages} from './server/private-images.mjs';

const now=1797500000;
const origin='https://7174-qtwtest-d0g01s0jma94e8225-1562389489.cos.ap-shanghai.myqcloud.com';
const prefix='/qt-check-20261217-6cdd2f34/';
const endpoint='http://api.weixin.qq.com/_/cos/getauth';
const credentials={TmpSecretId:'dummy-id',TmpSecretKey:'dummy-secret',Token:'dummy+token/==',ExpiredTime:String(now+7200)};
const fixtures=imageFixtures(),ids=Object.keys(fixtures);
const reply=(status,body=null)=>new Response(body,{status});

// Everything, including the STS endpoint, goes to an in-memory fake.
function harness(t,intercept=()=>{},readFixture=id=>fixtures[id]){
  const saved=process.env.CBR_ENV_ID;
  process.env.CBR_ENV_ID='qtwtest-d0g01s0jma94e8225';
  t.after(()=>{if(saved===undefined)delete process.env.CBR_ENV_ID;else process.env.CBR_ENV_ID=saved});
  const objects=new Map(),requests=[];
  async function fetchImpl(target,options){
    const {method,headers,body}=options;
    const {pathname,search}=new URL(target);
    const id=pathname.slice(prefix.length,-4);
    const kind=target===endpoint?'auth':search?'signed':headers.authorization?method:'anonymous';
    const req={target,options,kind,id,objects};
    requests.push(req);
    const override=await intercept(req);
    if(override)return override;
    if(kind==='auth')return Response.json(credentials);
    if(kind==='anonymous')return reply(403);
    if(kind==='PUT'){
      if(objects.has(id))return reply(409);
      objects.set(id,body);
      return reply(200);
    }
    if(kind==='DELETE'){
      objects.delete(id);
      return reply(204);
    }
    if(!objects.has(id))return reply(404);
    return reply(200,method==='HEAD'?null:objects.get(id));
  }
  const create=()=>privateImages({fetchImpl,now:()=>now*1000,readFixture});
  return {store:create(),create,objects,requests,by:kind=>requests.filter(r=>r.kind===kind)};
}

test('仅为固定样本生成私有 GET 签名，重启后可删除并再次检查',async t=>{
  const {store,create,objects,requests,by}=harness(t);
  const links=await store.stage();
  assert.deepEqual(Object.keys(links),ids);
  assert.deepEqual(Object.fromEntries(objects),fixtures);
  for(const kind of ['PUT','signed','anonymous'])assert.deepEqual(by(kind).map(x=>x.id),ids);
  for(const id of ids){
    const u=new URL(links[id]);
    assert.equal(u.origin+u.pathname,origin+prefix+id+'.jpg');
    assert.equal(u.searchParams.get('x-cos-security-token'),credentials.Token);
    assert.equal(u.searchParams.get('q-sign-time'),(now-1)+';'+(now+2400));
    assert.equal(u.searchParams.get('q-ak'),credentials.TmpSecretId);
    assert.equal(u.searchParams.get('q-header-list'),'host');
    assert.equal(links[id].includes(credentials.TmpSecretKey),false);
    const put=by('PUT').find(r=>r.id===id).options;
    assert.equal(put.headers['x-cos-forbid-overwrite'],'true');
    assert.equal(put.headers['x-cos-acl'],'private');
    assert.equal(put.headers['content-type'],'image/jpeg');
    assert.equal(put.headers['cache-control'],'no-store');
    assert.equal(by('signed').find(r=>r.id===id).target,links[id]);
  }
  // Independent fixed-time COS v5 vectors for the synthetic credentials above.
  assert.equal(new URL(links.avatarOk).searchParams.get('q-signature'),'dad00411ab67e9685ab02d0993d3e55589507310');
  assert.match(by('PUT')[0].options.headers.authorization,/q-signature=cb3c424dea9952d2900a4d98f9b1cb0648a87fe2$/);
  assert.match(by('HEAD')[0].options.headers.authorization,/q-signature=8e88d64864b798ef700c7d53b9eb811e435b45a6$/);
  await assert.rejects(store.stage(),{code:'upload'});
  const next=create();
  assert.equal(await next.cleanup(),true);
  assert.equal(objects.size,0);
  assert.equal(await next.cleanup(),true);
  assert.equal(by('DELETE').length,4);
  assert.equal(by('HEAD').length,8);
  for(const {target,options,kind,id} of requests){
    assert.equal(options.redirect,'error');
    assert.ok(options.signal instanceof AbortSignal);
    if(kind==='auth'||kind==='signed'||kind==='anonymous'){
      assert.equal(options.method,'GET');
      assert.deepEqual(options.headers,{});
    }
    if(kind==='auth')continue;
    assert.ok(ids.includes(id));
    assert.equal(target.split('?')[0],origin+prefix+id+'.jpg');
    if(!['signed','anonymous'].includes(kind)){
      assert.equal(options.headers['x-cos-security-token'],credentials.Token);
      assert.ok(options.headers.authorization.startsWith('q-sign-algorithm=sha1&'));
    }
  }
});

test('只读预检查仅获取授权并签名 HEAD，保留正式测试机会',async t=>{
  const h=harness(t);
  assert.equal(await h.store.precheck(),true);
  assert.deepEqual(h.requests.map(r=>r.kind),['auth','HEAD','HEAD','HEAD','HEAD']);
  assert.deepEqual(h.by('HEAD').map(r=>r.target),ids.map(id=>origin+prefix+id+'.jpg'));
  assert.equal(h.objects.size,0);
  await h.store.stage();
  await assert.rejects(h.store.precheck(),{code:'upload',message:'upload'});
  assert.equal(h.objects.size,4);
  assert.equal(await h.store.cleanup(),true);
});

test('只读预检查拒绝无授权、拒绝访问或无法确认的路径，过滤原始错误',async t=>{
  for(const [kind,code] of [['auth','auth'],['HEAD','upload']]){
    for(const denied of [true,false]){
      const h=harness(t,r=>{
        if(r.kind!==kind)return;
        if(denied)return reply(403);
        throw Error(credentials.Token);
      });
      await assert.rejects(h.store.precheck(),{message:code,code});
      assert.ok(h.requests.every(r=>r.kind==='auth'||r.kind==='HEAD'));
      assert.equal(h.objects.size,0);
    }
  }
});

test('环境错误时拒绝索取临时凭据和清理',async t=>{
  const h=harness(t);
  process.env.CBR_ENV_ID='other-environment';
  await assert.rejects(h.store.stage(),{message:'auth'});
  assert.equal(await h.store.cleanup(),false);
  assert.equal(h.requests.length,0);
});

test('任一图片本地摘要异常时不请求凭据',async t=>{
  const h=harness(t,undefined,id=>id==='posterRisk'?fixtures.posterOk:fixtures[id]);
  await assert.rejects(h.store.stage(),{message:'verify'});
  assert.equal(h.requests.length,0);
});

test('凭据不全、过期或服务异常时禁止写入，不转发错误内容',async t=>{
  for(const auth of [{}, {...credentials,errcode:-1},{...credentials,Token:''},
    {...credentials,ExpiredTime:now-1},null]){
    const h=harness(t,()=>{
      if(!auth)throw Error(credentials.Token);
      return Response.json(auth);
    });
    await assert.rejects(h.store.stage(),{message:'auth',code:'auth'});
    assert.equal(await h.store.cleanup(),false);
    assert.ok(h.requests.every(x=>x.kind==='auth'));
  }
});

test('短期授权先到期时链接不会超出授权时限',async t=>{
  const h=harness(t,r=>r.kind==='auth'?Response.json({...credentials,ExpiredTime:now+1800}):null);
  const links=await h.store.stage();
  assert.equal(new URL(links.posterRisk).searchParams.get('q-sign-time'),(now-1)+';'+(now+1800));
  assert.equal(await h.store.cleanup(),true);
});

test('已存在不同内容时既不覆盖也不删除',async t=>{
  const h=harness(t);
  h.objects.set('avatarRisk',fixtures.avatarOk);
  await assert.rejects(h.store.stage(),{message:'upload'});
  assert.equal(await h.store.cleanup(),false);
  assert.equal(h.by('PUT').length,0);
  assert.equal(h.by('DELETE').length,0);
});

test('上传回执丢失，等待其他上传结束再清理所有写入',async t=>{
  const h=harness(t,async ({kind,id,objects,options})=>{
    if(kind!=='PUT')return;
    if(id==='avatarOk'){
      objects.set(id,options.body);
      throw Error(credentials.Token);
    }
    if(id==='posterRisk')await delay(10);
  });
  await assert.rejects(h.store.stage(),{message:'upload'});
  assert.equal(h.objects.size,0);
  assert.equal(h.by('DELETE').length,4);
});

for(const [kind,response,code] of [['anonymous',()=>reply(200),'acl'],['anonymous',()=>reply(404),'acl'],
  ['signed',()=>reply(403),'verify'],['signed',()=>reply(200,fixtures.avatarRisk),'verify']]){
  test(kind+' 访问校验失败禁止交付链接，回收全部对象 '+response().status,async t=>{
    const h=harness(t,r=>r.kind===kind&&r.id==='avatarOk'?response():null);
    await assert.rejects(h.store.stage(),{message:code});
    assert.equal(h.objects.size,0);
  });
}

test('清理必须确认不存在，单个拒绝删除不影响其他对象，允许重试',async t=>{
  let fail=true;
  const h=harness(t,({kind,id})=>{
    if(kind==='signed')throw Error(credentials.Token);
    if(fail && kind==='DELETE' && id==='posterRisk')return reply(204);
  });
  await assert.rejects(h.store.stage(),{code:'cleanup',message:'cleanup'});
  assert.deepEqual([...h.objects.keys()],['posterRisk']);
  fail=false;
  assert.equal(await h.store.cleanup(),true);
  assert.equal(h.objects.size,0);
});
