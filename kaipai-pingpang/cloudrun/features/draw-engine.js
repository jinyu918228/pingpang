import { createHash } from 'node:crypto';
import { winner, qpForPlacement } from '../rules.js';
import { fail } from './errors.js';

export function requireDraw(condition, message, status = 409) {
  if (!condition) fail(status, message);
}

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const power = n => 2 ** Math.ceil(Math.log2(Math.max(n, 2)));
const byName = (a,b) => a.id-b.id;
const byNumber = (a,b) => a-b;

// The seed is chosen once per event. Reopening a preview cannot reroll the draw.
function shuffle(list, seed) {
  return list.map((item,i) => ({item, key:digest([seed,i])})).sort((a,b) => a.key.localeCompare(b.key)).map(x => x.item);
}

export function estimate(n, c, includeSizes=true) {
  const groups = c.mode === 'league' ? 1 : c.mode === 'group' ? c.groups : 0;
  const size = groups ? Math.floor(n/groups) : 0, larger = groups ? n%groups : 0;
  const sizes = includeSizes ? Array.from({ length:groups }, (_,i) => size + Number(i<larger)) : [];
  const slots = c.mode === 'league' ? 0 : c.mode === 'group' ? groups*c.advance : n;
  const elimination = slots >= 2;
  const bronze = Boolean(c.bronze && slots >= 4);
  const rounds = elimination ? Math.ceil(Math.log2(slots)) : 0;
  const byes = elimination ? power(slots)-slots : 0;
  const groupGames = groups*size*(size-1)/2 + larger*size;
  // There are only two group sizes. Odd-sized groups play an extra round.
  const perRound = groups*Math.floor(size/2)+larger*(size%2);
  let waves = Math.max(0,size-1+size%2)*Math.ceil(perRound/c.tables);
  if (larger && !(size%2)) waves += 2*Math.ceil(larger*size/2/c.tables);
  for (let r=1; r<=rounds; r++) {
    const count = power(slots)/2**r - (r===1 ? byes : 0) + Number(r===rounds && bronze);
    waves += Math.ceil(count/c.tables);
  }
  return { n,sizes,slots,rounds,byes,groupGames,total:groupGames+Math.max(0,slots-1)+Number(bronze),
    guaranteed:groups ? Math.max(0,size-1) : 1, waves,minutes:waves*c.minutes };
}

export function suggestedGroups(n,c) {
  let best = null;
  for (let groups=1; groups<=Math.min(10000,Math.floor(n/Math.max(c.advance,2))); groups++) {
    if (groups*c.advance<2) continue;
    const info = estimate(n,{ ...c, mode:'group', groups },false);
    const cost = Math.max(0,info.minutes-c.window)*1000 + Math.abs(n/groups-4)*10 + info.byes;
    if (!best || cost<best.cost) best={groups,cost};
  }
  return best?.groups ?? 1;
}

export function settings(raw,n) {
  const c = {mode:'group', tables:4,minutes:15,window:240,groups:0,advance:2,pairing:'snake',
    avoid:true,tie:'play',bracket:'ranked',bye:'first',bronze:false};
  for (const key of Object.keys(c)) if (raw[key] !== undefined) c[key]=raw[key];
  for (const [key,values] of Object.entries({mode:['league','group','knockout'],pairing:['snake','seed','random'],
    tie:['play','draw'],bracket:['fixed','ranked','random'],bye:['first','random','rating','fixed']})) {
    requireDraw(values.includes(c[key]), '请选择有效的赛制和抽签方式',400);
  }
  for (const k of ['tables','minutes','window','advance','groups']) {
    c[k] = Number(c[k]);
    requireDraw(Number.isSafeInteger(c[k]) && c[k]>=(k==='groups'?0:1) && c[k]<=10000, '请核对台数、组数、晋级人数及比赛时间',400);
  }
  requireDraw(typeof c.avoid==='boolean' && typeof c.bronze==='boolean','回避及季军赛选项无效',400);
  if (!c.groups && c.mode==='group') c.groups=suggestedGroups(n,c);
  if (c.mode==='group') {
    requireDraw(2*c.groups<=n && c.groups*c.advance>=2 && c.groups*c.advance<=n,'每组至少有两人参赛，晋级人数不能超过最小组人数，总晋级人数至少 2 人',400);
    if (c.bracket==='fixed') requireDraw(c.bye==='fixed','固定交叉请使用固定轮空位置，不能另外抽签',400);
    else requireDraw(c.bye!=='fixed','固定轮空位置仅供固定交叉使用',400);
  }
  if (c.mode==='knockout') {
    requireDraw(['rating','random'].includes(c.bye),'单淘汰请选水平分优先或随机轮空',400);
    c.bracket='random';
  }
  if (c.mode==='league') c.bronze=false;
  if (c.bronze) requireDraw(estimate(n,c).slots>=4,'季军赛至少需要 4 人进入淘汰赛',400);
  return c;
}

