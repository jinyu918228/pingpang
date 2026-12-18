import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { nextLivePair } from '../rules.js';

test('14 人使用不同台数均可打完 91 场，无重赛、无同人占两台', () => {
  for (const tables of [1,2,3,7]) {
    const queue = Array.from({length:14},(_,i)=>i+1);
    const games = [], seen = new Set();
    for (;;) {
      const busy = new Set();
      for (let i=0;i<tables;i++) {
        const pair = nextLivePair(queue,games);
        if (!pair) break;
        const key = [...pair].sort().join('/');
        assert.ok(!seen.has(key));
        seen.add(key);
        for (const id of pair) {
          assert.ok(!busy.has(id));
          busy.add(id);
        }
        games.push({a:pair[0],b:pair[1],status:'scheduled'});
      }
      if (!busy.size) break;
      for (const game of games) game.status='confirmed';
      for (const id of busy) queue.push(queue.splice(queue.indexOf(id),1)[0]);
    }
    assert.equal(seen.size,91);
  }
});

test('微信赛事页模拟：分享、调整台数、报名签到、缺席换人、结束后查战绩',async()=>{
  const utils={exports:{}};
  runInNewContext(await readFile('wechat/utils.js','utf8'),{module:utils});
  const result = utils.exports.decorateMatch({a:1,b:2,status:'confirmed',b_delta:0,games:[[11,7],[11,8]]},{id:2});
  assert.equal(result.won,false);
  const event={id:42,title:'现场赛',tier:'T1',format:'singles',capacity:14,enrolled:2,
    starts_at:'2025-02-01',deadline:'2025-01-31',ready_count:0,qp_awarded_count:0};
  const me={id:3,review_status:'approved',isPlatformAdmin:true};
  const matches=[];
  const calls=[];
  const api=async(path,data)=>{
    if(data) {calls.push([path,JSON.parse(JSON.stringify(data))]); return {};}
    if(path==='matches?eventId=42')return matches;
    if(path.startsWith('events?view=')){
      const params=new URLSearchParams(path.split('?')[1]);
      const elapsed=Boolean(!event.opened_at||event.ended_at);
      if(params.get('view')==='history'?!elapsed:elapsed&&params.get('focus')!=='42')return [];
      return [{...event,elapsed,pairing_count:matches.length,nonvoid_count:matches.filter(m=>m.status!=='void').length,
        completed_count:matches.filter(m=>m.status==='confirmed').length,
        active_matches:matches.filter(m=>['scheduled','reported','disputed'].includes(m.status))}];
    }
    return {me,meta:{}}[path];
  };
  let page;
  runInNewContext(await readFile('wechat/pages/events/index.js','utf8'),{
    Page(def){page=def;},require:name=>name.endsWith('/utils')?utils.exports:name.endsWith('/api')?api:{},
    wx:{pageScrollTo(){},showToast(){},showModal(o){o.success({confirm:true});}}
  });
  page.setData=(patch,done)=>{Object.assign(page.data,patch);done?.();};
  const tap=(action,extra={})=>page.act({currentTarget:{dataset:{action,id:42,...extra}}});
  page.onLoad({event:'42'});
  await page.refresh();
  assert.ok(page.data.history[0].canOpen);
  await tap('open-live');
  assert.equal(page.data.editor.fields[0].value,'1');
  Object.assign(event,{opened_at:'2026-01-01',table_count:1});
  await page.submit();
  assert.deepEqual(calls.pop(),['events/42/open-live',{table_count:'1'}]);
  assert.equal(page.data.visibleEvents[0].live,true);
  assert.equal(page.onShareAppMessage({target:{dataset:{id:42}}}).path,'/pages/events/index?event=42');
  await tap('tables');
  page.data.editor.fields[0].value='3';
  await page.submit();
  assert.deepEqual(calls.pop(),['events/42/tables',{table_count:'3'}]);
  me.isPlatformAdmin=false;
  await page.refresh();
  await tap('join');
  await page.submit();
  assert.equal(calls.length,0);
  page.toggleWaiver();
  await page.submit();
  assert.deepEqual(calls.pop(),['events/42/join',{checkIn:true,waiver_agreed:true}]);
  event.joined=true;
  await page.refresh();
  assert.equal(page.data.visibleEvents[0].action,'check-in');
  await tap('check-in');
  assert.equal(calls.pop()[0],'events/42/check-in');
  me.isPlatformAdmin=true;
  matches.push({id:12,event_id:42,a:1,b:2,a_name:'甲',b_name:'乙',table_no:2,status:'scheduled',starts_at:event.opened_at});
  await page.refresh();
  assert.equal(page.data.visibleEvents[0].active[0].table_no,2);
  await tap('sit-out',{player:2,match:12});
  assert.equal(calls.pop()[1].playerId,2);
  Object.assign(matches[0],{status:'confirmed',games:[[11,7],[11,9]]});
  await page.refresh();
  event.ended_at='2026-01-02';
  await tap('end-live');
  assert.deepEqual(calls.pop()[1].activeIds,[]);
  assert.equal(page.data.history[0].totals[0].wins,1);
  assert.equal(page.data.history[0].totals[1].losses,1);
});
