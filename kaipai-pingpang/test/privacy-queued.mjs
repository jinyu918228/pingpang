// Real service on a disposable, loopback-only MySQL fixture. All identities are synthetic.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {appId,host,isolatedDatabase,ready,stop} from './isolated-fixture.mjs';

test('隐私中心排队操作与会话失效',async t=>{
  let server;
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  const privacy=new URL('../cloudrun/features/privacy.js',import.meta.url);
  const hash=()=>createHash('sha256').update(readFileSync(privacy)).digest('hex');
  const original=hash();
  const {db,info,temp,serviceEnv,apiPort}=await isolatedDatabase(t,entry,()=>stop(server));
  assert.equal(host,'127.0.0.1');
  assert.equal(serviceEnv.HOST,host);
  assert.ok(serviceEnv.MYSQL_ADDRESS.startsWith(host+':')&&!serviceEnv.WECHAT_SECRET);
  server=spawn(process.execPath,[entry],{cwd:temp,env:serviceEnv,stdio:'pipe'});
  await ready(server,/已启动/,'本机服务');
  t.diagnostic('临时 MySQL '+info.version+'，隐私模块 SHA-256 '+original);
  const sql=async(q,params)=>(await db.execute(q,params))[0];
  const first=async(...args)=>(await sql(...args))[0];
  const consent={policy:'2.0.4',age:'adult',agree:true};
  const confirm={confirm:true};
  async function request(path,{openid,token},data){
    const headers={'Content-Type':'application/json','X-Club-Client':'miniprogram',
      'X-WX-APPID':appId,'X-WX-OPENID':openid};
    if(token)headers.Authorization='Bearer '+token;
    const res=await fetch('http://'+host+':'+apiPort+'/api/'+path,{
      method:data?'POST':'GET',body:JSON.stringify(data),headers,
      signal:AbortSignal.timeout(8000),redirect:'error',
    });
    return {status:res.status,body:await res.json()};
  }
  async function api(path,user,data){
    const {status,body}=await request(path,user,data);
    assert.equal(status,200,path+' 对照请求失败');
    return body;
  }
  async function login(name,data=consent){
    const openid='synthetic-privacy-queue-'+name;
    const {playerId:id,sessionToken:token}=await api('auth/wechat',{openid},data);
    assert.ok(id&&token);
    return {id,openid,token};
  }
  const state=async id=>first(`SELECT p.review_status,p.real_name,p.phone,p.wechat_openid,
    v.policy,v.published,v.guardian,v.challenge,v.closed_at,
    (SELECT COUNT(*) FROM operations WHERE actor=p.id) AS operations
    FROM players p JOIN player_privacy v ON p.id=v.player_id WHERE p.id=?`,[id]);

  // Observe the real request waiting on the player's row. No timeout is counted as a pass.
  async function delayed(old,path,data){
    let pending,waiting=false;
    await db.beginTransaction();
    try{
      await sql('SELECT id FROM players WHERE id=? FOR UPDATE',[old.id]);
      pending=Promise.allSettled([request(path,old,data)]);
      for(let i=0;i<200;i++){
        const [requests]=await db.query('SHOW FULL PROCESSLIST');
        if(requests.some(r=>/SELECT admin,role,review_status,wechat_openid FROM players .*FOR UPDATE/i.test(r.Info))){
          waiting=true;
          break;
        }
        await delay(5);
      }
      await api('logout',old,{});
      assert.equal((await request('privacy',old)).status,401);
    }finally{await db.rollback();}
    const [result]=await pending;
    assert.ok(waiting,'未确认原请求已进入排队');
    if(result.status==='rejected')throw result.reason;
    return result.value;
  }

  for(const [key,label] of Object.entries({
    publish:'授权公开',hide:'撤回公开',guardian:'确认监护',release:'撤回监护',code:'生成监护确认码',
    accept:'重新同意协议',withdraw:'撤回同意',delete:'删除资料',close:'注销账号',
    agree:'同意新版协议',decline:'拒绝新版协议',
  })){
    await t.test('排队时退出后，旧请求不能'+label+'，另一会话仍可本人操作',async sub=>{
      const decision=['agree','decline'].includes(key);
      const path='privacy/'+(decision?'decision':key);
      const age=key==='code'?'teen':'adult';
      let old=await login(key,{...consent,age});
      let child,data=confirm;
      if(age==='adult'){
        await api('reapply',old,{real_name:'模拟球员',phone:String(13000900000+old.id),
          initial_rating:1350,gender:'F',city:'徐州市'});
      }
      if(['hide','withdraw','delete','close'].includes(key))await api('privacy/publish',old,confirm);
      if(['release','guardian'].includes(key)){
        child=await login('child-'+key,{...consent,age:'teen'});
        const {number}=await api('privacy',child);
        data={...confirm,number,code:(await api('privacy/code',child,{})).code};
        if(key==='release'){
          await api('privacy/guardian',old,data);
          data={...confirm,number};
        }
      }
      if(key==='accept'){
        await api('privacy/withdraw',old,confirm);
        old=await login(key,{rightsOnly:true});
        data=consent;
      }
      if(decision){
        await sql("UPDATE player_privacy SET policy='2.0.3' WHERE player_id=?",[old.id]);
        data={playerId:old.id,policy:consent.policy,previousPolicy:'2.0.3',agree:key==='agree'};
      }
      const fresh=await login(key,key==='accept'||decision?{rightsOnly:true}:{...consent,age});
      assert.ok(fresh.id===old.id&&fresh.token!==old.token);
      const before=await state(old.id),childBefore=child&&await state(child.id);
      const receipt=await delayed(old,path,data);
      const after=await state(old.id),childAfter=child&&await state(child.id);
      const second=await request('privacy',fresh);
      const unchanged=isDeepStrictEqual(before,after)&&isDeepStrictEqual(childBefore,childAfter);
      // Never print session tokens, guardian codes, names, numbers, or raw responses.
      sub.diagnostic('旧请求 '+receipt.status+'，账号及操作记录未变 '+unchanged+'，另一会话 '+second.status);
      assert.ok([401,403,409].includes(receipt.status),'必须拒绝已退出的会话');
      assert.ok(unchanged,'本人及孩子的状态、确认码和操作记录均须保持原状');
      assert.equal(second.status,200);
      assert.equal(second.body.number,'QT-'+String(old.id).padStart(8,'0'));
      const outcome=await api(path,fresh,data);
      const updated=await state(fresh.id);
      if(key==='code')assert.ok(outcome.code&&updated.challenge);
      else assert.equal(outcome.ok,true);
      if(key==='publish'||key==='hide')assert.equal(!!updated.published,key==='publish');
      if(child)assert.equal((await state(child.id)).guardian,key==='guardian'?fresh.id:null);
      if(key==='agree'||key==='accept')assert.equal(updated.policy,consent.policy);
      if(key==='decline')assert.equal(updated.policy,'2.0.3');
      if(['withdraw','delete','close'].includes(key)){
        assert.equal(updated.policy,null);
        assert.equal(!!updated.closed_at,key==='close');
        assert.equal(!!updated.phone,key==='withdraw');
      }
      if(['withdraw','delete','close','decline'].includes(key))assert.equal((await request('privacy',fresh)).status,401);
    });
  }
  assert.equal(hash(),original,'测试期间隐私模块发生变化，须重新验收');
});