function totalClub(group,club) {
  return club ? group.filter(p=>p.club_id===club).length : 0;
}

export function makeGroups(people,c,seed) {
  const ranked=people.slice().sort((a,b)=>b.rating-a.rating || byName(a,b));
  if (c.mode==='league') return [ranked.map(p=>p.id)];
  if (c.mode==='knockout') return [];
  const n=c.groups;
  const groups=Array.from({length:n},()=>[]);
  const ordered=c.pairing==='snake'?ranked:c.pairing==='seed'?
    [...ranked.slice(0,n), ...shuffle(ranked.slice(n),seed)]:shuffle(ranked,seed);
  for(let start=0;start<ordered.length;start+=n) {
    const band=ordered.slice(start,start+n);
    const indexes=Array.from({length:n},(_,i)=>i);
    if (c.pairing==='snake' && (start/n)%2) indexes.reverse();
    if (c.avoid) {
      // Exchange within this band only. Include empty places in a short last band.
      for(let i=0;i<band.length;i++) {
        const x=band[i].club_id;
        const g=groups[indexes[i]];
        if (!totalClub(g,x)) continue;
        let best=0,swap=i;
        for(let j=0;j<n;j++) {
          const h=groups[indexes[j]], y=band[j]?.club_id;
          const gain=totalClub(g,x)+totalClub(h,y)-totalClub(g,y)-totalClub(h,x);
          if (gain>best) {best=gain;swap=j;}
        }
        [indexes[i],indexes[swap]]=[indexes[swap],indexes[i]];
      }
    }
    band.forEach((p,i)=>groups[indexes[i]].push(p));
  }
  return groups.map(g=>g.map(p=>p.id));
}

export function circle(ids) {
  const order=ids.slice(), rounds=[];
  if (order.length%2) order.push(null);
  for(let r=1;r<order.length;r++) {
    const pairs=[];
    for (let i=0;i<order.length/2;i++) {
      const a=order[i], b=order[order.length-1-i];
      if (a && b) pairs.push({a,b});
    }
    rounds.push(pairs);
    order.splice(1,0,order.pop());
  }
  return rounds;
}

function appendWaves(sheet,c,round,stage,games) {
  for (let i=0;i<games.length;i+=c.tables) {
    sheet.waves.push({round,stage,games:games.slice(i,i+c.tables)});
  }
}
function roundRobin(sheet,groups,c,stage) {
  const rounds=[];
  groups.forEach((group,g)=>{
    circle(group).forEach((list,r)=>{
      rounds[r] ??= [];
      for (const game of list) rounds[r].push({...game,g});
    });
  });
  rounds.forEach((pairs,r)=>appendWaves(sheet,c,r+1,stage,pairs));
}

function metrics(ids, games) {
  const table=new Map(ids.map(id=>[id,{id,wins:0,losses:0,gw:0,gl:0,pw:0,pl:0}]));
  for (const {a,b,games:score,win} of games) {
    const l=table.get(a),r=table.get(b);
    if (!l || !r || !win) continue;
    (win===a?l:r).wins++;
    (win===a?r:l).losses++;
    for(const [x,y] of score) {
      (x>y?l:r).gw++; (x>y?r:l).gl++;
      l.pw+=x;l.pl+=y;r.pw+=y;r.pl+=x;
    }
  }
  return table;
}

