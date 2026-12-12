import test from 'node:test';
import assert from 'node:assert/strict';
import { correctionPlan, bracket, estimate, finalTable, makeGroups, makeSheet, nextStep, ranked, resolveGroups, settings, suggestedGroups } from '../features/draw-engine.js';

const people = n => Array.from({length:n},(_,i)=>({id:i+1,rating:1800-i,club_id:i+1}));
const score = (a,b,games=[[11,7],[11,5]])=>({a,b,games,win:a,status:'confirmed',stage:'group'});

test('赛程预估同步显示总场次、轮空及调整后的保底场次',()=>{
  for(const [count,mode,groups,advance,total,guaranteed,byes] of [
    [16,'league',1,2,120,15,0],[16,'knockout',0,2,15,1,0],
    [16,'group',4,2,31,3,0],[20,'group',4,2,47,4,0],[20,'group',5,2,39,3,6],
    [32,'group',8,2,63,3,0],[32,'group',8,3,71,3,8],
  ]) {
    const c=settings({mode,groups,advance,bye:mode==='knockout'?'random':'first'},count);
    const info=estimate(count,c);
    assert.deepEqual([info.total,info.guaranteed,info.byes],[total,guaranteed,byes]);
    assert.equal(info.minutes,info.waves*c.minutes);
  }
  assert.equal(suggestedGroups(16,{advance:2,tables:4,minutes:15,window:240}),4);
  assert.throws(()=>settings({groups:5,advance:2},9),/最小组/);
  assert.throws(()=>settings({groups:3,advance:2,bracket:'fixed',bye:'rating'},12),/固定/);
  assert.throws(()=>settings({mode:'knockout',bye:'first'},9),/单淘汰/);
});

test('蛇形同馆回避只在同档调换，随机抽签锁定种子且名单不重复',()=>{
  const list=people(16),config=settings({groups:4},16);
  const original=makeGroups(list,config,'test');
  assert.deepEqual(original[0],[1,8,9,16]);
  assert.deepEqual(original[1],[2,7,10,15]);
  list[7].club_id=1;
  const groups=makeGroups(list,config,'seed');
  assert.ok(!groups[0].includes(8));
  for(const g of groups) assert.deepEqual(g.map(x=>Math.floor((x-1)/4)),[0,1,2,3]);
  for (const pairing of ['seed','random']) {
    const cfg={...config,pairing};
    const x=makeGroups(list,cfg,'same');
    assert.deepEqual(x,makeGroups(list,cfg,'same'));
    assert.equal(new Set(x.flat()).size,16);
    if(pairing==='seed') assert.deepEqual(x.map(g=>g[0]),[1,2,3,4]);
  }
});

test('同胜先比相互胜场、胜负局比、得失分比，完全相同才加赛或抽签',()=>{
  const wins=[score(1,2),score(2,3,[[11,1],[2,11],[11,5]]),score(3,1,[[11,1],[8,11],[11,1]]),
    score(1,4),score(2,4),score(3,4)];
  assert.deepEqual(ranked([1,2,3,4],wins).buckets,[[1],[3],[2],[4]]);
  const pointTie=[score(1,2,[[11,1],[11,1]]),score(2,3),score(3,1)];
  assert.deepEqual(ranked([1,2,3],pointTie).buckets,[[1],[3],[2]]);
  const tie=[score(1,2),score(2,3),score(3,1)];
  const config=settings({mode:'league'},3);
  const sheet=makeSheet(people(3),config,'test');
  sheet.cursor=sheet.waves.length-1;
  assert.equal(nextStep(sheet,tie,config),'tie');
  assert.equal(sheet.waves.filter(w=>w.stage==='tie').length,3);
  for(const wave of sheet.waves.filter(w=>w.stage==='tie')) {
    const p=wave.games[0];
    p.win=Math.min(p.a,p.b);p.games=p.a===p.win?[[11,8]]:[[8,11]];
  }
  assert.deepEqual(resolveGroups(sheet,tie,config).ranks[0].map(p=>p.id),[1,2,3]);
  const lottery=resolveGroups({...sheet,waves:[]},tie,{...config,tie:'draw'});
  assert.equal(lottery.lots.length,1);
  assert.equal(new Set(lottery.lots[0].order).size,3);
});

