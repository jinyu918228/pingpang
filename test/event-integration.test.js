import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {createDatabasePool} from '../database.js';
import {eventApi,eventReminders} from '../features/event.js';

const testDb=process.env.TEST_DATABASE_URL;
test('MySQL 8 改期、确认与超时、名额保护、退款、取消、权限和公开名单', {skip:!testDb,timeout:30000},async t=>{
  const url=new URL(testDb);
  if (!url.pathname || url.pathname==='/') url.pathname='/information_schema';
  const admin=createDatabasePool({...process.env,DATABASE_URL:url.href});
  const schema='event_test_'+randomBytes(10).toString('hex');
  let pool,created=false;
  t.after(async()=>{
    try {
      if(pool) await pool.end();
      if(created) await admin.query('DROP DATABASE '+schema);
    } finally { await admin.end(); }
  });
  await admin.query('CREATE DATABASE '+schema+' CHARACTER SET utf8mb4');
  created=true;
  url.pathname='/'+schema;
  pool=createDatabasePool({...process.env,DATABASE_URL:url.href});
  const rows=async(db,sql,params)=>(await db.execute(sql,params))[0];
  const row=async(...args)=>(await rows(...args))[0];
  const query=(...args)=>rows(pool,...args);
  for(const f of ['schema','features/core','features/draw','features/team','features/event','features/event']) {
    const sql=await readFile(new URL('../'+f+'.sql',import.meta.url),'utf8');
    for(const part of sql.split(';').map(x=>x.trim()).filter(Boolean)) await pool.query(part);
  }
  const transaction=async fn=>{
    const db=await pool.getConnection();
    try {await db.beginTransaction();const v=await fn(db);await db.commit();return v;}
    catch (err){await db.rollback();throw err;}finally{db.release();}
  };
  const season=await row(pool,'SELECT id FROM seasons LIMIT 1');
  const api=(op,data,player=9)=>eventApi({
    path:'/api/event/1/'+op,method:data?'POST':'GET',data,me:player?{id:player}:null,
    row,rows,integer:Number,clean:v=>String(v).trim(),transaction,seasonForTime:async()=>season,
    canOrganizeEvent:async(db,actor)=>actor.id===9,fail:(code,message)=>{throw Object.assign(new Error(message),{status:code});},
  });
  await query("INSERT INTO players(id,nickname,real_name) VALUES(1,'甲','甲'),(2,'乙','姓名二'),(3,'丙','姓名三'),(9,'馆长','姓名九')");
  await query(`INSERT INTO events(id,title,venue,starts_at,deadline,capacity,season_id,fee_yuan)
    VALUES(1,'测试单打','A馆',DATE_ADD(NOW(3),INTERVAL 30 HOUR),DATE_SUB(NOW(3),INTERVAL 1 HOUR),4,?,20)`,[season.id]);
  await query('INSERT INTO registrations(event_id,player_id) VALUES (1,1),(1,2),(1,3)');
  await api('payment',{player_id:1,payment:'paid'});
  const guest=await api('roster',undefined,null);
  assert.equal(guest.people.length,3);
  assert.deepEqual(guest.accounts,[]);
  assert.deepEqual(guest.receipts,[]);
  assert.equal(guest.people[0].nickname,'球友1');
  for(const field of ['payment','phone','real_name']) assert.equal(field in guest.people[0],false);
  assert.equal((await api('roster')).people[0].payment,'paid');
  const change={starts_at:new Date(Date.now()+36*3600000).toISOString(),venue:'B馆',city:'徐州',
    fee_yuan:20,capacity:4,reason:'换馆',revision:0,hours:6};
  await assert.rejects(api('change',change,1),/仅本场/);
  assert.equal((await api('change',change)).major,true);
  const reopen={deadline:new Date(Date.now()+86400000).toISOString(),revision:1};
  await assert.rejects(api('reopen',reopen),/等待/);
  assert.equal((await api('roster',undefined,null)).people.length,0);
  assert.equal((await api('roster')).people.length,3);
  await assert.rejects(api('confirm',{revision:0},2),/更新/);
  await api('confirm',{revision:1},2);
  await api('leave',{revision:1},1);
  assert.equal((await api('roster')).accounts[0].payment,'paid');
  await api('payment',{player_id:1,payment:'refunded'});
  assert.equal((await api('roster')).accounts[0].payment,'refunded');
  await assert.rejects(api('payment',{player_id:1,payment:'paid',previous:'unpaid',amount_yuan:20}),/收款状态/);
  const {receipts}=await api('roster');
  assert.deepEqual(receipts.map(r=>[r.status,r.due_yuan,r.amount_yuan,r.handled_by]),[['refunded',20,20,'馆长'],['paid',20,20,'馆长']]);
  await query('UPDATE event_reconfirm SET confirm_until=DATE_ADD(NOW(3),INTERVAL 10 MINUTE)');
  await eventReminders(pool);
  await eventReminders(pool);
  assert.equal((await query("SELECT * FROM notices WHERE player_id=3 AND title='确认期限即将截止'")).length,1);
  await query('UPDATE event_reconfirm SET confirm_until=DATE_SUB(NOW(3),INTERVAL 1 SECOND)');
  await eventReminders(pool);
  assert.equal((await query('SELECT * FROM registrations')).length,1);
  await api('reopen',reopen);
  assert.equal((await api('roster',undefined,null)).people[0].id,2);
  await api('cancel',{reason:'闭馆',revision:2});
  await assert.rejects(api('change',{...change,revision:3}),/已取消/);
  assert.equal((await query("SELECT * FROM notices WHERE player_id=2 AND title='赛事已取消'")).length,1);
});