// Compare exact ratios by cross multiplication, then restart with any residual tie.
export function ranked(ids,games) {
  const stats=metrics(ids,games);
  const reasons={};
  function compare(part,overall) {
    if (part.length<=1) return [part];
    const counts=overall ? stats : metrics(part,games);
    const cmp=(a,b)=>{
      const x=counts.get(a), y=counts.get(b);
      return y.wins-x.wins || (overall ? 0 : y.gw*x.gl-x.gw*y.gl || Number(BigInt(y.pw)*BigInt(x.pl)-BigInt(x.pw)*BigInt(y.pl)));
    };
    const buckets=[];
    for (const id of part.slice().sort(cmp)) {
      const s=counts.get(id);
      if (!overall) reasons[id]=part.length===2?'直接交手':('相互 '+s.wins+' 胜 · 局 '+s.gw+'/'+s.gl+' · 分 '+s.pw+'/'+s.pl);
      if (!buckets.length || cmp(id,buckets.at(-1)[0])!==0) buckets.push([]);
      buckets.at(-1).push(id);
    }
    if (buckets.length===1 && !overall) return [part];
    return buckets.flatMap(bucket=>compare(bucket,false));
  }
  return {stats,reasons,buckets:compare(ids,true)};
}

export function resolveGroups(sheet,results,c) {
  const ties=[],lots=[];
  const ranks=sheet.groups.map((group,g)=>{
    const ids=group.filter(id=>!sheet.withdrawn.includes(id));
    const matches=results.filter(r=>r.stage==='group' && r.win && !r.withdrawn_player);
    const {stats,reasons,buckets}=ranked(ids,matches);
    const order=[];
    for (const bucket of buckets) {
      let blocks=[bucket];
      const affects=bucket.length>1 && (c.mode==='league'||order.length<c.advance);
      if (affects && c.tie==='play') {
        const played=sheet.waves.filter(w=>w.stage==='tie').flatMap(w=>w.games)
          .filter(m=>bucket.includes(m.a)&&bucket.includes(m.b)&&m.win);
        // A new tie after a correction can overlap a previous playoff.
        const extras=[...new Map(played.map(m=>[[m.a,m.b].sort(byNumber).join('/'),m])).values()];
        if (extras.length===bucket.length*(bucket.length-1)/2) {
          blocks=ranked(bucket,extras).buckets;
          bucket.forEach(id=>reasons[id]='单局加赛');
        } else {
          ties.push(bucket);
          if (sheet.heldOrder) {
            blocks=[bucket.slice().sort((a,b)=>sheet.heldOrder.indexOf(a)-sheet.heldOrder.indexOf(b))];
            bucket.forEach(id=>reasons[id]='平台裁定保留原同分顺序');
          }
        }
      }
      for(const block of blocks) {
        const draw=affects && block.length>1 && (c.tie==='draw'||!ties.includes(bucket));
        const resolved=draw?shuffle(block,sheet.seed+'lot'+g+block.join('-')):block;
        if (draw) lots.push({group:g,order:resolved});
        for (const id of resolved) order.push({...stats.get(id),reason:draw?'同分抽签':reasons[id]||'胜场',rank:order.length+1});
      }
    }
    return order;
  });
  return {ranks,ties,lots};
}