test('固定交叉与分档抽签分开同组，12进8优先让4位小组第一轮空',()=>{
  const entries=people(12).map(p=>({...p,rank:p.id%2?1:2,group:Math.floor((p.id-1)/2)}));
  const cfg=settings({groups:4,advance:2,bracket:'fixed',bye:'fixed'},16);
  assert.deepEqual(bracket(entries.slice(0,8),cfg,'x').map(r=>[r.a,r.b]),[[1,4],[5,8],[3,2],[7,6]]);
  const rankedCfg={...cfg,bracket:'ranked',bye:'first'};
  const rows=bracket(entries.slice(0,8),rankedCfg,'x');
  for (const half of [rows.slice(0,2),rows.slice(2)]) {
    assert.equal(new Set(half.flatMap(r=>[r.a,r.b]).map(id=>entries[id-1].group)).size,4);
    assert.ok(half.every(p=>p.a%2===1&&p.b%2===0));
  }
  const draw=bracket(entries,{...rankedCfg,groups:6},'y');
  const byes=draw.filter(p=>!p.b);
  assert.equal(byes.length,4);
  assert.ok(byes.every(p=>p.a%2));
  assert.equal(new Set(draw.flatMap(p=>[p.a,p.b]).filter(Boolean)).size,12);
});

function tournament(n,raw) {
  const config=settings(raw,n);
  const sheet=makeSheet(people(n),config,'2026');
  const results=[];
  for (let i=0;i<10000;i++) {
    const wave=sheet.waves[sheet.cursor];
    assert.ok(wave);
    assert.ok(wave.games.length<=config.tables);
    assert.equal(new Set(wave.games.flatMap(g=>[g.a,g.b])).size,wave.games.length*2);
    for (const g of wave.games) {
      const {a,b}=g;
      const game=score(a,b,a<b?[[11,8],[11,8]]:[[7,11],[7,11]]);
      results.push({...game,...g,win:Math.min(a,b),stage:wave.stage,round:wave.round});
    }
    if(nextStep(sheet,results,config)==='finish') return {sheet,results,config};
  }
  assert.fail('未结束');
}

test('2 至 34 人自动排赛，每人同时只占一台，循环无重赛，淘汰准确晋级并可发放名次分',()=>{
  for (let n=2;n<=34;n++) {
    for (const mode of ['league','group','knockout']) {
      const groups=Math.floor(n/2);
      const {sheet,results,config}=tournament(n,{mode,groups,bye:'random',tables:3,bronze:n>=4});
      const expected=estimate(n,config);
      assert.equal(results.length,expected.total);
      assert.equal(sheet.waves.length,expected.waves);
      const rounds=results.filter(r=>r.stage==='group');
      assert.equal(new Set(rounds.map(m=>[m.a,m.b].sort().join('/'))).size,rounds.length);
      const standings=finalTable(sheet,results,config,'T2');
      assert.equal(standings.length,n);
      assert.equal(standings[0].id,1);
      assert.equal(standings[0].points,100);
      if(n>=4) assert.deepEqual(standings.slice(0,4).map(p=>p.points),[100,70,50,40]);
      assert.ok(finalTable(sheet,results,config,'T0').every(p=>!p.points));
    }
  }
});

test('季军赛区分第三与第四名，各级别积分合计不变',()=>{
  const finals=tournament(16,{mode:'group',groups:4,bronze:true});
  const tied=tournament(16,{mode:'group',groups:4,bronze:false});
  for (const [tier,pts] of Object.entries({T1:[20,16],T2:[50,40],T3:[120,100],T4:[290,230],T5:[500,400]})) {
    const table=t=>finalTable(t.sheet,t.results,t.config,tier).slice(2,4).map(p=>p.points);
    assert.deepEqual(table(finals),pts);
    assert.deepEqual(table(tied),Array(2).fill((pts[0]+pts[1])/2));
  }
});

function reviewFixture(n,options) {
  const {sheet,results,config}=tournament(n,options);
  let id=0;
  for (const [i,wave] of sheet.waves.entries()) for(const [j,m] of wave.games.entries()) {
    m.match=++id;
    Object.assign(results[id-1],{id,wave_no:i+1,table_no:j+1});
  }
  return {draw:{event_id:17,sheet,config,phase:'ended'},results};
}
function reverse(m){
  m.win=m.win===m.a?m.b:m.a;
  m.games=m.games.map(([x,y])=>[y,x]);
}
function unplayed(match) {
  Object.assign(match,{status:'scheduled',games:null,win:null});
}

test('晋级改判须先审核，已打后轮保留原晋级和名次，不凭空增加胜场或重复给奖',()=>{
  const {draw,results}=reviewFixture(8,{mode:'knockout',bye:'random',tables:4,bronze:true});
  const before=finalTable(draw.sheet,results,draw.config,'T2');
  const changed=results.find(m=>m.win===1);
  reverse(changed);
  const original=structuredClone(draw);
  const {plan,sheet}=correctionPlan(draw,results);
  assert.deepEqual(draw,original);
  assert.equal(plan.action,'preserve');
  assert.equal(plan.affected.length,3);
  assert.ok(plan.affected.every(({match})=>plan.impact.includes('#'+match)));
  assert.deepEqual(sheet.waves,draw.sheet.waves);
  assert.deepEqual(sheet.brackets,draw.sheet.brackets);
  const after=finalTable(sheet,results,draw.config,'T2');
  assert.deepEqual(after.map(m=>[m.id,m.rank,m.points]),before.map(m=>[m.id,m.rank,m.points]));
  assert.equal(after[0].wins,before[0].wins-1);
  assert.equal(correctionPlan({...draw,sheet},results).plan,null);
  const semi=results.find(m=>m.round===2);
  reverse(semi);
  assert.equal(correctionPlan({...draw,sheet},results).plan.action,'preserve');
});

