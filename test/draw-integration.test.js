import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drawApi, refreshDrawResults } from '../features/draw.js';
import { createDatabasePool } from '../database.js';

const testUrl=process.env.TEST_DATABASE_URL;
test('MySQL 8 单打全流程：签到锁定、伤退、晋级、并发结算、改判防错', {skip:!testUrl,timeout:45000}, async t=>{
  const url=new URL(testUrl);
  if (!url.pathname||url.pathname==='/') url.pathname='/information_schema';
  const schema='qiutai_draw_test_'+randomBytes(8).toString('hex');
  const admin=createDatabasePool({DATABASE_URL:url.href});
  let pool,created=false;
  t.after(async()=>{
    try {
      if (pool) await pool.end();
      if (created) await admin.query('DROP DATABASE '+schema);
    } finally {await admin.end();}
  });
  await admin.query('CREATE DATABASE '+schema+' CHARACTER SET utf8mb4');
  created=true;
  url.pathname='/'+schema;
  pool=createDatabasePool({DATABASE_URL:url.href});
  const sql=async (...args)=>(await pool.execute(...args))[0];
  for(const f of ['schema','features/privacy','features/core','features/event','features/draw','features/draw']) {
    const file=await readFile(new URL('../'+f+'.sql',import.meta.url),'utf8');
    for(const stmt of file.split(';').map(s=>s.trim()).filter(Boolean)) await pool.query(stmt);
  }
  await publicFixtures(pool);
  await sql("INSERT INTO players(id,nickname,review_status) VALUES (99,'主办','approved')");
  await sql(`INSERT INTO events(id,title,venue,starts_at,deadline,capacity,season_id,tier)
    VALUES (1,'测试单打','A馆',NOW(3),NOW(3),8,(SELECT id FROM seasons LIMIT 1),'T2')`);
  for(let id=1;id<=8;id++) {
    await sql("INSERT INTO players(id,nickname,review_status) VALUES (?,?,'approved')",[id,'选手'+id]);
    await sql('INSERT INTO registrations(event_id,player_id) VALUES (1,?)',[id]);
  }
  async function transaction(fn){
    const db=await pool.getConnection();
    try{await db.beginTransaction();const out=await fn(db);await db.commit();return out;}
    catch(e){await db.rollback();throw e;}finally{db.release();}
  }
  const api=(action='',data={},id=99)=>drawApi({
    path:'/api/draw/1'+(action?'/'+action:''),method:action?'POST':'GET',data,me:{id},transaction,
    canOrganizeEvent:async(_,me)=>me.id===99
  });
  const config={mode:'group',tables:4,groups:2,advance:2,bronze:true};
  await assert.rejects(api('configure',{config},1),/管理权限/);
  await api('configure',{config});
  await sql('INSERT INTO event_reconfirm VALUES(1,8,DATE_ADD(NOW(),INTERVAL 1 DAY),0)');
  await assert.rejects(api('check-in',{},8),/确认赛事/);
  await assert.rejects(api('check-in',{playerId:2},1),/自己签到/);
  for(let id=1;id<8;id++) await api('check-in',{},id);
  const before=await api('preview');
  await assert.rejects(api('start',{rev:before.rev}),/待确认/);
  await sql('DELETE FROM event_reconfirm WHERE event_id=1');
  await api('check-in',{playerId:8});
  await assert.rejects(api('start',{rev:before.rev}),/变化/);
  const {rev,summary}=await api('preview');
  assert.equal(summary.total,16);
  await api('start',{rev});
  await assert.rejects(api('check-in',{cancel:true},1),/锁定/);
  let page=await api();
  await assert.rejects(api('advance',{rev:page.rev}),/全部对局/);
  const g=page.games.find(m=>m.a===8||m.b===8);
  const ruling={table:g.table_no,matchId:g.match,playerId:8,reason:'测试伤退'};
  await sql('UPDATE events SET starts_at=DATE_ADD(NOW(3),INTERVAL 1 HOUR) WHERE id=1');
  await assert.rejects(api('judge',{...ruling,rev:(await api()).rev}),/尚未开赛/);
  await sql('UPDATE events SET starts_at=NOW(3) WHERE id=1');
  page=await api();
  await assert.rejects(api('judge',{...ruling,partial:[[11,5],[11,7]],rev:page.rev}),/已有完整胜负/);
  await assert.rejects(api('judge',{...ruling,partial:[[2,3],[11,7]],rev:page.rev}),/最后一局/);
  await api('judge',{...ruling,partial:[[11,7],[3,5]],rev:page.rev});
  const publicView=await api('',{},1);
  assert.ok(!JSON.stringify(publicView).includes('测试伤退'));
  for(let i=0;i<10;i++){
    await sql(`UPDATE matches SET status='confirmed', confirmed_order=id,confirmed_at=NOW(3),
      games=IF(a<b,'[[11,8],[11,7]]','[[7,11],[8,11]]') WHERE status='scheduled'`);
    page=await api();
    if(page.action==='finish') break;
    assert.ok(page.action);
    await api('advance',{rev:page.rev});
  }
  assert.equal(page.action,'finish');
  const final=page.games.find(m=>!m.bronze);
  assert.deepEqual(page.standings.slice(0,4).map(p=>p.points),[100,70,50,40]);
  assert.equal(page.standings.find(p=>p.id===8).points,0);
  const results=await Promise.allSettled([1,2].map(()=>api('finish',{rev:page.rev})));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.ok((await sql('SELECT ended_at FROM event_control'))[0].ended_at);
  assert.equal((await sql('SELECT * FROM notices')).length,8);
  assert.equal((await sql('SELECT * FROM qp_awards')).length,7);
  const ended=await api();
  assert.equal(ended.phase,'ended');
  assert.equal(ended.history.length,14);
  const flip=(m,decision)=>transaction(async db=>{
    await db.execute('UPDATE matches SET games=? WHERE id=?',[JSON.stringify(m.games.map(([a,b])=>[b,a])),m.id]);
    await refreshDrawResults(db,1,decision);
  });
  const semi=ended.history.find(m=>m.stage==='ko'&&m.round===1);
  const decision={caseId:15,actor:99,matchId:semi.id,reason:'平台核实，保留原签'};
  await assert.rejects(flip(semi),err=>{
    assert.match(err.message,/后续/);
    assert.equal(err.drawDecision,'preserve');
    decision.action=err.drawDecision;
    decision.digest=err.drawDigest;
    return true;
  });
  await assert.rejects(flip(semi,{...decision,action:'redraw'}),/退回/);
  await assert.rejects(flip(semi,{...decision,digest:'stale'}),/退回/);
  assert.deepEqual((await api()).history.find(m=>m.id===semi.id).games,semi.games);
  await flip(semi,decision);
  const adjudicated=await api('',{},1);
  assert.deepEqual(adjudicated.standings.map(p=>[p.id,p.rank,p.points]),ended.standings.map(p=>[p.id,p.rank,p.points]));
  assert.notEqual(adjudicated.history.find(m=>m.id===semi.id).win,semi.win);
  assert.deepEqual(adjudicated.history.find(m=>m.id===final.id).games,final.games);
  assert.equal(adjudicated.rulings[0].matchId,semi.id);
  assert.ok(!JSON.stringify(adjudicated).includes(decision.reason));
  assert.equal((await sql("SELECT detail FROM operations WHERE action='draw-ruling' AND target=1"))[0].detail.reason,decision.reason);
  assert.equal((await sql("SELECT COUNT(*) n FROM notices WHERE event_id=1 AND title='平台赛程裁定'"))[0].n,8);
  await flip(final);
  const corrected=await api();
  assert.notEqual(corrected.standings[0].id,page.standings[0].id);
  assert.equal((await sql("SELECT player_id FROM qp_awards WHERE placement='champion'"))[0].player_id,corrected.standings[0].id);

  // A new draw must never reuse an ID whose score editor may already be open.
  await sql(`INSERT INTO events(id,title,venue,starts_at,deadline,capacity,season_id,tier)
    VALUES (2,'另一场单打','B馆',NOW(3),NOW(3),4,(SELECT id FROM seasons LIMIT 1),'T2')`);
  const second=(action='',data={})=>drawApi({
    path:'/api/draw/2'+(action?'/'+action:''),method:action?'POST':'GET',data,me:{id:99},transaction,
    canOrganizeEvent:async(_,me,club,eventId)=>me.id===99&&eventId===2,
  });
  for(let id=1;id<=4;id++) await sql('INSERT INTO registrations(event_id,player_id) VALUES(2,?)',[id]);
  await second('configure',{config:{mode:'knockout',bye:'random',tables:2,bronze:true}});
  for(let id=1;id<=4;id++) await second('check-in',{playerId:id});
  await second('start',{rev:(await second('preview')).rev});
  await sql(`UPDATE matches SET status='confirmed',confirmed_order=id,confirmed_at=NOW(3),
    games='[[11,8],[11,7]]' WHERE event_id=2 AND status='scheduled'`);
  const round=await second();
  await second('advance',{rev:round.rev});
  const old=await second(), changed=round.games[0];
  const redraw={caseId:25,actor:99,matchId:changed.id,reason:'核对两台尚未开打'};
  const change=approval=>transaction(async db=>{
    await db.execute("UPDATE matches SET games='[[8,11],[7,11]]' WHERE id=?",[changed.id]);
    await refreshDrawResults(db,2,approval);
  });
  await assert.rejects(change(),err=>{
    assert.equal(err.drawDecision,'redraw');
    redraw.action=err.drawDecision;
    redraw.digest=err.drawDigest;
    return true;
  });
  await sql(`INSERT INTO casework(id,author,kind,object_id,detail,payload)
    VALUES (25,99,'correction',?,'赛程复核',?)`,[changed.id,JSON.stringify({drawDecision:redraw.action})]);
  const paused=await second();
  assert.equal(paused.pendingRuling,true);
  assert.equal(paused.action,undefined);
  assert.equal((await api()).pendingRuling,false);
  for (const action of ['advance','finish','judge']) await assert.rejects(second(action,{rev:paused.rev}),/平台复核/);
  await change(redraw);
  await sql("UPDATE casework SET status='approved' WHERE id=25");
  const fresh=await second();
  assert.equal(fresh.pendingRuling,false);
  assert.equal(fresh.games.length,2);
  assert.equal(fresh.games[0].a,changed.b);
  assert.equal(fresh.games[1].a,changed.a);
  assert.ok(fresh.games.every(g=>!old.games.some(prev=>prev.id===g.id)));
  assert.equal((await sql("SELECT COUNT(*) n FROM matches WHERE event_id=2 AND status='void'"))[0].n,2);
  assert.deepEqual((await api()).standings,corrected.standings);
  await assert.rejects(second('advance',{rev:old.rev}),/变化/);
});
