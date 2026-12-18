import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { teamSettings, validateLineup, selectOffers, validatePartial } from '../features/team.js';
import { clubEventTotals,minimumPlayers } from '../features/club-scores.js';
import { computeClubScores, checkDivisionEligibility } from '../rules.js';
import { penaltyTimeline } from '../features/club-penalties.js';

test('团体发赛参数只接受明确的补人和候补期限', () => {
  assert.deepEqual(teamSettings({},2),[3,2,6,120]);
  for (const hours of [2,6,12,24]) for (const minutes of [30,60,120,360]) {
    assert.deepEqual(teamSettings({team_min:5,team_limit:1,team_fill_hours:hours,team_offer_minutes:minutes},8),[5,1,hours,minutes]);
  }
  for (const bad of [{team_min:2},{team_limit:0},{team_limit:3},{team_offer_minutes:15},{team_fill_hours:1}]) {
    assert.throws(()=>teamSettings(bad,2));
  }
});

test('团体伤退允许仅最后一局未打完，禁止填造完整胜负和弃权局分',()=>{
  validatePartial('absent',[],3);
  validatePartial('retired',[[11,9],[10,12],[8,8]],3);
  validatePartial('retired',[[11,1],[11,9],[11,12]],5);
  validatePartial('retired',[[13,13]],3);
  for (const partial of [[],[[2,1],[0,0]],[[11,1],[11,8]],[[12,9]],[[10,-1]],[[8.5,11]],[[11,9],[10,12],[12,10]],[[8]]]) {
    assert.throws(()=>validatePartial('retired',partial,3),e=>e.status===400);
  }
  assert.throws(()=>validatePartial('absent',[[0,0]],3),/不能填比分/);
  assert.throws(()=>validatePartial('other',[],3),/指定/);
});

test('候补按先后顺序占用余位，补人及待领队确认占位、首次组队不占', () => {
  const all = [
    {club_id:1,state:'confirmed'}, {club_id:2,state:'filling'}, {club_id:3,state:'offered'},
    {club_id:4,state:'forming'}, {club_id:5,state:'out'},
    {club_id:1,state:'waiting',queue_no:1}, {club_id:4,state:'waiting',queue_no:4},
    {club_id:4,state:'waiting',queue_no:2}, {club_id:5,state:'waiting',queue_no:3},
  ];
  const pick = (capacity,perClub) => selectOffers(all,capacity,perClub).map(s=>s.queue_no);
  assert.deepEqual(pick(3,1),[]);
  assert.deepEqual(pick(4,1),[2]);
  assert.deepEqual(pick(6,1),[2,3]);
  assert.deepEqual(pick(6,2),[1,2,3]);
  all[1].state='out';
  assert.deepEqual(pick(3,1),[2]);
});

test('每队每人仅打一盘，三盘五盘均按核定分汇总，换人重验', () => {
  const pairs = [1,2,3,4,5].map(n=>({a:n,b:n+5}));
  const left = new Map(pairs.map(p=>[p.a,1000]));
  const right = new Map(pairs.map(p=>[p.b,1100]));
  assert.deepEqual(validateLineup(pairs,left,right,5500),[5000,5500]);
  assert.deepEqual(validateLineup(pairs.slice(0,3),left,right,3300),[3000,3300]);
  assert.throws(()=>validateLineup(pairs,left,right,5499),/上限/);
  assert.throws(()=>validateLineup(pairs.slice(0,4),left,right),/三盘/);
  assert.throws(()=>validateLineup([pairs[0],...pairs.slice(0,2)],left,right),/只能/);
  assert.throws(()=>validateLineup(pairs,right,left),/队伍/);
});