test('未打决赛及季军赛同步重排，一旦录入或退回就保护原签，审批凭据随状态失效',()=>{
  const {draw,results}=reviewFixture(4,{mode:'knockout',bye:'rating',tables:2,bronze:true});
  draw.phase='playing';
  const semis=results.filter(m=>m.round===1), finals=results.filter(m=>m.round===2);
  finals.forEach(unplayed);
  reverse(semis[0]);
  const {plan,sheet}=correctionPlan(draw,results);
  assert.equal(plan.action,'redraw');
  assert.deepEqual(plan.retired.sort(),finals.map(m=>m.id).sort());
  assert.equal(sheet.waves.at(-1).games[0].a,semis[0].win);
  assert.notEqual(sheet.waves.at(-1).games[1].a,semis[0].win);
  assert.equal(correctionPlan({...draw,sheet},results.slice(0,2)).plan,null);
  for (const patch of [{status:'reported'},{status:'void'},{revision:2},{reporter:5},{games:[[11,9]]}]) {
    const pending=structuredClone(results);
    Object.assign(pending.at(-1),patch);
    const check=correctionPlan(draw,pending).plan;
    assert.equal(check.action,'preserve');
    assert.notEqual(check.digest,plan.digest);
  }
});

test('小组出线变动只重排受影响的未打对局，不改动另一台的成绩和对局号',()=>{
  const {draw,results}=reviewFixture(8,{mode:'group',groups:4,advance:1,tables:2,bracket:'fixed',bye:'fixed'});
  draw.phase='playing';
  draw.sheet.waves.pop();
  draw.sheet.cursor--;
  draw.sheet.brackets.pop();
  results.pop();
  const first=results.find(m=>m.stage==='ko');
  const second=results.at(-1);
  const changed=results.find(m=>m.stage==='group'&&m.win===first.a);
  reverse(changed);
  unplayed(first);
  const {plan,sheet}=correctionPlan(draw,results);
  assert.equal(plan.action,'redraw');
  assert.deepEqual(plan.retired,[first.id]);
  assert.deepEqual(plan.affected.map(g=>g.match),[first.id]);
  assert.equal(sheet.waves.at(-1).games[1].match,second.id);
  assert.equal(sheet.waves.at(-1).games[0].a,changed.win);
  assert.equal(sheet.waves.at(-1).games[0].match,undefined);
  assert.equal(sheet.promoted.includes(changed.win),true);
  assert.equal(sheet.seed,draw.sheet.seed);
  assert.equal(correctionPlan({...draw,sheet},results).plan,null);
});

test('更正导致三人同分，未打淘汰赛先补加赛，已结算的循环赛保留原同分顺序',()=>{
  for (const mode of ['group','league']) {
    const {draw,results}=reviewFixture(mode==='group'?6:3,{mode,groups:2,advance:1,tables:2});
    const group=draw.sheet.groups[0];
    const entrants=group.slice().sort((a,b)=>a-b);
    draw.standings=finalTable(draw.sheet,results,draw.config,'T2');
    if(mode==='group') {
      draw.phase='playing';
      unplayed(results.at(-1));
    }
    for (const game of results.filter(m=>m.stage==='group')) {
      game.games=game.win===game.a?[[11,9],[11,9]]:[[9,11],[9,11]];
    }
    reverse(results.find(m=>m.stage==='group' && [m.a,m.b].includes(entrants[2]) && m.win===entrants[0]));
    const {plan,sheet}=correctionPlan(draw,results);
    if (mode==='league') {
      assert.equal(plan.action,'preserve');
      assert.deepEqual(finalTable(sheet,results,draw.config,'T2').map(m=>m.id),entrants);
      assert.equal(correctionPlan({...draw,sheet},results).plan,null);
    } else {
      assert.equal(plan.action,'redraw');
      assert.equal(sheet.waves[sheet.cursor].stage,'tie');
      assert.equal(sheet.promoted,undefined);
      const index=sheet.cursor;
      for (const wave of sheet.waves.slice(index)) {
        for (const g of wave.games) {
          g.win=Math.max(g.a,g.b);
          g.games=g.win===g.a?[[11,8]]:[[8,11]];
        }
        nextStep(sheet,results,draw.config);
      }
      assert.equal(sheet.waves[sheet.cursor].stage,'ko');
      assert.ok(sheet.promoted.includes(entrants[2]));
    }
  }
});
