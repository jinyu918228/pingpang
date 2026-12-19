// Start the actual local API against a new, loopback-only MySQL fixture.
// Move only synthetic deadlines, never the system clock or a cloud database.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {appId,host,isolatedDatabase,ready,stop} from './isolated-fixture.mjs';
import {phone} from './rehearsal/tournament.mjs';

test('候补确认、隐私操作和服务唤醒',async t=>{
  let server;
  const entry=fileURLToPath(new URL('../cloudrun/server.js',import.meta.url));
  const {db,info,serviceEnv,apiPort}=await isolatedDatabase(t,entry,()=>stop(server));
  const sql=async(statement,params=[])=>(await db.execute(statement,params))[0];
  const first=async(...args)=>(await sql(...args))[0];
  const start=async(failId=0)=>{
    await stop(server);
    const fault=new URL('./fake-waitlist-failure.mjs',import.meta.url);
    server=spawn(process.execPath,failId?['--import',fault.href,entry]:[entry],{
      env:failId?{...serviceEnv,FAIL_OFFER_ONCE:String(failId)}:serviceEnv,
      stdio:failId?['ignore','pipe','pipe','ipc']:'pipe',
    });
    await ready(server,/已启动/,'临时业务服务');
  };
  await start();
  t.diagnostic('临时 MySQL '+info.version+'，本机服务与模拟微信身份');
  const club=(await first('SELECT id FROM clubs LIMIT 1')).id;
  let number=0;
  async function register(){
    const n=++number;
    const user=phone(appId,async({path,method,header,data})=>{
      assert.ok(path.startsWith('/api/'));
      const res=await fetch('http://'+host+':'+apiPort+path,{
        method,body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{...header,connection:'close','X-WX-APPID':appId,'X-WX-OPENID':'synthetic-wait-'+n},
      });
      return {statusCode:res.status,data:await res.json()};
    });
    await user.api('auth/wechat',{age:'adult',agree:true,policy:'2.0.4'});
    await user.api('reapply',{real_name:'模拟球员',phone:String(13000001000+n),
      gender:'F',city:'徐州市',initial_rating:1350});
    const me=await user.api('me');
    assert.equal(me.review_status,'approved');
    return {...user,id:me.id};
  }
  const [a,b,c,d,extra]=[await register(),await register(),await register(),await register(),await register()];
  const create=async(title,format='singles')=>{
    const {insertId:id}=await sql(`INSERT INTO events(title,venue,starts_at,deadline,capacity,format,club_id)
      VALUES(?,'演练馆',NOW(3)+INTERVAL 3 HOUR,NOW(3)+INTERVAL 2 HOUR,2,?,?)`,[title,format,club]);
    await sql("INSERT INTO event_control(event_id,mode) VALUES(?,'players')",[id]);
    if(format==='singles')await sql('INSERT INTO event_wait_rules(event_id,offer_minutes) VALUES(?,30)',[id]);
    return id;
  };
  const act=(p,id,op)=>p.api('events/'+id+'/'+op,{waiver_agreed:true});
  const card=async(p,id)=>{
    await p.events.refresh();
    assert.equal(p.events.data.loadError,'');
    const found=p.events.data.visibleEvents.find(row=>row.id===id);
    assert.ok(found,'赛事应显示在首页');
    return found;
  };
  const noticeCount=async(id,p,title='候补名额已到')=>
    (await first('SELECT COUNT(*) n FROM notices WHERE event_id=? AND player_id=? AND title=?',[id,p.id,title])).n;
  await t.test('重启按旧确认记录恢复开赛前退出资格，不带给后来重报者',async()=>{
    const id=await create('历史改期');
    await act(a,id,'join');
    await act(b,id,'join');
    await sql("UPDATE registrations SET created_at=NOW(3)-INTERVAL 2 HOUR WHERE event_id=? AND player_id=?",[id,a.id]);
    for(const p of [a,b])await sql("INSERT INTO operations(actor,action,target,created_at) VALUES (?,'event-confirm',?,NOW(3)-INTERVAL 1 HOUR)",[p.id,id]);
    await sql('UPDATE events SET deadline=NOW(3)-INTERVAL 1 MINUTE WHERE id=?',[id]);
    await start();
    assert.ok((await card(a,id)).canWithdraw);
    assert.ok(!(await card(b,id)).canWithdraw);
    await a.api('event/'+id+'/leave',{revision:0});
    await start();
    assert.equal((await first('SELECT COUNT(*) n FROM event_change_exits WHERE event_id=?',[id])).n,0);
  });
  const queued=async(title,holder,membersOnly=false)=>{
    const id=await create(title);
    if(membersOnly) {
      await sql("INSERT INTO event_access(event_id,scope) VALUES (?,'members')",[id]);
      for(const p of [a,b,holder,d]) await sql('INSERT IGNORE INTO club_members(club_id,player_id) VALUES (?,?)',[club,p.id]);
    }
    for (const p of [a,b])await act(p,id,'join');
    for (const p of [holder,d])await act(p,id,'waitlist');
    await act(b,id,'leave');
    assert.equal(await noticeCount(id,holder),1);
    assert.equal(await noticeCount(id,d),0);
    return id;
  };
  const verify=async id=>{
    const mine=await card(d,id),other=await card(extra,id);
    assert.deepEqual([mine.statusText,mine.action,other.action,await noticeCount(id,d)],
      ['候补待确认','accept-seat','waitlist',1]);
    await assert.rejects(act(extra,id,'join'),/满员/);
    await Promise.all([act(d,id,'accept-seat'),act(d,id,'accept-seat')]);
    assert.deepEqual((await sql('SELECT player_id FROM registrations WHERE event_id=? ORDER BY player_id',[id]))
      .map(r=>r.player_id),[a.id,d.id].sort((x,y)=>x-y));
    assert.equal(await noticeCount(id,d),1);
  };
  for(const action of ['close','delete']){
    await t.test((action==='close'?'注销':'删除资料')+'释放保留席，下一位无需其他人写入即可确认',async()=>{
      const holder=await register();
      const id=await queued('权益递补'+action,holder);
      await holder.api('privacy/'+action,{confirm:true});
      assert.equal(await noticeCount(id,holder),0);
      assert.equal((await sql('SELECT seq FROM event_waitlist WHERE event_id=? AND player_id=?',[id,holder.id])).length,0);
      await verify(id);
    });
  }
  await t.test('休眠期间席位过期，首次刷新按顺序递补，临近截止也能确认',async()=>{
    const id=await queued('临近截止',c);
    await stop(server);
    await sql('UPDATE event_waitlist SET offer_until=NOW(3)-INTERVAL 1 MINUTE WHERE event_id=? AND player_id=?',[id,c.id]);
    await sql('UPDATE events SET deadline=NOW(3)+INTERVAL 45 SECOND WHERE id=?',[id]);
    await start();
    t.diagnostic('首屏状态 '+(await card(d,id)).statusText+'，保留通知 '+await noticeCount(id,d)+' 条');
    await verify(id);
    await start();
    assert.equal(await noticeCount(id,d),1);
  });
  await t.test('唤醒时补发即将到期的重新确认提醒，连续启动不重复',async()=>{
    const id=await create('重新确认');
    await act(a,id,'join');
    await stop(server);
    await sql('INSERT INTO event_reconfirm(event_id,player_id,confirm_until) VALUES(?,?,NOW(3)+INTERVAL 45 SECOND)',[id,a.id]);
    for(let attempt=0;attempt<2;attempt++){
      await start();
      assert.equal(await noticeCount(id,a,'确认期限即将截止'),1);
    }
  });
  await t.test('重新确认逾期释放名额，保留前一人的确认期限，按入队顺序递补一人',async()=>{
    const id=await queued('重新确认逾期',c);
    await act(extra,id,'waitlist');
    const queue=()=>sql('SELECT player_id,offer_until FROM event_waitlist WHERE event_id=? ORDER BY seq',[id]);
    const [held]=await queue();
    await stop(server);
    await sql('INSERT INTO event_reconfirm(event_id,player_id,confirm_until) VALUES(?,?,NOW(3)-INTERVAL 1 MINUTE)',[id,a.id]);
    await start();
    const [one,two,three]=await queue();
    assert.deepEqual(one,held);
    assert.equal(two.player_id,d.id);
    // Compare to the same database clock that enforces the reservation.
    const {seconds}=await first(`SELECT TIMESTAMPDIFF(SECOND,NOW(3),offer_until) AS seconds
      FROM event_waitlist WHERE event_id=? AND player_id=?`,[id,d.id]);
    assert.ok(seconds>0 && seconds<=30*60,'应有尚未过期的 30 分钟确认窗口');
    assert.deepEqual(three,{player_id:extra.id,offer_until:null});
    assert.equal(await noticeCount(id,a,'确认期限即将截止'),0);
    assert.equal(await noticeCount(id,d),1);
    assert.equal(await noticeCount(id,extra),0);
    assert.equal((await sql('SELECT * FROM registrations WHERE event_id=?',[id])).length,0);
    await Promise.all([act(c,id,'accept-seat'),act(d,id,'accept-seat')]);
    assert.equal((await first('SELECT COUNT(*) n FROM registrations WHERE event_id=?',[id])).n,2);
  });
  await t.test('同一人多场候补，未确认删除时保留原席，确认后只顺延仍开放的赛事',async()=>{
    const p=await register();
    const open=await queued('多场仍开',p),closed=await queued('报名已截止',p);
    const full=await create('无保留席');
    for(const x of [a,b])await act(x,full,'join');
    for(const x of [p,d])await act(x,full,'waitlist');
    await assert.rejects(p.api('privacy/delete',{confirm:false}),/请确认/);
    assert.equal(await noticeCount(open,d),0);
    await sql('UPDATE events SET deadline=NOW(3)-INTERVAL 1 SECOND WHERE id=?',[closed]);
    await p.api('privacy/delete',{confirm:true});
    assert.equal((await first('SELECT COUNT(*) n FROM event_waitlist WHERE player_id=?',[p.id])).n,0);
    await verify(open);
    await start();
    for(const id of [closed,full]){
      assert.equal(await noticeCount(id,d),0);
      await assert.rejects(act(d,id,'accept-seat'),/截止|未到/);
    }
  });
  await t.test('仅撤回同意不释放保留席，重新同意后仍按原截止时间确认',async()=>{
    const holder=await register(),id=await queued('授权不影响顺序',holder);
    const queue=()=>sql('SELECT seq,player_id,offer_until FROM event_waitlist WHERE event_id=? ORDER BY seq',[id]);
    const before=await queue();
    await holder.api('privacy/withdraw',{confirm:true});
    await start();
    assert.deepEqual(await queue(),before);
    assert.equal(await noticeCount(id,d),0);
    await holder.api('auth/wechat',{age:'adult',agree:true,policy:'2.0.4'});
    assert.equal((await holder.api('me')).id,holder.id);
    await act(holder,id,'accept-seat');
    assert.equal(await noticeCount(id,holder),1);
  });
  await t.test('注销时通知写入中断，账号、原保留席和后续队列一同回滚，重试只递补一次',async()=>{
    const p=await register(),id=await queued('中断原子性',p);
    const queue=()=>sql('SELECT seq,player_id,offer_until FROM event_waitlist WHERE event_id=? ORDER BY seq',[id]);
    const before=await queue();
    await start(id);
    await assert.rejects(p.api('privacy/close',{confirm:true}),e=>e.statusCode===500);
    assert.equal((await p.api('me')).id,p.id);
    assert.deepEqual(await queue(),before);
    assert.equal(await noticeCount(id,d),0);
    await p.api('privacy/close',{confirm:true});
    await verify(id);
    await start();
    assert.equal(await noticeCount(id,d),1);
  });
  for (const stale of [false,true]) {
    await t.test((stale?'重启清理历史退会记录':'已获候补名额后退会')+'只释放会员赛席位，公开赛保留',async()=>{
      const p=await register();
      const memberEvent=await queued('会员赛候补',p,true), openEvent=await queued('公开赛候补',p);
      if(stale) {
        await stop(server);
        await sql('DELETE FROM club_members WHERE club_id=? AND player_id=?',[club,p.id]);
        await start();
      } else await p.api('community/leave',{club_id:club});
      assert.equal(await noticeCount(memberEvent,p,'会员赛候补已取消'),1);
      assert.equal(await noticeCount(memberEvent,d),1);
      assert.equal(await noticeCount(openEvent,d),0);
      assert.deepEqual(await sql('SELECT event_id FROM event_waitlist WHERE player_id=?',[p.id]),[{event_id:openEvent}]);
      await assert.rejects(act(p,memberEvent,'accept-seat'),/会员/);
      await act(d,memberEvent,'accept-seat');
      await act(p,openEvent,'accept-seat');
      await start();
      assert.equal(await noticeCount(memberEvent,d),1);
    });
  }
  await t.test('团体保留席超时后，唤醒即通知下一队，不要求先进入团体页',async()=>{
    const id=await create('团体候补','team');
    await stop(server);
    await sql('INSERT INTO team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes) VALUES(?,3,1,2,30)',[id]);
    await sql(`INSERT INTO team_squads(event_id,club_id,leader_id,name,state,queue_no,until_at) VALUES
      (?,?,?,'甲队','offered',1,NOW(3)-INTERVAL 1 MINUTE),(?,?,?,'乙队','waiting',2,NULL)`,[id,club,a.id,id,club,b.id]);
    for(let attempt=0;attempt<2;attempt++){
      await start();
      assert.deepEqual((await sql('SELECT state FROM team_squads WHERE event_id=? ORDER BY queue_no',[id]))
        .map(r=>r.state),['out','offered']);
      assert.equal(await noticeCount(id,b,'候补有空位，请及时确认'),1);
    }
  });
  await t.test('历史限分队伍超限，开放场次保留补人时间，截止场次保留队伍和原报名',async()=>{
    await stop(server);
    const open=await create('限分仍开放','team'),closed=await create('限分已截止','team');
    for (const id of [open,closed]) {
      await sql('UPDATE events SET team_rating_cap=4000 WHERE id=?',[id]);
      await sql('INSERT INTO team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes) VALUES(?,3,1,2,30)',[id]);
      const {insertId:squad}=await sql(`INSERT INTO team_squads(event_id,club_id,leader_id,name,state)
        VALUES(?,?,?,'原参赛队','confirmed')`,[id,club,a.id]);
      for (const p of [a,b,c]) {
        await sql(`INSERT INTO team_invitations(squad_id,player_id,status,entry_rating) VALUES(?,?,'accepted',1600)`,[squad,p.id]);
        await sql('INSERT INTO registrations(event_id,player_id,club_id,entry_rating) VALUES(?,?,?,1600)',[id,p.id,club]);
      }
    }
    await sql('UPDATE events SET deadline=NOW(3)-INTERVAL 1 MINUTE WHERE id=?',[closed]);
    for(let n=0;n<2;n++) {
      await start();
      const pending=(await a.api('team/'+open)).teams[0],prior=(await a.api('team/'+closed)).teams[0];
      assert.equal(pending.state,'filling');
      assert.ok(pending.overLimit && Date.parse(pending.until_at)>Date.now());
      assert.equal(prior.state,'confirmed');
      assert.ok(prior.overLimit && !prior.until_at);
      assert.equal(await noticeCount(open,a,'三人阵容超限，请在期限内补人'),1);
      assert.equal((await first('SELECT COUNT(*) n FROM registrations WHERE event_id IN (?,?)',[open,closed])).n,6);
    }
  });
  await t.test('修复旧数据中失去计时的空位，单场事务失败不丢后续场次，下次定时重试仅通知一次',async()=>{
    const ids=[await queued('历史队列一',c),await queued('历史队列二',c)];
    await stop(server);
    // Recreate a queue written by the previous version after a held ticket was erased.
    await sql('DELETE FROM event_waitlist WHERE event_id IN (?,?) AND player_id=?',[...ids,c.id]);
    await start(ids[0]);
    assert.equal(await noticeCount(ids[0],d),0);
    assert.equal(await noticeCount(ids[1],d),1);
    const tick=()=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('未收到定时任务回执')),5000);
      server.once('message',report=>{clearTimeout(timer);resolve(report);});
      server.send('run-reminders');
    });
    for(let n=0;n<2;n++){
      assert.deepEqual(await tick(),{faults:1,reports:1});
      for(const id of ids)assert.equal(await noticeCount(id,d),1);
    }
    await start();
    for(const id of ids)await verify(id);
  });
  await t.test('一次唤醒处理跨批次的 51 场单打和 101 场团体，保留时间不超过截止时间',async()=>{
    await stop(server);
    const singles=[],teams=[];
    for(let i=0;i<51;i++){
      const id=await create('批量单打'+i);
      singles.push(id);
      await sql('UPDATE events SET deadline=NOW(3)+INTERVAL 5 MINUTE WHERE id=?',[id]);
      await sql('INSERT INTO registrations(event_id,player_id) VALUES(?,?)',[id,a.id]);
      await sql(`INSERT INTO event_waitlist(event_id,player_id,offer_until)
        VALUES(?,?,NOW(3)-INTERVAL 1 MINUTE),(?,?,NULL),(?,?,NULL)`,[id,b.id,id,c.id,id,d.id]);
    }
    for(let i=0;i<101;i++){
      const id=await create('批量团体'+i,'team');
      teams.push(id);
      await sql('INSERT INTO team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes) VALUES(?,3,1,2,30)',[id]);
      await sql('UPDATE events SET deadline=NOW(3)+INTERVAL 5 MINUTE WHERE id=?',[id]);
      await sql(`INSERT INTO team_squads(event_id,club_id,leader_id,name,state,queue_no,until_at) VALUES
        (?,?,?,'甲队','offered',1,NOW(3)-INTERVAL 1 MINUTE),(?,?,?,'乙队','waiting',2,NULL)`,[id,club,a.id,id,club,b.id]);
    }
    for(let n=0;n<2;n++){
      await start();
      assert.deepEqual(await first(`SELECT COUNT(*) total,COUNT(CASE WHEN w.offer_until=e.deadline AND w.player_id=? THEN 1 END) AS held
        FROM event_waitlist w JOIN events e ON e.id=w.event_id WHERE e.id BETWEEN ? AND ?`,[c.id,singles[0],singles.at(-1)]),
        {total:102,held:51});
      assert.equal((await first(`SELECT COUNT(*) n FROM team_squads s JOIN events e ON e.id=s.event_id
        WHERE e.id BETWEEN ? AND ? AND s.state='offered' AND s.until_at=e.deadline AND s.leader_id=?`,[teams[0],teams.at(-1),b.id])).n,101);
      for(const [ids,title] of [[singles,'候补名额已到'],[teams,'候补有空位，请及时确认']]){
        const notices=await sql('SELECT event_id FROM notices WHERE event_id BETWEEN ? AND ? AND title=? ORDER BY event_id',
          [ids[0],ids.at(-1),title]);
        assert.deepEqual(notices.map(row=>row.event_id),ids);
      }
    }
  });
});