test('正式完赛人数门槛与 12 个月到期后自然降星', () => {
  for (const [tier,n] of Object.entries(minimumPlayers)) {
    const events = [n-1,n,n+1].map(entries=>({club_id:1,tier,entries}));
    events.push({club_id:1,tier:'T0',entries:100});
    assert.deepEqual(clubEventTotals(events).get(1),{hosted_events:2,completed_entries:2*n+1});
  }
  const stats = count => computeClubScores({hostedEvents:count,completedEntries:count*4});
  assert.equal(stats(14).influenceScore,588);
  assert.equal(stats(14).starLevel,5);
  assert.equal(stats(13).influenceScore,546);
  assert.equal(stats(13).starLevel,4);
});

test('限分组毕业提示只建议能报的组别，阵容只计算实际入选的六人',()=>{
  const div='进阶组 U1600';
  const advice=rating=>checkDivisionEligibility(div,{rating},[div]).reason;
  assert.match(advice(1550),/可报公开组/);
  assert.match(advice(1750),/高手组 U1900或公开组/);
  const members=[1100,1200,1300,1400,1600,1800,1900].map((rating,id)=>({rating,id}));
  assert.equal(computeClubScores({members}).squadCount,6);
  assert.equal(computeClubScores({members:[]}).squadCount,0);
});

test('撤销一笔处罚后只按其他原始生效日扣分、扣星和计算期限',()=>{
  const p=(id,day,days)=>({id,created_at:new Date(Date.UTC(2026,0,day)),suspend_days:days,penalty_points:50,star_deduction:1});
  const first=p(1,1,30),second=p(2,3,2),third=p(3,4,0);
  const old=penaltyTimeline([second,third,first]);
  assert.equal(old.points,150);
  assert.equal(old.until.toISOString(),'2026-02-02T00:00:00.000Z');
  const revised=penaltyTimeline([{...first,revoked_at:new Date()},second,third]);
  assert.equal(revised.points,100);
  assert.equal(revised.stars,2);
  assert.equal(revised.until.toISOString(),'2026-01-05T00:00:00.000Z');
  assert.equal(revised.entries[2].effective_until,null);
  assert.equal(penaltyTimeline([]).until,null);
});

test('手机排阵换人不重复，占满五盘时自动交换盘序', async ()=>{
  const code = await readFile('wechat/pages/team/index.js','utf8');
  let page;
  runInNewContext(code,{Page:p=>{page=p;},require:()=>({})});
  page.setData = updates => Object.assign(page.data,updates);
  page.data.event={team_rating_cap:5500};
  const side = start=>({members:Array.from({length:5},(_,n)=>({player_id:start+n,nickname:'选手'+(start+n),entry_rating:1100}))});
  page.updateLineup({left:side(1),right:side(6),count:5,pairs:[]});
  assert.equal(page.data.editor.sumA,5500);
  assert.equal(page.data.editor.invalid,'');
  page.setPlayer({currentTarget:{dataset:{idx:1,side:'a'}},detail:{value:'4'}});
  assert.deepEqual(Array.from(page.data.editor.pairs,p=>p.a),[1,5,3,4,2]);
  page.data.event.team_rating_cap=5499;
  page.updateLineup(page.data.editor);
  assert.match(page.data.editor.invalid,/上限/);
});