// Bracket rows are in court order. With two qualifiers per group, distribute
// the two halves independently, conserving one first and one second per pair.
export function bracket(entries,c,seed) {
  const draw=shuffle(entries,seed+'bracket');
  const first=draw.slice().sort((x,y)=>x.rank-y.rank);
  const ordered=c.bracket==='fixed' ? entries.slice().sort((a,b)=>a.rank-b.rank||a.group-b.group) :
    c.bracket==='random' ? draw : first;
  const size=power(entries.length), free=size-entries.length;
  if (!free && c.bracket!=='random' && c.advance===2 && c.groups*2===entries.length && c.groups>1) {
    const leaders=ordered.filter(p=>p.rank===1);
    const seconds=ordered.filter(p=>p.rank===2);
    const half=leaders.length/2;
    const a=leaders.filter((_,i)=>i%2===0), b=leaders.filter((_,i)=>i%2);
    const find=(list)=>list.map(p=>seconds.find(x=>x.group===p.group));
    const right=c.bracket==='fixed'?find(b):shuffle(find(b),seed+'top');
    const left=c.bracket==='fixed'?find(a):shuffle(find(a),seed+'bottom');
    return Array.from({length:leaders.length},(_,i)=>({a:(i<half?a[i]:b[i-half]).id,b:(i<half?right[i]:left[i-half]).id}));
  }
  const byes=(c.bye==='rating'?draw.slice().sort((a,b)=>b.rating-a.rating):
    c.bye==='random'?draw:c.bye==='fixed'?ordered:first).slice(0,free);
  if (free && c.bracket!=='random' && c.advance===2 && c.groups*2===entries.length) {
    // Each half receives exactly one qualifier from each group. Split groups
    // with a single bye evenly, then alternate the first seeds of other groups.
    const halves=[[],[]];
    let single=0,regular=0;
    for (const a of ordered.filter(p=>p.rank===1)) {
      const b=ordered.find(p=>p.group===a.group&&p.rank===2);
      const aFree=byes.includes(a), bFree=byes.includes(b);
      const h=aFree===bFree?regular++%2:(single++ + Number(bFree))%2;
      halves[h].push(a);
      halves[1-h].push(b);
    }
    return halves.flatMap(half=>{
      const available=half.filter(x=>!byes.includes(x)).sort((a,b)=>a.rank-b.rank);
      const rows=Array(size/4);
      half.filter(x=>byes.includes(x)).forEach((x,i)=>rows[Math.floor(2*i*rows.length/free)]={a:x.id,b:null});
      for (let i=0;i<rows.length;i++) if (!rows[i]) rows[i]={a:available.shift().id,b:available.pop().id};
      return rows;
    });
  }
  const pool=ordered.filter(x=>!byes.includes(x));
  const rows=Array(size/2);
  // Spread byes across both halves, avoiding empty matches.
  for (let i=0;i<free;i++) rows[Math.floor(i*rows.length/free)]={a:byes[i].id,b:null};
  for (let i=0;i<rows.length;i++) if (!rows[i]) {
    const a=pool.shift();
    let j=pool.length-1;
    if (c.bracket!=='random') while(j>0 && a.group===pool[j].group) j--;
    rows[i]={a:a.id,b:pool.splice(j,1)[0].id};
  }
  return rows;
}

function appendKnockout(sheet,rows,c,bronze) {
  const step=sheet.brackets.length+1;
  sheet.brackets.push(rows);
  const games=[];
  rows.forEach((game,slot)=>{if (game.b) games.push({...game,slot});});
  if (bronze) games.push({...bronze,bronze:true});
  appendWaves(sheet,c,step,'ko',games);
}

export function makeSheet(people,c,seed) {
  const ids=people.map(p=>p.id);
  const ratings=Object.fromEntries(people.map(p=>[p.id,p.rating]));
  const sheet={ids,ratings,seed,groups:makeGroups(people,c,seed),waves:[],brackets:[],withdrawn:[],cursor:0};
  if (c.mode==='knockout') {
    appendKnockout(sheet,bracket(people.map(p=>({id:p.id,rating:p.rating,rank:1})),c,seed),c);
  } else roundRobin(sheet,sheet.groups,c,'group');
  return sheet;
}

export function outcome(m,bestOf) {
  if (m.withdrawn_player) return m.a===m.withdrawn_player?m.b:m.a;
  if (m.status!=='confirmed') return null;
  const side=winner(m.games,bestOf);
  requireDraw(side!==null,'已确认对局的局分不完整，请先核对');
  return side===0?m.a:m.b;
}

function exits(sheet,results,index,placements=false) {
  const games=results.filter(m=>m.stage==='ko' && m.round===index+1 && !m.bronze);
  const losers=[];
  // A recorded ruling can preserve who actually progressed, without
  // attributing the win or any rating change to the wrong player.
  const held=placements && sheet.held?.['ko'+(index+1)] && sheet.brackets[index+1]?.flatMap(m=>[m.a,m.b]);
  const advancing=sheet.brackets[index].map((p,slot)=>{
    if (!p.b) return p.a;
    const m=games.find(game=>game.slot===slot);
    requireDraw(m?.win,'先完成本轮所有比赛');
    const winner=held?held[slot]:m.win;
    requireDraw(winner===p.a||winner===p.b,'实际晋级名单与原签位不符，请核对');
    losers.push(winner===p.a?p.b:p.a);
    return winner;
  });
  return {advancing,losers};
}

export function leaders(ranks,c,sheet) {
  return ranks.flatMap((group,g)=>group.slice(0,c.advance).map(p=>({id:p.id,rank:p.rank,group:g,rating:sheet.ratings[p.id]})));
}

