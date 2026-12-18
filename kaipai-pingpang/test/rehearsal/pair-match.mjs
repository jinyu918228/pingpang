// Uses only the disposable database and simulated WeChat phones from start-test-package.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {openForm,submit} from './tournament.mjs';
import {calculateQrMatch,RD_INIT} from '../../cloudrun/rules.js';

export async function playInvitational(t,{people,screens,review,fill,changeSeat,event,first,refresh,elapseEmptyEvent,restricted,readPoints,packageLabel}){
  const [admin,host]=screens;
  const {id}=host.data.events[0];
  assert.ok(Number.isSafeInteger(id) && id>0);
  const sql=readFileSync(new URL('./check-match.sql',import.meta.url),'utf8').replace('e.id=4 ', 'e.id='+id+' ');
  const status=()=>first(sql);
  const pointsSql=readFileSync(new URL('./check-points.sql',import.meta.url),'utf8').replace('e.id=4 ', 'e.id='+id+' ');
  const drawings=people.map(p=>p.openDraw());
  for(const p of drawings)p.onLoad({eventId:id});
  const draw=drawings[1];
  const sync=async()=>{
    await Promise.all(drawings.map(p=>p.refresh()));
    for(const p of drawings)assert.equal(p.data.error,'');
  };
  const official=people[1].openOfficial();
  official.onLoad({eventId:id});
  const setTime=(key,mins)=>{
    const now=Date.now()+8*3600000;
    // Keep early start on the same Shanghai day even when run late in the evening.
    const lastMinute=Math.floor(now/86400000)*86400000+86400000-60000;
    const date=new Date(Math.min(now+mins*60000,lastMinute>now+5000?lastMinute:lastMinute+60000)).toISOString();
    fill(key+'Day',date.slice(0,10));
    fill(key+'Time',date.slice(11,16));
  };
  await t.test('空名单改期需独立审核，不改变受邀范围',async()=>{
    const initial=await status();
    assert.equal(initial.mode,'admin');
    assert.equal(initial.phase,'open');
    assert.equal(initial.enrolled,0);
    assert.equal(initial.best_of,3);
    await openForm(host,id,'change');
    const venue=host.data.editor.fields.find(f=>f.key==='venue').value;
    setTime('start',60);
    setTime('end',50);
    fill('reason','双机联测调整至今天');
    await host.submit();
    assert.match(host.data.error,/人工审核/);
    await review(venue);
    await submit(host);
    await refresh();
    for(const p of screens)assert.equal(p.data.events[0].scope,'invited');
  });
  await t.test('保存确认方式遇断网不自动重发，两端刷新区分未送达和已保存但未收到回包',async()=>{
    const other=people[0].openOfficial();
    other.onLoad({eventId:id});
    await official.refresh();
    assert.equal(official.data.mode,0);
    assert.equal(official.data.double_check,false);
    for(const stage of ['before','after']){
      official.input(event({key:'mode'},2));
      await people[1].interruptPost('/api/official/'+id+'/mode',stage,()=>official.save(event({action:'mode'})));
      assert.match(official.data.error,/云端连接失败/);
      assert.equal(official.data.busy,false);
      assert.equal((await status()).mode,stage==='before'?'admin':'players');
      await Promise.all([official,other].map(async page=>{
        await page.refresh();
        assert.equal(page.data.error,'');
        assert.equal(page.data.mode,stage==='before'?0:2);
        assert.equal(page.data.double_check,false);
      }));
    }
  });
  await t.test('超过开赛时间但未锁定的空场，先改期再重开报名，保留邀请范围和确认方式',async()=>{
    await elapseEmptyEvent(id);
    const expired=await status();
    assert.equal(expired.closed,1);
    assert.equal(expired.started,1);
    await openForm(host,id,'change');
    const current=()=>host.data.events.find(x=>x.id===id);
    assert.equal(current()?.canChange,true);
    assert.ok(!host.data.editor.fields.some(f=>f.key==='endDay'));
    setTime('start',90);
    fill('reason','双机联测调整至今天');
    await submit(host);
    await refresh();
    assert.equal(current().closed,true);
    assert.equal(current().started,false);
    assert.ok(current().canChange && current().changed_at && !current().wait_confirm && !current().full);
    await openForm(host,id,'reopen');
    setTime('end',75);
    await submit(host);
    const opened=await status();
    assert.equal(opened.closed,0);
    assert.equal(opened.mode,'players');
    assert.equal(opened.enrolled,0);
    await restricted('join');
    await refresh();
    for(const p of screens)assert.equal(p.data.events.find(x=>x.id===id).scope,'invited');
  });
  await t.test('重新报名、各自签到、提前截止与提前开赛，锁定两人只生成一场',async()=>{
    await Promise.all(screens.map(p=>changeSeat(p,'join')));
    await sync();
    for(const p of drawings){
      assert.equal(p.data.page.enrolled,true);
      await p.sign(event({id:p.data.page.meId,checked:false}));
      assert.equal(p.data.page.signed,true,p.data.error);
    }
    assert.equal((await status()).self_checkins,2);
    await draw.preview();
    assert.equal(draw.data.preview.count,2);
    assert.equal(draw.data.preview.summary.total,1);
    await assert.rejects(people[1].api(draw.path+'/start',{rev:draw.data.preview.rev}),/报名截止/);
    for(const action of ['close','start-now']){
      if(action==='start-now'){
        const ms=Date.parse(host.data.events[0].starts_at)-Date.now();
        if(ms<=0)break;
        if(new Date(Date.now()+8*3600000).getUTCHours()===23 && ms<65000){
          // The minute picker can only offer midnight. Wait out the date boundary.
          await new Promise(resolve=>setTimeout(resolve,ms+20));
          break;
        }
      }
      await openForm(host,id,action);
      fill('reason','双人联测已签到并同意提前开赛');
      await submit(host);
    }
    await sync();
    await draw.preview();
    await draw.send('start',{rev:draw.data.preview.rev});
    assert.equal(draw.data.error,'');
    await sync();
    const s=await status();
    assert.equal(s.closed,1);
    assert.equal(s.started,1);
    assert.equal(s.pairings,1);
    assert.equal(s.status,'scheduled');
    assert.equal(s.phase,'playing');
    const empty=await readPoints(pointsSql);
    assert.equal(empty.length,2);
    for(const r of empty){
      assert.equal(r.rating_rows,0);
      assert.equal(r.season_rows,0);
      assert.equal(r.after_rating,null);
      assert.equal(r.points,null);
    }
    await assert.rejects(people[0].api(draw.path+'/check-in',{cancel:true}),/锁定/);
  });
  const line=[[11,8],[9,11],[12,10]];
  await t.test('协办录入三局，单方确认不结算，双方确认才记两份水平分',async()=>{
    const match=draw.data.page.games[0].id;
    await assert.rejects(people[1].api('matches/'+match+'/report',
      {games:[[11,10],[11,8]],expected:0}),/三局两胜/);
    assert.equal((await status()).status,'scheduled');
    await openForm(host,match,'report',id);
    line.forEach((pair,i)=>pair.forEach((score,side)=>host.changeScore(event({game:i,side},String(score)))));
    await submit(host);
    let state=await status();
    assert.equal(state.status,'reported');
    assert.equal(state.confirmations,0);
    assert.equal(state.rating_rows,0);
    assert.equal(state.season_rows,0);
    await assert.rejects(people[1].api('official/'+id+'/mode',{mode:'admin',double_check:false}),/不能修改/);
    let winner;
    for(const [index,p] of [admin,host].entries()){
      await openForm(p,match,'confirm',id);
      const card=p.data.matchRows.find(m=>m.id===match);
      assert.equal(card.state,'待确认');
      assert.equal(card.score,'11:8  9:11  12:10');
      assert.equal(card.deltaText,'');
      const expected=('胜者 · '+card.a_name+' '+card.aBib).trim();
      const winners=Array.from(p.data.editor.summary).filter(v=>v.startsWith('胜者')).map(v=>v.trim());
      assert.deepEqual(winners,[expected]);
      if(!index)winner=card.a;
      assert.equal(card.a,winner);
      await submit(p);
      state=await status();
      assert.equal(state.status,index?'confirmed':'reported');
      assert.equal(state.confirmations,index+1);
      assert.equal(state.rating_rows,index*2);
      assert.equal(state.season_rows,0);
      if(index===0)await assert.rejects(people[0].api('matches/'+match+'/confirm',{expected:1}),/无权/);
      await sync();
      if(!index)assert.notEqual(draw.data.page.action,'finish');
    }
    for(const p of screens){
      await p.refresh();
      if(p.data.expandedEvent!==id)await p.openPairings(id);
      const card=p.data.matchRows.find(m=>m.id===match);
      assert.equal(card.state,'已计分');
      assert.equal(card.won,p.data.me.id===winner);
      assert.ok(card.deltaText);
      assert.ok(!card.actions.includes('confirm'));
    }
  });
  await t.test('两端成绩预览一致，结赛不重复记水平分和赛季分',async()=>{
    assert.equal(draw.data.page.action,'finish');
    const table=draw.data.page.standings;
    assert.equal(table.length,2);
    assert.deepEqual(Array.from(table,x=>x.wins),[1,0]);
    const expected=Array.from(table,x=>x.points);
    assert.deepEqual(expected,[40,28]);
    const rev=draw.data.page.rev;
    await draw.send('finish',{rev});
    assert.equal(draw.data.error,'');
    await assert.rejects(people[1].api(draw.path+'/finish',{rev}));
    await sync();
    for(const p of drawings){
      assert.equal(p.data.page.phase,'ended');
      assert.deepEqual(Array.from(p.data.page.standings,x=>x.points),expected);
      assert.equal(p.data.page.history.length,1);
    }
    const state=await status();
    assert.equal(state.ended,1);
    assert.equal(state.rating_rows,2);
    assert.equal(state.season_rows,expected.filter(n=>n>0).length);
    t.diagnostic('本机模拟赛季分按名次为 '+expected.join('、')+'。仅临时库。');
  });
  await t.test(packageLabel+'两端个人战绩、水平分与赛季分逐项对应本场两人各一笔流水',async()=>{
    const rows=await readPoints(pointsSql);
    assert.deepEqual(rows.map(r=>r.player_side),['A','B']);
    const [a,b]=rows;
    const expected=calculateQrMatch({
      winner:{rating:a.initial_rating,rd:RD_INIT},loser:{rating:b.initial_rating,rd:RD_INIT},
      tierWeight:0.8,repeatFactor:1,games:line,bestOf:3,
    });
    // Fixed reference numbers from the two phones, independent of the rules module.
    assert.deepEqual(rows.map(r=>[r.before_rating,r.after_rating,r.delta,r.points]),
      [[1100,1175,75,40],[1100,1025,-75,28]]);
    const cards=await Promise.all(people.map(p=>p.api('me/card')));
    for(const [index,r] of rows.entries()){
      assert.equal(r.event_no,id);
      assert.equal(r.phase,'ended');
      assert.equal(r.ended,1);
      assert.equal(r.status,'confirmed');
      assert.deepEqual(r.games,line);
      assert.equal(r.confirmations,2);
      assert.deepEqual([r.pairings,r.rating_rows,r.season_rows,r.rated_games,r.player_season_rows],[1,2,2,1,1]);
      assert.deepEqual([r.before_rating,r.before_rd,Number(r.qr_weight),Number(r.repeat_factor)],[r.initial_rating,RD_INIT,0.8,1]);
      const role=index?'loser':'winner';
      assert.equal(r.after_rating,expected[role+'After']);
      assert.equal(r.after_rd,expected[role+'RdAfter']);
      assert.equal(r.delta,expected[role+'Delta']);
      assert.equal(r.current_rating,r.after_rating);
      assert.equal(r.placement,index?'runner_up':'champion');
      assert.equal(r.points,index?28:40);
      assert.equal(r.same_season,1);
      assert.equal(r.same_track,1);
      const card=cards.find(c=>c.official[0]?.won===(index===0));
      assert.ok(card?.own);
      assert.equal(card.official.length,1);
      const [record]=card.official;
      assert.deepEqual(record.games,index?line.map(([x,y])=>[y,x]):line);
      assert.deepEqual([record.id,record.eventId,record.before,record.after,card.rating],
        [r.match_no,id,r.before_rating,r.after_rating,r.current_rating]);
      assert.equal(card.qpAwards.length,1);
      const [award]=card.qpAwards;
      assert.deepEqual([award.event_id,award.placement,award.points,card.seasonQp],[id,r.placement,r.points,r.points]);
    }
    t.diagnostic('本机临时库与模拟个人档案一致：胜方 1100 → 1175（+75）、40 赛季分；负方 1100 → 1025（-75）、28 赛季分。每人各 1 条水平分流水、1 条赛季分记录。');
  });
}
