import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {createDatabasePool} from '../database.js';
import {numberOf} from '../features/official.js';

const database=process.env.TEST_DATABASE_URL;
test('MySQL 8 小程序记分、临时授权、双人复核及结赛后申诉', {skip:!database,timeout:60000}, async t=>{
  const url=new URL(database);
  if (!url.pathname||url.pathname==='/') url.pathname='/information_schema';
  const admin=createDatabasePool({DATABASE_URL:url.href});
  const schema='qiutai_official_test_'+randomBytes(8).toString('hex');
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
  const env={...process.env,DATABASE_URL:url.href,HOST:'127.0.0.1',PORT:String(port),TZ:'UTC'};
  pool=createDatabasePool(env);
  child=spawn(process.execPath,['server.js'],{env,stdio:['ignore','pipe','inherit']});
  const [started]=await Promise.race([once(child.stdout,'data'),once(child,'exit')]);
  assert.match(String(started),/已启动/);
  const sql=async(...args)=>(await pool.execute(...args))[0];
  const one=async(...args)=>(await sql(...args))[0];
  const tokens={};
  for(const [id,name] of [[1,'甲'],[2,'乙'],[3,'馆长'],[4,'记分员'],[5,'裁判'],[6,'无关球员'],[7,'平台'],[8,'另一管理员']]) {
    await sql("INSERT INTO players(id,nickname,review_status,admin) VALUES (?,?,'approved',?)",[id,name,id===7]);
    tokens[id]=randomBytes(32).toString('hex');
    await sql('INSERT INTO sessions VALUES(SHA2(?,256),?,DATE_ADD(NOW(),INTERVAL 1 HOUR))',[tokens[id],id]);
  }
  const club=(await sql("INSERT INTO clubs(name,owner_id) VALUES ('测试球馆',3)")).insertId;
  const second=(await sql("INSERT INTO clubs(name,owner_id) VALUES ('双人复核球馆',3)")).insertId;
  await sql('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,8,3)',[second]);
  const api=async(id,path,data,expected=200)=>{
    const response=await fetch('http://127.0.0.1:'+port+'/api/'+path,{
      headers:{Authorization:'Bearer '+tokens[id],'Content-Type':'application/json'},
      method:data===undefined?'GET':'POST',body:JSON.stringify(data)
    });
    const result=await response.json();
    const allowed=Array.isArray(expected)?expected:[expected];
    assert.ok(allowed.includes(response.status),id+' '+path+' '+response.status+' '+JSON.stringify(result));
    return result;
  };
  async function event(clubId=club) {
    const e=await sql(`INSERT INTO events(title,venue,starts_at,deadline,capacity,club_id,tier)
      VALUES('临时授权测试','A馆',NOW(3)-INTERVAL 10 MINUTE,NOW(3)-INTERVAL 1 HOUR,8,?,'T1')`,[clubId]);
    await sql('INSERT INTO registrations(event_id,player_id) VALUES (?,1),(?,2),(?,3)',[e.insertId,e.insertId,e.insertId]);
    return e.insertId;
  }
  async function pair(id,a=1,b=2,table) {
    const m=await sql("INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES(?,?,?,NOW(3),'A馆','scheduled')",[id,a,b]);
    if (table) await sql('INSERT INTO live_tables(match_id,table_no) VALUES(?,?)',[m.insertId,table]);
    return m.insertId;
  }
  const mode=(id,mode,double_check,expected)=>api(3,'official/'+id+'/mode',{mode,double_check},expected);
  const grant=(id,who,duty,scope='event',target=0,expected)=>api(3,'official/'+id+'/grant',{number:numberOf(who),duty,scope,target},expected);
  const act=(who,m,action,body,expected)=>api(who,'matches/'+m+'/'+action,body,expected);
  const get=m=>one('SELECT * FROM matches WHERE id=?',[m]);
  const ledger=m=>sql('SELECT * FROM rating_ledger WHERE match_id=?',[m]);
  const games=[[11,8],[11,7]];
  const report={games,expected:0};
  const confirm={expected:1};
  await t.test('退回重录、授权撤销、跨赛事和旧页面禁止覆盖',async()=>{
    const e=await event(),m=await pair(e),other=await pair(await event());
    await mode(e,'admin',false);
    await api(6,'official/'+e+'/grant',{number:numberOf(4),duty:'score',scope:'event'},403);
    await grant(e,4,'score','match',other,409);
    await grant(e,4,'score','match',m);
    const cards=await api(4,'events?view=current');
    const ongoing=cards.find(item=>item.id===e);
    assert.equal(ongoing.elapsed,false);
    assert.equal(ongoing.can_organize,false);
    assert.equal(ongoing.nonvoid_count,1);
    assert.equal(ongoing.pairing_count,1);
    assert.equal(ongoing.completed_count,0);
    assert.ok(ongoing.active_matches[0].actions.includes('report'));
    assert.equal((await api(4,'events?view=history')).some(item=>item.id===e),false);
    await act(4,other,'report',{games},403);
    await act(6,m,'report',{games},403);
    await act(4,m,'report',report);
    await act(4,m,'confirm',{},403);
    await act(3,m,'return-score',confirm);
    const returned=await get(m);
    assert.equal(returned.status,'scheduled');
    assert.equal(returned.games,null);
    assert.equal(returned.reporter,null);
    await act(4,m,'report',{games},409);
    await act(4,m,'report',report,409);
    const staff=(await api(3,'official/'+e)).staff[0];
    await api(3,'official/'+e+'/revoke',{staffId:staff.id});
    await act(4,m,'report',{games,expected:2},403);
    await act(3,m,'report',{games,expected:2});
    await act(3,m,'confirm',{},409);
    await act(3,m,'confirm',confirm,409);
    assert.equal((await ledger(m)).length,0);
    await act(3,m,'confirm',{expected:3});
    assert.equal((await ledger(m)).length,2);
    await act(4,m,'correct',{games,reason:'无权更正',expected:3},403);
    assert.equal((await sql("SELECT * FROM notices WHERE player_id=4 AND title='比分退回重录'")).length,1);
  });
  await t.test('指定球台代确认、参赛管理员回避、无裁判时由对手核对',async()=>{
    const e=await event(),m=await pair(e,3,2,3),other=await pair(e,3,1,4);
    await mode(e,'admin',false);
    await grant(e,4,'score','table',3);
    await grant(e,4,'ref','table',3);
    await grant(e,3,'ref');
    await act(4,other,'report',report,403);
    await act(4,m,'report',report);
    await act(3,m,'confirm',confirm,403);
    await act(2,m,'confirm',confirm,403);
    await act(4,m,'confirm',confirm);
    await act(3,other,'report',report);
    await act(4,other,'confirm',confirm,403);
    await act(3,other,'confirm',confirm,403);
    await act(1,other,'confirm',confirm);
    assert.equal((await get(other)).status,'confirmed');
  });
  await t.test('直接确认、强制双人复核、兼任角色不能绕过复核',async()=>{
    const direct=await event(),match=await pair(direct);
    await mode(direct,'direct',true,400);
    await mode(direct,'direct',false);
    await grant(direct,4,'score');
    await act(4,match,'report',report);
    await act(4,match,'confirm',confirm);
    const e=await event(second),m=await pair(e);
    await mode(e,'admin',true);
    await grant(e,3,'ref');
    await act(3,m,'report',report);
    await mode(e,'direct',false,409);
    await act(3,m,'confirm',confirm,403);
    await act(2,m,'confirm',confirm,403);
    await act(8,m,'confirm',confirm);
    assert.equal((await one('SELECT confirmed_by FROM score_state WHERE match_id=?',[m])).confirmed_by,8);
  });
  await t.test('双方确认须第三人录分、单方确认不结算、重录清空原确认',async()=>{
    const e=await event(),m=await pair(e);
    await mode(e,'players',true);
    await grant(e,1,'score');
    await grant(e,4,'score');
    await act(1,m,'report',report,403);
    await act(4,m,'report',report);
    await act(3,m,'confirm',confirm,403);
    assert.equal((await act(1,m,'confirm',confirm)).waiting,true);
    await act(1,m,'confirm',confirm,403);
    assert.equal((await get(m)).status,'reported');
    assert.equal((await ledger(m)).length,0);
    await act(2,m,'return-score',confirm);
    await act(4,m,'report',{games,expected:2});
    const state=await one('SELECT * FROM score_state WHERE match_id=?',[m]);
    assert.ok(!state.a_ok&&!state.b_ok);
    await act(1,m,'confirm',confirm,409);
    await Promise.all([1,2].map(id=>act(id,m,'confirm',{expected:3})));
    assert.equal((await get(m)).status,'confirmed');
    assert.equal((await ledger(m)).length,2);
  });
  await t.test('结赛后申诉、超时升级、胜负变更须平台审核、审批后重算名次分',async()=>{
    const e=await event();
    const draw=(action,data)=>api(3,'draw/'+e+(action?'/'+action:''),data);
    await draw('configure',{config:{mode:'league'}});
    for(const playerId of [1,2]) await draw('check-in',{playerId});
    const preview=await draw('preview',{});
    await draw('start',{rev:preview.rev});
    const m=(await draw()).games[0].id;
    await grant(e,4,'score');
    await act(4,m,'report',report);
    await act(3,m,'confirm',confirm);
    await api(1,'official/'+m+'/appeal',{detail:'尚未结赛'},409);
    const pre=await draw();
    assert.equal(pre.action,'finish');
    await draw('finish',{rev:pre.rev});
    await grant(e,5,'score','event',0,409);
    await act(4,m,'correct',{games,expected:1,reason:'授权已过期'},403);
    await api(6,'official/'+m+'/appeal',{detail:'非本人'},409);
    const proof='data:image/jpeg;base64,/9j/2Q==';
    await api(1,'official/'+m+'/appeal',{detail:'核实胜负',proof});
    await api(1,'official/'+m+'/appeal',{detail:'重复'},409);
    const appeal=(await api(1,'official/cases'))[0];
    assert.equal(appeal.hasProof,1);
    assert.ok(!JSON.stringify(appeal).includes(proof));
    const evidence='official/'+appeal.id+'/evidence';
    for(const id of [1,3,7])assert.deepEqual((await api(id,evidence)).files,[proof]);
    for(const id of [2,6,8])await api(id,evidence,undefined,403);
    assert.equal((await api(6,'official/cases')).length,0);
    await api(1,'official/'+appeal.id+'/escalate',{},409);
    await api(3,'official/'+appeal.id+'/answer',{reply:'已核实第一阶段'});
    await api(1,'official/'+appeal.id+'/escalate',{});
    await api(3,'official/'+appeal.id+'/answer',{reply:'主办不能代平台审理'},403);
    await api(7,'official/'+appeal.id+'/answer',{reply:'平台已复核'});
    assert.equal((await api(1,'official/cases'))[0].status,'closed');
    await api(2,'official/'+m+'/appeal',{detail:'另一位球员申诉'});
    const later=(await api(2,'official/cases'))[0];
    await sql('UPDATE casework SET created_at=NOW(3)-INTERVAL 49 HOUR WHERE id=?',[later.id]);
    await sql('UPDATE event_control SET ended_at=NOW(3)-INTERVAL 73 HOUR WHERE event_id=?',[e]);
    await api(2,'official/'+later.id+'/escalate',{});
    await api(7,'official/'+later.id+'/answer',{reply:'超过申诉期仍处理已提交工单'});
    await api(1,'official/'+m+'/appeal',{detail:'超过时限'},409);
    const small=[[11,9],[11,7]];
    const reason='核对原始记录';
    await act(3,m,'correct',{games:small,expected:1,reason});
    assert.deepEqual((await get(m)).games,small);
    await act(3,m,'correct',{games,reason},409);
    assert.deepEqual((await get(m)).games,small);
    const flipped=[[9,11],[8,11]];
    const request={games:flipped,expected:2,reason};
    const prior=await draw();
    assert.equal((await act(3,m,'correct',request)).review,true);
    await act(3,m,'correct',request,409);
    const work=(await api(7,'official/cases')).find(x=>x.kind==='correction'&&x.object_id===m);
    assert.equal(work.status,'pending');
    assert.deepEqual((await get(m)).games,small);
    assert.deepEqual((await draw()).standings,prior.standings);
    const approval='official/'+work.id+'/approve';
    await api(3,approval,{reply:'本人不可审核'},403);
    await api(6,approval,{reply:'普通用户无权'},403);
    await api(7,approval,{reply:'同意更正胜负'});
    assert.deepEqual((await get(m)).games,flipped);
    const final=await draw();
    assert.notEqual(final.standings[0].id,prior.standings[0].id);
    assert.deepEqual((await sql('SELECT player_id,points FROM qp_awards WHERE event_id=? ORDER BY points DESC',[e]))
      .map(x=>[x.player_id,x.points]),[[final.standings[0].id,40],[final.standings[1].id,28]]);
    assert.equal((await sql('SELECT * FROM corrections WHERE match_id=?',[m])).length,2);
    assert.equal((await ledger(m)).length,2);
    assert.equal((await sql("SELECT * FROM notices WHERE event_id=? AND title LIKE '比分更正%'",[e])).length,4);
  });
  await t.test('大循环仅小分变化也能影响排名，必须先审再发分',async()=>{
    const e=await event();
    const draw=(action,data)=>api(3,'draw/'+e+(action?'/'+action:''),data);
    await draw('configure',{config:{mode:'league'}});
    for(const playerId of [1,2,3]) await draw('check-in',{playerId});
    const preview=await draw('preview',{});
    await draw('start',{rev:preview.rev});
    const beats={1:2,2:3,3:1};
    const margins={1:4,2:8,3:9};
    let first;
    for(let i=0;i<3;i++) {
      const page=await draw();
      const m=page.games[0];
      const victor=beats[m.a]===m.b?m.a:m.b;
      const game=victor===m.a?[11,margins[victor]]:[margins[victor],11];
      if(victor===1)first=m;
      await act(7,m.id,'report',{games:[game,game],expected:0});
      await act(7,m.id,'confirm',{expected:1});
      const done=await draw();
      await draw(done.action==='finish'?'finish':'advance',{rev:done.rev});
    }
    const champion=async()=>(await one("SELECT player_id FROM qp_awards WHERE event_id=? AND placement='champion'",[e])).player_id;
    assert.equal(await champion(),1);
    const revised=first.a===1?[11,9]:[9,11];
    const proposed=await act(3,first.id,'correct',{expected:1,games:[revised,revised],reason:'小分笔误'});
    assert.equal(proposed.review,true);
    assert.equal(await champion(),1);
    const work=(await api(7,'official/cases')).find(x=>x.kind==='correction'&&x.object_id===first.id);
    await api(7,'official/'+work.id+'/approve',{reply:'同意修改小分'});
    assert.equal(await champion(),2);
  });
  await t.test('预排不等于开赛，前往现场前不能入账',async()=>{
    const e=await event(),m=await pair(e);
    await sql('UPDATE events SET starts_at=NOW(3)+INTERVAL 1 DAY WHERE id=?',[e]);
    await act(3,m,'report',report,409);
    assert.equal((await get(m)).status,'scheduled');
    assert.equal((await ledger(m)).length,0);
  });
  await t.test('0、3、5 场练习后同样的首场正式分与定级参数完全一致',async()=>{
    const snapshots=[];
    for (const count of [0,3,5]) {
      const a=100+count*2,b=a+1;
      await sql("INSERT INTO players(id,nickname,review_status) VALUES (?,'测试甲','approved'),(?,'测试乙','approved')",[a,b]);
      const practice=await event(), official=await event();
      await sql("UPDATE events SET tier='T0' WHERE id=?",[practice]);
      for(let i=0;i<count;i++){
        const m=await pair(practice,a,b);
        await act(3,m,'report',report);await act(3,m,'confirm',confirm);
        assert.deepEqual(await ledger(m),[]);
      }
      const m=await pair(official,a,b);
      await act(3,m,'report',report);await act(3,m,'confirm',confirm);
      snapshots.push(await sql('SELECT before_rating,after_rating,before_rd,after_rd,repeat_factor FROM rating_ledger WHERE match_id=? ORDER BY player_id',[m]));
    }
    assert.equal(snapshots[0].length,2);
    assert.deepEqual(snapshots[1],snapshots[0]);assert.deepEqual(snapshots[2],snapshots[0]);
  });
});
