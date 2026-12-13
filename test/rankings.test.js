import {publicFixtures,reviewedFetch} from './fixtures-privacy.js';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {createDatabasePool} from '../database.js';
import {assignRanks,rankFilter,inScope,qualifying,streakLabel,playerStats} from '../features/rankings.js';

test('实力榜资格按正式比赛确认，刚满 90 天在榜，超过后暂隐',()=>{
  const now=Date.parse('2026-12-01T00:00:00Z');
  const date=d=>new Date(now-d*86400000);
  assert.equal(qualifying(4,date(0),now).remaining,1);
  assert.equal(qualifying(5,date(90),now).eligible,true);
  assert.equal(qualifying(5,date(91),now).inactive,true);
  assert.equal(qualifying(6,date(0),now).eligible,true);
  assert.equal(streakLabel(5,11),'当前 5 连胜');
  assert.equal(streakLabel(4,8),'近 30 天最高 8 连胜');
  assert.equal(streakLabel(4,7),'');
  const games=Array.from({length:10},(_,i)=>({won:i!==8,confirmed_at:date(31-i)}));
  assert.equal(playerStats(games,now).bestStreak,8);
  assert.equal(playerStats(games,now).streak,1);
  assert.equal(playerStats(games,now).recentBest,7);
});
test('缺常住地区不依据旧城市归榜、同分同名次、按完整编号搜索',()=>{
  const p={id:1,nickname:'一号',number:'QT-00000001',rating:1200,club_id:1,city:'徐州市'};
  assert.equal(inScope(p,new URLSearchParams('city=徐州市')),false);
  assert.equal(inScope(p,new URLSearchParams('scope=club&club_id=1')),true);
  const p2={...p,id:2,number:'QT-00000002',nickname:'二号',rating:1400,province:'江苏省',district:'睢宁县'};
  assert.equal(inScope(p2,new URLSearchParams('scope=district&province=江苏省&city=徐州市&district=睢宁县')),true);
  assert.equal(inScope(p2,new URLSearchParams('scope=city&province=其他省&city=徐州市')),false);
  const ranked=assignRanks([p,p2,{...p2,id:3,number:'QT-00000003'}],'rating');
  assert.deepEqual(ranked.map(r=>r.rank),[1,1,3]);
  assert.equal(rankFilter(ranked,'一')[0].rank,3);
  assert.equal(rankFilter(ranked,'qt-00000001')[0].rank,3);
  assert.equal(rankFilter(ranked,'QT-0000').length,0);
});

