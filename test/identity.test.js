import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,scryptSync} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createDatabasePool} from '../database.js';
import {numberOf} from '../features/official.js';

const database=process.env.TEST_DATABASE_URL;
test('MySQL 8 微信核验和原电脑账号关联', {skip:!database,timeout:60000}, async t=>{
  const url=new URL(database);
  if (!url.pathname||url.pathname==='/') url.pathname='/information_schema';
  const admin=createDatabasePool({DATABASE_URL:url.href});
  const schema='qiutai_identity_test_'+randomBytes(8).toString('hex');
  let child,pool,created=false;
  t.after(async()=>{
    try{
      if(child&&child.exitCode===null&&child.signalCode===null){
        const closed=once(child,'exit');
        child.kill();
        await closed;
      }
      if(pool)await pool.end();
      if(created)await admin.query('DROP DATABASE '+schema);
    }finally{await admin.end();}
  });
  await admin.query('CREATE DATABASE '+schema+' CHARACTER SET utf8mb4');
  created=true;
  url.pathname='/'+schema;
  const probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const env={...process.env,DATABASE_URL:url.href,HOST:'127.0.0.1',PORT:String(port),TZ:'UTC',NODE_ENV:'production',
    WECHAT_TRUST_CLOUD_IDENTITY:'true',DEV_WECHAT_LOGIN:'false',WECHAT_APPID:'',WECHAT_SECRET:''};
  pool=createDatabasePool(env);
  child=spawn(process.execPath,['server.js'],{env,stdio:['ignore','pipe','inherit']});
  const [started]=await Promise.race([once(child.stdout,'data'),once(child,'exit')]);
  assert.match(String(started),/已启动/);
  const sql=async(...args)=>(await pool.execute(...args))[0];
  const one=async(...args)=>(await sql(...args))[0];
  const api=async(path,wx,data,expected=200)=>{
    const headers={'Content-Type':'application/json','X-Club-Client':'miniprogram'};
    if(wx?.openid)headers['X-WX-OPENID']=wx.openid;
    if(wx?.unionid)headers['X-WX-UNIONID']=wx.unionid;
    if(wx?.token)headers.Authorization='Bearer '+wx.token;
    const response=await fetch('http://127.0.0.1:'+port+'/api/'+path,{
      headers,method:data===undefined?'GET':'POST',body:JSON.stringify(data)
    });
    const out=await response.json();
    assert.ok([expected].flat().includes(response.status),path+' '+response.status+' expected '+expected);
    return out;
  };
  const signIn=async(openid,unionid)=>{
    const wx={openid,unionid};
    const session=await api('auth/wechat',wx,{agree:true,age:'adult',policy:'2.0.2'});
    wx.token=session.sessionToken;
    const me=await api('me',wx);
    return {...wx,id:me.id};
  };
  const link=(wx,form,expected)=>api('identity/link',wx,form,expected);
  const password=randomBytes(16).toString('hex');
  const original={email:'example@example.invalid',password,confirm:true};
  const salt=randomBytes(16).toString('hex');
  const stored=salt+':'+scryptSync(password,salt,64).toString('hex');
  const old=(await sql(`INSERT INTO players(email,password_hash,nickname,review_status,admin,role,rating,phone)
    VALUES (?,?,'老球友','approved',TRUE,'platform_admin',1690,'13900000000')`,[original.email,stored])).insertId;
  await sql("INSERT INTO players(nickname,phone,review_status) VALUES ('同号球友','13900000000','approved')");
  const club=(await sql("INSERT INTO clubs(name,owner_id) VALUES ('老球馆',?)",[old])).insertId;
  await sql("INSERT INTO club_members(club_id,player_id) VALUES (?,?)",[club,old]);
  const event=(await sql("INSERT INTO events(title,venue,starts_at,deadline,capacity) VALUES ('历史球赛','A',NOW(),NOW(),10)")).insertId;
  await sql("INSERT INTO registrations(event_id,player_id) VALUES (?,?)",[event,old]);
  const session=randomBytes(32).toString('hex');
  await sql('INSERT INTO sessions VALUES(SHA2(?,256),?,DATE_ADD(NOW(),INTERVAL 1 DAY))',[session,old]);
  await t.test('云调用发现已换微信，即使原会话尚未到期，仍不能访问原账号或提交其操作',async()=>{
    const current=await signIn('owner-A');
    const other=await signIn('owner-B');
    const initial=await api('me',current);
    for(const openid of [other.openid,'owner-a']){
      const switched={...current,openid};
      assert.equal(await api('me',switched),null);
      await api('club-requests',switched,undefined,401);
      await api('profile',switched,{nickname:'不应保存'},401);
      await api('auth/wechat',switched,{resumePlayer:current.id},401);
    }
    assert.equal((await api('me',current)).nickname,initial.nickname);
    assert.equal((await api('me',other)).id,other.id);
    assert.equal('wechat_openid' in initial,false);
  });
  await t.test('只允许同一微信续期，切换身份不能借续期自动建号',async()=>{
    const old=await signIn('renew-test');
    await sql("UPDATE sessions SET expires_at=NOW()-INTERVAL 1 DAY WHERE player_id=?",[old.id]);
    await api('events?view=current',old,undefined,401);
    const another={...old,openid:'different-test'};
    await api('auth/wechat',another,{resumePlayer:old.id},401);
    assert.equal(await one("SELECT id FROM players WHERE wechat_openid='different-test'"),undefined);
    const same=await api('auth/wechat',old,{resumePlayer:old.id});
    assert.equal(same.playerId,old.id);
    await sql('DELETE FROM sessions WHERE player_id=?',[old.id]);
    assert.equal((await api('auth/wechat',old,{resumePlayer:old.id})).playerId,old.id);
  });
  await t.test('生产环境关闭电脑登录，必须核对当前本人微信及邮箱密码',async()=>{
    await api('login',null,original,403);
    const fresh=await signIn('fresh');
    await link({openid:'fresh'},original,401);
    await link({token:fresh.token},{...original,dev_openid:'fresh'},400);
    await link({...fresh,openid:'other'},original,403);
    await link(fresh,{confirm:true,phone:'13900000000',password},400);
    await link(fresh,{...original,confirm:false},400);
    const wrong=await link(fresh,{...original,password:'invalid-pass'},401);
    const missing=await link(fresh,{...original,email:'missing@example.invalid'},401);
    assert.deepEqual(wrong,missing);
    await link(fresh,original,429);
    assert.equal((await one('SELECT wechat_openid FROM players WHERE id=?',[old])).wechat_openid,null);
  });
  await t.test('已有平台权限、资料、参赛或入会记录的微信号不自动合并',async()=>{
    for (const [code,query] of Object.entries({
      assigned:["UPDATE players SET admin=TRUE WHERE id=?"],
      profile:["UPDATE players SET phone='13900000000' WHERE id=?"],
      joined:['INSERT INTO club_members(club_id,player_id) VALUES (?,?)',club],
      enlisted:['INSERT INTO registrations(event_id,player_id) VALUES (?,?)',event],
      district:["INSERT INTO player_details(province,player_id) VALUES ('江苏省',?)"],
    })){
      const fresh=await signIn(code);
      await sql(query[0],[...query.slice(1),fresh.id]);
      await link(fresh,original,409);
      assert.equal((await api('me',fresh)).id,fresh.id);
      assert.equal((await one('SELECT wechat_openid FROM players WHERE id=?',[fresh.id])).wechat_openid,code);
    }
    assert.equal((await one('SELECT COUNT(*) n FROM identity_links')).n,0);
  });
  await t.test('并发关联仅一次成功，保留旧号角色和参赛记录，临时会话不继承权限',async()=>{
    const left=await signIn('first','union-first'),right=await signIn('second','union-second');
    const candidates=[left,right];
    const result=await Promise.all(candidates.map(wx=>link(wx,original,[200,409])));
    assert.equal(result.filter(x=>x.ok).length,1);
    const k=result.findIndex(x=>x.ok),accepted=candidates[k],other=candidates[1-k];
    assert.deepEqual(result[k],{ok:true,number:numberOf(old)});
    assert.equal(await api('me',accepted),null);
    assert.equal(await api('me',{token:session}),null);
    const recovered=await signIn(accepted.openid,accepted.unionid);
    const me=await api('me',recovered);
    assert.equal(me.id,old);
    assert.equal(me.rating,1690);
    assert.equal(me.isPlatformAdmin,true);
    assert.ok(me.managedClubIds.includes(club));
    assert.ok(me.memberClubIds.includes(club));
    assert.equal((await one('SELECT player_id FROM registrations WHERE event_id=? AND player_id=?',[event,old])).player_id,old);
    await link(other,original,409);
    assert.equal((await api('me',other)).id,other.id);
    assert.equal((await one('SELECT wechat_openid FROM players WHERE id=?',[old])).wechat_openid,accepted.openid);
    assert.equal((await one('SELECT wechat_openid FROM players WHERE id=?',[accepted.id])).wechat_openid,null);
    assert.equal((await one('SELECT COUNT(*) n FROM identity_links WHERE player_id=? AND placeholder_id=?',[old,accepted.id])).n,1);
    const logs=await sql("SELECT action,target,detail FROM operations WHERE action LIKE 'identity-%'");
    assert.ok(logs.some(x=>x.action==='identity-linked'&&x.target===old));
    assert.ok(logs.some(x=>x.action==='identity-denied'));
    for(const value of [original.email,password,stored,accepted.token,accepted.openid])assert.ok(!JSON.stringify(logs).includes(value));
    assert.equal((await one("SELECT COUNT(*) n FROM notices WHERE player_id=? AND title='微信关联成功'",[old])).n,1);
  });
  await t.test('同一邮箱跨微信请求独立限频，达到上限后正确密码也不能继续提交',async()=>{
    const form={...original,email:'another@example.invalid'};
    await sql("INSERT INTO players(email,password_hash,nickname) VALUES (?,?,'限制测试')",[form.email,stored]);
    for(let i=0;i<3;i++) {
      const current=await signIn('rate-wx-'+i);
      if(i<2) {
        for(let j=0;j<5;j++) await link(current,{...form,password:'wrong-password'},401);
      } else await link(current,form,429);
    }
  });
  await t.test('隐私 · 未同意或未满14不建号，监护码一次有效，撤回后禁止报名和公开',async()=>{
    const teen={openid:'test-teen'};
    const agreement={agree:true,age:'teen',policy:'2.0.2'};
    for(const change of [{age:'child'},{agree:false},{policy:'old'}])await api('auth/wechat',teen,{...agreement,...change},403);
    assert.equal((await one("SELECT COUNT(*) n FROM players WHERE wechat_openid='test-teen'")).n,0);
    teen.token=(await api('auth/wechat',teen,agreement)).sessionToken;
    const guardian=await signIn('test-guardian');
    const {number,ready}=await api('privacy',teen);
    assert.equal(ready,false);
    await api('reapply',teen,{},403);
    await api('auth/wechat',teen,{...agreement,age:'adult'},409);
    const first=await api('privacy/code',teen,{});
    const {code}=await api('privacy/code',teen,{});
    const claim={number,code,confirm:true};
    await api('privacy/guardian',teen,claim,403);
    await api('privacy/guardian',guardian,{...claim,code:first.code},409);
    await api('privacy/guardian',guardian,claim);
    await api('privacy/guardian',guardian,claim,409);
    assert.equal((await api('me',teen)).privacyReady,true);
    await api('privacy/publish',teen,{confirm:true},403);
    await api('privacy/release',guardian,{number,confirm:true});
    await api('events/'+event+'/join',teen,{waiver_agreed:true},403);
    assert.equal((await api('privacy',teen)).ready,false);
  });
  await t.test('隐私 · 默认不公开，授权后开放，撤回后封闭原头像地址、排名和球员卡',async()=>{
    const adult=await signIn('private-adult');
    const avatar='data:image/jpeg;base64,/9j/AAAAAAAAAAAA';
    await sql('INSERT INTO player_details(player_id,avatar_url) VALUES(?,?)',[adult.id,avatar]);
    const key=(await one('SELECT LEFT(SHA2(?,256),16) h',[avatar])).h;
    const path='photo/avatar/'+adult.id+'/'+key;
    const card='players/'+adult.id;
    await api(card,null,undefined,404);
    await api(path,null,undefined,404);
    assert.equal((await api('me/card',adult)).own,true);
    await api('privacy/publish',adult,{confirm:false},400);
    await api('privacy/publish',adult,{confirm:true});
    assert.equal((await api(card,null)).avatar_url,avatar);
    assert.equal((await api(path,null)).image,avatar);
    await api('privacy/hide',adult,{confirm:true});
    await api(path,null,undefined,404);
    await api(card,null,undefined,404);
    await api('privacy/withdraw',adult,{confirm:true});
    assert.equal(await api('me',adult),null);
    await api('auth/wechat',adult,{resumePlayer:adult.id},401);
    adult.token=(await api('auth/wechat',adult,{rightsOnly:true})).sessionToken;
    await api('profile',adult,{nickname:'测试'},403);
    await api('privacy/delete',adult,{confirm:true});
    assert.equal((await one('SELECT avatar_url FROM player_details WHERE player_id=?',[adult.id])).avatar_url,null);
    adult.token=(await api('auth/wechat',adult,{rightsOnly:true})).sessionToken;
    await api('privacy/close',adult,{confirm:true});
    await api('auth/wechat',adult,{rightsOnly:true},404);
    assert.equal((await one('SELECT wechat_openid FROM players WHERE id=?',[adult.id])).wechat_openid,null);
    assert.notEqual((await signIn('private-adult')).id,adult.id);
  });
  await t.test('内容审核 · 人工兜底不可自审，核准仅限本人原文，拒绝和图片均不直接落入业务资料',async()=>{
    const admin=await signIn('moderator'),member=await signIn('author');
    await sql("UPDATE players SET admin=1,review_status='approved' WHERE id=?",[admin.id]);
    await sql("UPDATE players SET review_status='approved' WHERE id=?",[member.id]);
    await api('privacy/close',admin,{confirm:true},409);
    const data={nickname:'模拟公开文案'};
    await api('profile',member,data,423);
    assert.notEqual((await api('me',member)).nickname,data.nickname);
    const [{id}]=(await api('privacy',admin)).queue;
    const grant={id,decision:'allow',confirm:true};
    await api('privacy/review',member,grant,403);
    await api('privacy/review',admin,grant);
    await api('privacy/review',admin,grant,409);
    await api('profile',member,data);
    assert.equal((await api('me',member)).nickname,data.nickname);
    await api('profile',admin,data,423);
    await api('privacy/review',admin,{...grant,id:(await one('SELECT id FROM content_checks WHERE player_id=?',[admin.id])).id},409);
    await api('profile',member,{nickname:'修改过'},423);
    const image={url:'data:image/jpeg;base64,/9j/AAAAAAAAAAAA'};
    await api('community/avatar',member,image,423);
    const queue=(await api('privacy',admin)).queue;
    assert.equal(queue.length,2);
    for(const item of queue)await api('privacy/review',admin,{id:item.id,decision:'deny',confirm:true});
    await api('community/avatar',member,image,400);
    assert.equal((await one('SELECT COUNT(*) n FROM content_checks WHERE player_id=? AND sample IS NOT NULL',[member.id])).n,0);
  });
});