test('手机团体赛逐盘展示、补赛不能新排阵，提交携带当前比分版本',async()=>{
  const [pageSource,utilsSource]=await Promise.all(['wechat/pages/team/index.js','wechat/utils.js'].map(f=>readFile(f,'utf8')));
  const shared={exports:{}};
  runInNewContext(utilsSource,{module:shared});
  const teams=[1,2].map(id=>({id,state:'confirmed',club_name:'甲馆',name:'队'+id,members:[],pending:[],count:3}));
  const duels=[1,2,3,4].map(id=>({id,status:'scheduled',total_rubbers:3}));
  const games=Array.from({length:12},(_,i)=>({
    id:i+1,team_match_id:Math.floor(i/3)+1,rubber_no:i%3+1,status:'reported',revision:7,
    a_name:'小甲',b_name:'小乙',games:[[11,9],[11,8]],actions:['confirm'],starts_at:new Date(),
  })).reverse();
  const event={id:1,starts_at:new Date(),deadline:new Date(),resumed:true};
  const api=async path=>path==='team/1'?{manager:true,teams,duels,event,closed:true}:games;
  let page;
  runInNewContext(pageSource,{Page:p=>{page=p;},require:id=>id==='../../api'?api:shared.exports});
  page.setData=updates=>Object.assign(page.data,updates);
  page.onLoad({eventId:'1'});
  await page.refresh();
  assert.equal(page.data.error,'');
  assert.equal(page.data.canManage,true);
  assert.equal(page.data.canSchedule,false);
  assert.equal(page.data.duels[3].rubbers[2].id,12);
  page.score({currentTarget:{dataset:{id:12,action:'confirm'}}});
  let payload;
  page.submit=(path,data)=>{payload={path,data};};
  page.saveScore();
  assert.equal(payload.path,'matches/12/confirm');
  assert.equal(payload.data.expected,7);
  assert.equal(page.onShareAppMessage().path,'/pages/team/index?eventId=1');
});

test('手机团队伤退明确退出球员、实际局分和版本，避开本人并向另一管理员展示复核',async()=>{
  const shared={exports:{}};
  runInNewContext(await readFile('wechat/utils.js','utf8'),{module:shared});
  const view={
    manager:true,meId:33,closed:true,teams:[],rulings:[],
    event:{id:8,title:'团体赛',starts_at:new Date(0),deadline:new Date(0),double_check:1},
    duels:[{id:3,status:'scheduled',total_rubbers:3}],
  };
  const game={id:9,a:11,b:22,team_match_id:3,status:'scheduled',a_name:'同名',b_name:'同名',rubber_no:3,revision:4};
  let page,submitted,modal;
  const api=async path=>path==='team/8'?view:[game];
  runInNewContext(await readFile('wechat/pages/team/index.js','utf8'),{
    Page:p=>{page=p;},require:id=>id==='../../api'?api:shared.exports,
    wx:{showModal:o=>{modal=o; if(o.success)o.success({confirm:true});}},
  });
  page.setData=fields=>Object.assign(page.data,fields);
  page.submit=(path,data)=>{submitted={path,data};};
  page.onLoad({eventId:8});
  const item=()=>page.data.duels[0].rubbers[0];
  await page.refresh();
  assert.equal(item().canJudge,true);
  page.adjudicate({currentTarget:{dataset:{action:'judge',id:9}}});
  const form=page.data.editor;
  Object.assign(form,{selected:form.candidates[1],kind:'retired',partial:'11:9 3',reason:'中途退出'});
  page.saveJudgment();
  assert.equal(submitted,undefined);
  assert.match(modal.content,/真实局分/);
  form.partial='11：9 3-4';
  page.saveJudgment();
  assert.match(modal.content,/QT-00000022/);
  assert.match(modal.content,/QT-00000011/);
  assert.equal(submitted.path,'team/8/judge');
  assert.equal(submitted.data.expected,4);
  assert.equal(submitted.data.player,22);
  assert.equal(JSON.stringify(submitted.data.partial),'[[11,9],[3,4]]');
  game.revision++;
  game.status='disputed';
  view.rulings=[{match_id:9,pending:true,kind:'retired',winner_side:0,partial:submitted.data.partial,reason:'中途退出',mine:true}];
  await page.refresh();
  assert.equal(item().judgment.canApprove,false);
  view.rulings[0].mine=false;
  await page.refresh();
  assert.equal(item().judgment.canApprove,true);
  page.adjudicate({currentTarget:{dataset:{action:'approve-judgment',id:9}}});
  assert.equal(submitted.path,'team/8/approve-judgment');
  assert.equal(submitted.data.expected,5);
  view.meId=22;
  await page.refresh();
  assert.equal(item().judgment.canApprove,false);
  assert.equal(item().judgment.canReturn,false);
});