// Returns the new stage that must be scheduled, or "finish" for an immutable preview.
export function nextStep(sheet,results,c) {
  if (sheet.cursor+1<sheet.waves.length) {sheet.cursor++;return 'wave';}
  const stage=sheet.waves[sheet.cursor].stage;
  if (stage!=='ko') {
    const {ranks,ties,lots}=resolveGroups(sheet,results,c);
    if (ties.length) {
      roundRobin(sheet,ties,c,'tie');
      sheet.cursor++;
      return 'tie';
    }
    sheet.lots=lots;
    if (c.mode==='league') return 'finish';
    const list=leaders(ranks,c,sheet);
    if (list.length<2) return 'finish';
    const adjusted={...c,bronze:c.bronze&&list.length>=4};
    sheet.promoted=list.map(p=>p.id);
    appendKnockout(sheet,bracket(list,adjusted,sheet.seed),adjusted);
  } else {
    const {advancing,losers}=exits(sheet,results,sheet.brackets.length-1);
    if (advancing.length===1) return 'finish';
    const rows=[];
    while(advancing.length) rows.push({a:advancing.shift(),b:advancing.shift()});
    const bronze=c.bronze && losers.length===2 && rows.length===1 ?
      {a:losers[0],b:losers[1]}:null;
    appendKnockout(sheet,rows,c,bronze);
  }
  sheet.cursor++;
  return 'ko';
}

// Compute the dependency changed by a proposed correction without modifying the
// persisted draw. A previously accepted exception applies to that edge only.
export function correctionPlan(draw,results) {
  const sheet=structuredClone(draw.sheet), c=draw.config;
  const {ranks,ties,lots}=resolveGroups(sheet,results,c);
  const held=sheet.held||{};
  const impacts=[];
  function compare(key,oldIds,newIds,round,extra=[]) {
    const value=digest([newIds,extra]);
    if (!extra.length && digest(oldIds)===digest(newIds)) delete held[key];
    else if (held[key]!==value) impacts.push({key,value,oldIds,newIds,round,extra});
  }
  if (sheet.promoted) {
    compare('group',sheet.promoted,leaders(ranks,c,sheet).map(p=>p.id),1,ties);
  } else if (draw.phase==='ended' && !sheet.brackets.length) {
    // A completed league cannot be reopened for a new on-site playoff.
    if (ties.length) compare('league',[],[],0,ties);
    else {delete held.league;delete sheet.heldOrder;}
  }
  for (let i=0;i<sheet.brackets.length-1;i++) {
    const actual=sheet.brackets[i+1].flatMap(m=>[m.a,m.b]);
    const {advancing}=exits(sheet,results,i);
    compare('ko'+(i+1),actual,advancing,i+2);
  }
  if (sheet.held) sheet.held=held;
  if (sheet.promoted || draw.phase==='ended') sheet.lots=lots;
  if (!impacts.length) return {sheet,plan:null};
  requireDraw(impacts.length===1,'多轮签位同时不一致，需逐场核查更正');
  const {key,value,oldIds,newIds,round,extra}=impacts[0];
  const start=sheet.waves.findIndex(w=>w.stage==='ko' && w.round===round);
  const where=key==='league'?'已结赛循环名次':key==='group'?'小组出线与后续签位':'后续淘汰赛第 '+round+' 轮';
  const retired=[], affected=[];
  let replacement;
  if (start>0) {
    // Rebuild only the latest generated round, with the same seed and frozen
    // ratings. Retain every unchanged table, including its match ID and score.
    const next=structuredClone(sheet);
    next.waves.length=start;
    next.brackets.length=round-1;
    next.cursor=start-1;
    if (key==='group') delete next.promoted;
    if (next.held) delete next.held[key];
    const stage=nextStep(next,results,c);
    let safe=stage!=='finish' && draw.phase==='playing' && round===sheet.brackets.length;
    const changedSlots=new Set();
    sheet.brackets[round-1].forEach((p,i)=>{
      const revised=next.brackets[round-1]?.[i];
      if (revised?.a!==p.a || revised.b!==p.b) changedSlots.add(i);
    });
    for (let i=start;i<sheet.waves.length;i++) {
      const old=sheet.waves[i], fresh=next.waves[i];
      for (const [t,g] of old.games.entries()) {
        if (old.round>round) {
          const width=2**(old.round-round);
          if ([...changedSlots].some(slot=>g.bronze||Math.floor(slot/width)===g.slot)) {
            affected.push({wave:i+1,table:t+1,match:g.match});
          }
          continue;
        }
        const candidate=fresh?.games[t];
        const same=fresh?.stage===old.stage && candidate?.a===g.a && candidate.b===g.b && !!candidate.bronze===!!g.bronze;
        if (same) {
          if (g.match) candidate.match=g.match;
          if (g.reported) candidate.reported=g.reported;
          if (g.reportedBy) candidate.reportedBy=g.reportedBy;
          continue;
        }
        affected.push({wave:i+1,table:t+1,match:g.match});
        if (i<sheet.cursor) safe=false;
        if (!g.match) {if (i<=sheet.cursor) safe=false;continue;}
        const m=results.find(r=>r.id===g.match);
        if (m?.status!=='scheduled' || m.games || m.reporter || m.withdrawn_player || m.revision) safe=false;
        retired.push(g.match);
      }
    }
    if (safe && next.waves[sheet.cursor]) {
      next.cursor=sheet.cursor;
      replacement=next;
    }
  }
  const action=replacement?'redraw':'preserve';
  const schedule=affected.map(g=>g.match?'#'+g.match:'第'+g.wave+'批'+g.table+'台').join('、');
  const impact=where+'受影响。'+(schedule?'涉及 '+schedule+'。':'')+(replacement?
    '请先确认受影响的场次尚未开打。通过后'+(retired.length?'作废 '+retired.length+' 场原安排，':'')+'按原规程重排未打对阵，保留其他赛果。':
    '已有赛果、录分记录或已结赛。通过后更正本场比分和实际胜负，保留'+(key==='league'?'原同分顺序。':'原晋级签位及后续对阵和赛果。'));
  const version=digest([draw.event_id,draw.phase,sheet.cursor,key,value,oldIds,action,
    results.map(r=>[r.id,r.a,r.b,r.status,r.revision,r.games,r.withdrawn_player])]);
  if (!replacement) {
    held[key]=value;
    sheet.held=held;
    if (key==='league') sheet.heldOrder=draw.standings.map(p=>p.id);
  }
  const plan={action,impact,digest:version,key,round,oldIds,newIds,extra,affected,retired:replacement?retired:[]};
  return {sheet:replacement||sheet,plan};
}