const testUrl=process.env.TEST_DATABASE_URL;
test('MySQL 8 榜单和档案：公开脱敏、T0仅本人、零变动计入、地区、暂隐恢复、连胜', {skip:!testUrl,timeout:45000},async t=>{
  const url=new URL(testUrl);
  if(!url.pathname||url.pathname==='/')url.pathname='/information_schema';
  const admin=createDatabasePool({DATABASE_URL:url.href});
  const schema='qiutai_ranks_test_'+randomBytes(8).toString('hex');
  let pool,child,created=false;
  t.after(async()=>{
    try{
      if(child&&child.exitCode===null&&child.signalCode===null){
        const closed=once(child,'exit');child.kill();await closed;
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
  const [output]=await Promise.race([once(child.stdout,'data'),once(child,'exit')]);
  assert.match(String(output),/已启动/);
  await publicFixtures(pool);
  const sql=async(...args)=>(await pool.execute(...args))[0];
  const token=randomBytes(32).toString('hex');
  const api=async (path,mine=false)=>{
    const res=await fetch('http://127.0.0.1:'+port+'/api/'+path,{headers:mine?{Authorization:'Bearer '+token}:{}});
    const json=await res.json();assert.equal(res.status,200,JSON.stringify(json));return json;
  };
  await sql(`INSERT INTO players(id,nickname,real_name,phone,rating,review_status) VALUES
    (1,'小王','旧姓名','13900000000',1400,'approved'),(2,'旧姓名二','旧姓名二',NULL,1500,'approved')`);
  await sql("INSERT INTO player_details(player_id,province,city,district) VALUES(1,'江苏省','徐州市','睢宁县')");
  await sql('INSERT INTO sessions VALUES (SHA2(?,256),1,DATE_ADD(NOW(),INTERVAL 1 HOUR))',[token]);
  await sql(`INSERT INTO events(id,title,venue,starts_at,deadline,capacity,tier) VALUES
    (1,'正式赛','球馆',NOW(3),NOW(3),8,'T1'),(2,'隐私练习','球馆',NOW(3),NOW(3),8,'T0')`);
  let order=0;
  const play=async(event,won=true,old=false)=>{
    const {insertId}=await sql(`INSERT INTO matches(event_id,a,b,starts_at,venue,games,status,confirmed_order,confirmed_at)
     VALUES (?,1,2,NOW(3),'球馆',?,'confirmed',?,?)`,[event,won?'[[11,7],[11,8]]':'[[8,11],[6,11]]',++order,new Date(Date.now()-(old?91:0)*86400000)]);
    if(event===1) await sql(`INSERT INTO rating_ledger(match_id,player_id,before_rating,after_rating,qr_weight)
      VALUES(?,1,1400,1400,0),(?,2,1500,1500,0)`,[insertId,insertId]);
  };
  for(let i=0;i<4;i++) await play(1,true,true);
  await play(2,false);
  let board=await api('rankings',true);
  assert.equal(board.own.remaining,1);
  assert.equal(board.qr.length,0);
  await play(1,true,true);
  board=await api('rankings?include_dormant=true',true);
  assert.equal(board.own.inactive,true);
  assert.equal(board.qr.length,0);
  await play(1);
  board=await api('rankings',true);
  assert.deepEqual(board.qr.map(p=>[p.id,p.played,p.wins,p.streak]),[[2,6,0,0],[1,6,6,6]]);
  assert.equal(board.own.qr.rank,2);
  assert.equal(board.own.qr.recentBest,1);
  assert.ok(!JSON.stringify(board).includes('旧姓名'));
  assert.equal((await api('rankings?scope=city&province=江苏省&city=徐州市')).qr.length,1);
  assert.equal((await api('rankings?page=1&q=QT-00000001')).qr[0].rank,2);
  for(let i=0;i<7;i++) await play(1);
  await play(2,false);
  await play(1,false);
  board=await api('rankings');
  const a=board.qr.find(p=>p.id===1);
  assert.equal(a.streak,0);
  assert.equal(a.streakLabel,'近 30 天最高 8 连胜');
  const pub=await api('players/1');
  const own=await api('me/card',true);
  assert.equal(pub.official.length,14);
  assert.equal(pub.nationalRank,2);
  assert.equal(pub.recentBest,8);
  assert.equal(pub.bestStreak,13);
  assert.equal(pub.winRate,93);
  assert.equal(own.practice.length,2);
  assert.equal(own.practiceWins,0);
  assert.equal(own.official[0].after,1400);
  assert.ok(!/隐私练习|旧姓名|13900000000|睢宁县/.test(JSON.stringify(pub)));
  for (const k of ['practice','phone','real_name','city','province','role','admin','review_status','rd'])assert.ok(!(k in pub));
  // Nine results across two divisions: the overall score excludes the lowest station once.
  for(let n=1;n<=9;n++){
    const track=n<=4?'进阶组 U1600':'精英公开组 Open';
    const [{insertId}]=await pool.execute("INSERT INTO events(title,venue,starts_at,deadline,capacity,division,tier,season_id) VALUES('积分赛','球馆',NOW(3),NOW(3),8,?,'T1',?)",[track,board.season.id]);
    await sql("INSERT INTO qp_awards(season_id,event_id,player_id,track,placement,points) VALUES(?,?,1,?,'participant',?)",[board.season.id,insertId,track,n]);
  }
  const overall=(await api('rankings?track=all')).qp[0];
  assert.deepEqual([overall.seasonQp,overall.totalEvents,overall.eventsCounted],[44,9,8]);
  assert.equal((await api('rankings?track=U1600')).qp[0].seasonQp,10);
  assert.equal((await api('rankings?track=Open')).qp[0].seasonQp,35);
  await sql("UPDATE players SET rating_floor=1650 WHERE id=1");
  assert.equal((await api('me',true)).entryRating,1650);
  assert.ok((await api('rankings?track=U1600')).qr.some(p=>p.id===1));
  assert.ok(!(await api('rankings?track=U1900')).qr.some(p=>p.id===1));
  await sql('UPDATE player_privacy SET published=0 WHERE player_id=1');
  const hidden=await api('rankings',true);
  assert.equal(hidden.own.published,false);
  assert.equal(hidden.own.qr,null);
  assert.equal(hidden.own.qp,null);
  assert.ok(![...hidden.qr,...hidden.qp].some(p=>p.id===1));
  assert.equal((await api('rankings?q=QT-00000001')).qr.length,0);
  assert.equal((await api('me/card',true)).nationalRank,null);
});

test('排行榜显示本人水平分和报名核定分，切换为游客后清除本人信息',async()=>{
  let page,me={id:1,review_status:'approved',rating:1250,entryRating:1470};
  const res={qr:[],qp:[],seasons:[],season:{name:'测试赛季',best_n:8},totals:{qr:0,qp:0}};
  const api=async path=>path==='me'?me:res;
  runInNewContext(await readFile('wechat/pages/rankings/index.js','utf8'),{
    Page(def){page=def;},require:key=>key.endsWith('/api')?api:{friendlyDivShort:{}},
    wx:{getStorageSync:()=>null},clearTimeout
  });
  page.setData=(patch,cb)=>{Object.assign(page.data,patch);cb?.();};
  await page.initialize();
  assert.match(page.data.entryNote,/水平分 1250.*核定分 1470.*峰值/);
  me=null;
  await page.initialize();
  assert.equal(page.data.entryNote,'');
});