const bronzePoints={T1:[20,16],T2:[50,40],T3:[120,100],T4:[290,230],T5:[500,400]};
// A correction at an earlier event can replay the ledger after this draw ended.
// Refresh only the QR totals, leaving the signed-off ranks and season points intact.
export function withRatingDeltas(table,results) {
  const totals=new Map();
  for (const m of results) {
    if (m.status!=='confirmed') continue;
    for (const side of ['a','b']) {
      const id=m[side];
      totals.set(id,(totals.get(id)??0)+Number(m[side+'_delta']??0));
    }
  }
  return table.map(p=>({...p,delta:totals.get(p.id)??0}));
}

export function finalTable(sheet,results,c,tier) {
  const placed=new Map();
  const {ranks}=resolveGroups(sheet,results,c);
  if (!sheet.brackets.length) {
    ranks.flat().forEach((p,i)=>placed.set(p.id,i+1));
  } else {
    sheet.brackets.forEach((round,i)=>{
      const {advancing,losers}=exits(sheet,results,i,true);
      if (round.length===1) placed.set(advancing[0],1);
      losers.forEach(id=>placed.set(id,round.length+1));
    });
    const bronze=results.find(m=>m.bronze);
    if (bronze) {
      placed.set(bronze.win,3);
      placed.set(bronze.a===bronze.win?bronze.b:bronze.a,4);
    }
  }
  const table=sheet.ids.map(id=>{
    const rank=placed.get(id)??null;
    const actual=results.filter(r=>r.status==='confirmed' && (r.a===id||r.b===id));
    const wins=actual.filter(r=>r.win===id).length;
    const placement=rank===1?'champion':rank===2?'runner_up':rank && rank<=4?'semifinal':
      rank && rank<=8?'quarterfinal':rank && rank<=16?'top16':'participant';
    let points=qpForPlacement(tier,placement);
    if ([3,4].includes(rank) && (c.mode==='league'||results.some(m=>m.bronze))) points=bronzePoints[tier]?.[rank-3]??0;
    if (!actual.length || sheet.withdrawn.includes(id)) points=0;
    return {id,rank,placement,points,wins,losses:actual.length-wins,withdrawn:sheet.withdrawn.includes(id)};
  }).sort((x,y)=>(x.rank??Infinity)-(y.rank??Infinity)||x.id-y.id);
  return withRatingDeltas(table,results);
}
