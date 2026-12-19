import { BusinessError } from './errors.js';
import { randomBytes } from 'node:crypto';
import { validatePartial } from './team.js';
import { publicName,visible as isPublic } from './public.js';
import { eventAlias, anonymousName } from './event-identity.js';
import { requireDraw as check, digest, settings, estimate, makeSheet, resolveGroups, correctionPlan,
  nextStep, outcome, finalTable, suggestedGroups, withRatingDeltas } from './draw-engine.js';

const rows=async(db,sql,args=[]) => (await db.execute(sql,args))[0];
const row=async(db,sql,args=[]) => (await rows(db,sql,args))[0];
const json=JSON.stringify;
const lookup=(list,id)=>list.find(x=>x.id===id);
const contextHash=(event,draw,roster,results,control)=>digest([event.starts_at,event.deadline,event.season_id,!!control?.double_check,
  event.best_of,draw.phase,draw.config,draw.sheet,roster.map(p=>[p.id,p.rating,p.club_id,p.checked]),results]);

async function getResults(db,event,draw) {
  if (!draw.sheet) return [];
  const matches=await rows(db,`SELECT m.id, m.a,m.b,m.status,m.games,m.reporter,m.dispute,d.wave_no,d.table_no,
      d.stage,d.withdrawn_player,d.reason,d.partial,COALESCE(s.revision,0) revision,
      a.after_rating-a.before_rating AS a_delta, b.after_rating-b.before_rating AS b_delta
    FROM draw_matches d JOIN matches m ON m.id=d.match_id AND m.event_id=d.event_id
    LEFT JOIN score_state s ON s.match_id=m.id
    LEFT JOIN rating_ledger a ON a.match_id=m.id AND a.player_id=m.a
    LEFT JOIN rating_ledger b ON b.match_id=m.id AND b.player_id=m.b
    WHERE d.event_id=? ORDER BY d.wave_no,d.table_no`,[event.id]);
  return matches.map(m=>{
    const wave=draw.sheet.waves[m.wave_no-1];
    const game=wave.games[m.table_no-1];
    return {...m,round:wave.round,slot:game.slot,bronze:!!game.bronze,win:outcome(m,event.best_of)};
  });
}

function progress(draw,results,tier) {
  const {sheet,config}=draw;
  const current=sheet.waves[sheet.cursor];
  const complete=current.games.every(m=>current.stage==='tie'?m.win:m.skip||lookup(results,m.match)?.win);
  if (!complete) return {action:null};
  const proposed=structuredClone(sheet);
  let action;
  do {
    action=nextStep(proposed,results,config);
    if (action==='finish') return {action,proposed,standings:finalTable(proposed,results,config,tier)};
    const wave=proposed.waves[proposed.cursor];
    if (wave.stage==='group') for(const game of wave.games) {
      if (proposed.withdrawn.includes(game.a)||proposed.withdrawn.includes(game.b)) game.skip=true;
    }
    if (!wave.games.every(m=>m.skip)) break;
  } while(true);
  return {action,proposed};
}

async function writeWave(db,event,sheet) {
  const wave=sheet.waves[sheet.cursor];
  if (wave.stage==='tie') return; // One-game playoff is kept off the official rating ledger.
  for (const [i,m] of wave.games.entries()) {
    if (m.skip || m.match) continue;
    const [saved]=await db.execute(`INSERT INTO matches(event_id,a,b,starts_at,venue,status)
      VALUES (?,?,?,NOW(3),?,'scheduled')`,[event.id,m.a,m.b,event.venue]);
    m.match=saved.insertId;
    await db.execute(`INSERT INTO draw_matches(match_id,event_id,wave_no,table_no,stage)
      VALUES(?,?,?,?,?)`,[m.match,event.id,sheet.cursor+1,i+1,wave.stage]);
  }
}

async function postResults(db,event,table) {
  const {id,tier,season_id,division}=event;
  const accepted=table.filter(t=>t.points>0);
  // All awards on a managed draw were produced by this preview, never by the
  // legacy single-player endpoint. Replacements run inside the correction lock.
  if (tier==='T0') return;
  check(season_id,'赛事缺少赛季，请核对开赛日期');
  const history=await rows(db,'SELECT player_id FROM qp_awards WHERE event_id=?',[id]);
  const eligible=new Set(accepted.map(p=>p.id));
  for (const r of history) if (!eligible.has(r.player_id)) {
    await db.execute('DELETE FROM qp_awards WHERE event_id=? AND player_id=?',[id,r.player_id]);
  }
  for (const p of accepted) {
    await db.execute(`INSERT INTO qp_awards(season_id,event_id,player_id,track,placement,points)
      VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE placement=?,points=?`,
      [season_id,id,p.id,division,p.placement,p.points,p.placement,p.points]);
  }
}

// Runs under the event lock in both the assessment savepoint and the actual
// correction transaction. A newly scheduled pair always gets a new match ID.
export async function refreshDrawResults(db,eventId,decision) {
  const draw=await row(db,'SELECT * FROM draw_events WHERE event_id=? FOR UPDATE',[eventId]);
  const stale='赛程或录分记录已变化，请退回后重新提交更正';
  if (decision) check(draw?.sheet,stale);
  if (!draw?.sheet) return;
  const event=await row(db,'SELECT * FROM events WHERE id=?',[eventId]);
  const results=await getResults(db,event,draw);
  const {sheet,plan}=correctionPlan(draw,results);
  if (plan && !decision) {
    throw Object.assign(new BusinessError(409, plan.impact+' 需平台复核，原比分未修改。'),{
      drawDecision:plan.action,drawDigest:plan.digest,drawImpact:plan.impact,
    });
  }
  if (decision) {
    const {actor,caseId,matchId,reason,action}=decision;
    check(plan && action===plan.action && decision.digest===plan.digest,stale);
    check([actor,caseId,matchId].every(n=>Number.isSafeInteger(n)&&n>0) &&
      lookup(results,matchId)?.status==='confirmed' && typeof reason==='string' && reason.trim(),'请核对平台裁定记录');
    const before=draw.sheet.waves[draw.sheet.cursor];
    if (action==='redraw') {
      for (const id of plan.retired) {
        const [changed]=await db.execute(`UPDATE matches m JOIN draw_matches d ON d.match_id=m.id AND d.event_id=m.event_id
          LEFT JOIN score_state s ON s.match_id=m.id SET m.status='void',m.dispute='draw-redraw'
          WHERE m.id=? AND m.event_id=? AND m.status='scheduled' AND m.games IS NULL AND m.reporter IS NULL
          AND COALESCE(s.revision,0)=0 AND d.withdrawn_player IS NULL`,[id,eventId]);
        check(changed.affectedRows===1,stale);
        await db.execute('DELETE FROM draw_matches WHERE event_id=? AND match_id=?',[eventId,id]);
      }
      await writeWave(db,event,sheet);
    }
    const after=sheet.waves[sheet.cursor];
    await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'draw-ruling',?,?)",
      [actor,eventId,json({caseId,matchId,reason,...plan,before,after})]);
    const summary=action==='redraw'?'对未打场次重新排赛，请核对新对阵及对局编号。':
      plan.key==='league'?'更正实际胜负，保留原同分顺序。':'更正实际胜负，保留原晋级签位、后续对阵和赛果。';
    sheet.rulings??=[];
    sheet.rulings.push({caseId,matchId,summary,action});
    await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
      SELECT player_id,event_id,'平台赛程裁定',? FROM draw_checkins WHERE event_id=?`,
      [event.title+' · 第 '+matchId+' 场更正。'+summary,eventId]);
  }
  if (draw.phase==='ended') {
    const table=finalTable(sheet,results,draw.config,event.tier);
    await postResults(db,event,table);
    await db.execute('UPDATE draw_events SET sheet=?,standings=? WHERE event_id=?',[json(sheet),json(table),eventId]);
  } else if (plan || draw.sheet.held || sheet.promoted) {
    await db.execute('UPDATE draw_events SET sheet=? WHERE event_id=?',[json(sheet),eventId]);
  }
}

function preview(event,draw,roster,raw) {
  const checked=roster.filter(p=>p.checked);
  const players=checked.length>=2?checked:roster;
  const n=players.length>=2?players.length:event.capacity;
  const c=settings(raw,n);
  const summary=estimate(n,c);
  const plan=players.length>=2?makeSheet(players,c,draw.seed):null;
  const recommended=suggestedGroups(n,c);
  return {config:c,summary,recommended,groups:plan?.groups??[],byes:plan?.brackets[0]?.filter(x=>!x.b).map(x=>x.a)??[],
    fixtures:plan?.waves.flatMap((w,i)=>w.games.map((m,t)=>({a:m.a,b:m.b,wave:i+1,table:t+1,round:w.round,g:m.g})))??[],
    count:checked.length};
}

// Use the same match state as other pending rulings. Ordinary scoring cannot
// race a pending exit or reuse a score form opened before a return.
async function exitStatus(db,m,status) {
  const [changed]=await db.execute('UPDATE matches SET status=?,dispute=? WHERE id=? AND status=?',
    [status,status==='disputed'?'draw-exit':null,m.id,m.status]);
  check(changed.affectedRows===1,'对局已变化，请刷新后重新核对');
  await db.execute(`INSERT INTO score_state(match_id,revision) VALUES(?,1)
    ON DUPLICATE KEY UPDATE revision=revision+1,a_ok=0,b_ok=0`,[m.id]);
}

async function adjudicate(db,event,draw,results,data,me,control) {
  check(event.starts_at<=new Date(),'尚未开赛，不能裁定');
  const {sheet}=draw, wave=sheet.waves[sheet.cursor];
  const game=wave.games[Number(data.table)-1];
  check(game && !game.skip,'请选择当前正在比赛的球台');
  const tie=wave.stage==='tie', pending=game.reported;
  const m=tie?null:lookup(results,game.match);
  check(me.id!==game.a && me.id!==game.b,'请未参加该场的其他管理员处理裁定',403);
  if (tie) check(!game.win,'加赛已裁定');
  else check(pending ? m?.status==='disputed' && m.dispute==='draw-exit' : m?.status==='scheduled',
    '仅可裁定尚未提交比分的对局');
  if (data.returnReport===true) {
    check(pending,'当前没有待复核的裁定');
    if (!tie) await exitStatus(db,m,'scheduled');
    // A second submission of the same score must invalidate the first review.
    sheet.judgeRevision=(sheet.judgeRevision??0)+1;
    delete game.reported;
    await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'draw-return',?,?)",
      [me.id,event.id,json({wave:sheet.cursor+1,table:Number(data.table),by:pending.by})]);
    return;
  }
  if (pending) {
    check(me.id!==pending.by,'请另一位管理员复核或退回重录');
    check(![game.a,game.b].includes(pending.by),'本场参赛者已录入，请退回后由其他管理员重新提交');
  }
  if (tie && data.playerId==null) {
    check(!pending?.playerId,'等待复核的是弃权裁定，请核对后重试');
    check(Array.isArray(data.score)&&data.score.length===2,'请填写双方加赛比分',400);
    const [a,b]=data.score;
    check([a,b].every(x=>Number.isSafeInteger(x)&& x>=0 && x<10000) &&
      ((Math.max(a,b)===11 && Math.min(a,b)<=9)||(Math.max(a,b)>11 && Math.abs(a-b)===2)), '请填写一局完整比分',400);
    if (control?.double_check && !pending) {
      game.reported={score:[a,b],by:me.id};
    } else {
      if (pending) {
        check(json([a,b])===json(pending.score),'加赛比分不符，请退回重录');
        game.reportedBy=pending.by;
        delete game.reported;
      }
      game.win=a>b?game.a:game.b;
      game.games=[[a,b]];
      game.judge=me.id;
    }
    return;
  }
  const id=Number(data.playerId);
  check((tie ? data.score==null : data.matchId===game.match) && [game.a,game.b].includes(id),'请核对本人所在的对局');
  const reason=String(data.reason??'').trim();
  check(reason && reason.length<=150,'请填写缺席或伤退原因（不超过 150 字）',400);
  const partial=data.partial??[];
  validatePartial(partial.length?'retired':'absent',partial,tie?1:event.best_of);
  if (pending) {
    check(id===pending.playerId && reason===pending.reason && json(partial)===json(pending.partial),
      '弃权方、原因或中断局分不符，请退回重录');
    game.reportedBy=pending.by;
    delete game.reported;
  } else if (control?.double_check) {
    game.reported={playerId:id,reason,partial,by:me.id};
    if (!tie) await exitStatus(db,m,'disputed');
    return;
  }
  if(tie){
    // The ruling affects this playoff only. Do not create a rated match or
    // include interrupted points in the tied group's score ratios.
    Object.assign(game,{win:game.a===id?game.b:game.a,games:[],withdrawn_player:id,reason,partial,judge:me.id});
    return;
  }
  if (wave.stage==='group') {
    check(!results.some(r=>r.stage==='group' && r.status==='reported' && [r.a,r.b].includes(id)),'请先核对待确认比分');
    if (!sheet.withdrawn.includes(id)) sheet.withdrawn.push(id);
  }
  await exitStatus(db,m,'void');
  await db.execute('UPDATE draw_matches SET withdrawn_player=?,reason=?,judged_by=?,partial=? WHERE match_id=?',
    [id,reason,me.id,json(partial),game.match]);
}

function view(event,draw,roster,results,manager,me,control,pendingRuling) {
  const {sheet,phase,config}=draw;
  // Resolve the draw with the original identifiers. Project every reference only
  // on the way out, including entrants no longer present on the current roster.
  const published=new Set(roster.filter(p=>p.published).map(p=>p.id));
  const aliases=new Map();
  function alias(id) {
    if (!aliases.has(id)) aliases.set(id,eventAlias(event.id,id));
    return aliases.get(id);
  }
  const ref=id=>id==null||manager||published.has(id)?id:alias(id);
  const entries=roster.map(({id,name,rating,checked})=>{
    if (published.has(id)) return {id,name,rating,checked};
    return {id:ref(id),name:anonymousName(alias(id)),anonymous:true,rating:manager?rating:null,checked};
  });
  const out={event:{id:event.id,title:event.title,venue:event.venue,best_of:event.best_of,tier:event.tier,starts_at:event.starts_at,
      deadline:event.deadline,capacity:event.capacity},phase,manager,meId:ref(me?.id),config,
    roster:entries,checked:roster.filter(p=>p.checked).length,
    cancelled:Boolean(control?.cancelled_at),ended:!!control?.ended_at,
    doubleCheck:Boolean(control?.double_check),pendingRuling};
  if (manager) out.rev=contextHash(event,draw,roster,results,control);
  if (!sheet) return out;
  const ready=phase==='playing'&&!pendingRuling?progress(draw,results,event.tier):{};
  const wave=sheet.waves[sheet.cursor];
  const privatePractice=event.tier==='T0'&&!manager;
  const visible=m=>!privatePractice||m.a===me?.id||m.b===me?.id;
  function display(m) {
    if (manager) return m;
    const a=ref(m.a), b=ref(m.b);
    if (!visible(m)) return {a,b,status:m.status,private:true,table_no:m.table_no};
    // A pending playoff report includes the scorer's account. Only its state
    // belongs in the public response, not the nested report or the judge.
    const {id,match,table_no,wave_no,stage,round,slot,bronze,skip,status,games,partial}=m;
    return {id,match,table_no,wave_no,stage,round,slot,bronze,skip,status,games,partial,
      a,b,win:ref(m.win),withdrawn_player:ref(m.withdrawn_player),reported:Boolean(m.reported),
      a_delta:published.has(m.a)?m.a_delta:null,b_delta:published.has(m.b)?m.b_delta:null};
  }
  const games=wave.games.map((game,i)=>{
    const current=lookup(results,game.match);
    return display({...game,...current,table_no:i+1});
  });
  const resolved=resolveGroups(sheet,results,config);
  const completeGroups=phase==='ended'||wave.stage!=='group'||(sheet.cursor===sheet.waves.length-1 && ready.action);
  const standings=draw.standings?withRatingDeltas(draw.standings,results):ready.standings;
  const lots=sheet.lots??ready.proposed?.lots??[];
  return {...out,groups:sheet.groups.map(group=>group.map(ref)),wave:sheet.cursor+1,stage:wave.stage,round:wave.round,games,
    rulings:privatePractice?[]:(sheet.rulings||[]).map(({matchId,summary})=>({matchId,summary})),
    action:ready.action,standings:privatePractice?[]:standings?.map(p=>
      manager||published.has(p.id)?p:{...p,id:ref(p.id),delta:null}),
    ranks:!privatePractice&&completeGroups?resolved.ranks.map(group=>group.map(p=>({...p,id:ref(p.id)}))):[],
    lots:lots.map(lot=>({group:lot.group,order:lot.order.map(ref)})),
    withdrawn:sheet.withdrawn.map(ref), byes:sheet.brackets[0]?.filter(m=>!m.b).map(m=>ref(m.a))??[],
    history:results.filter(m=>visible(m)&&(phase==='ended'||m.wave_no<=sheet.cursor)).map(display),upcoming:sheet.waves.slice(sheet.cursor+1).flatMap((w,k)=>
      w.games.filter(m=>!sheet.withdrawn.includes(m.a)&&!sheet.withdrawn.includes(m.b))
        .map(m=>({a:ref(m.a),b:ref(m.b),round:w.round,wave:sheet.cursor+k+2}))),
    extra:sheet.waves.filter(w=>w.stage==='tie').flatMap(w=>w.games.filter(m=>m.win&&visible(m))
      .map(m=>({a:ref(m.a),b:ref(m.b),win:ref(m.win),games:m.games})))};
}

export async function drawApi(ctx) {
  const {path,method,me,transaction,canOrganizeEvent,seasonForTime}=ctx;
  const data=ctx.data??{};
  const route=path.match(/^\/api\/draw\/(\d+)(?:\/(configure|check-in|preview|start|advance|finish|judge))?$/);
  check(route && method===(route[2]?'POST':'GET'),'赛程入口不存在',404);
  const id=Number(route[1]), action=route[2];
  if (action) check(me,'请先登录',401);
  return transaction(async db=>{
    const event=await row(db,'SELECT * FROM events WHERE id=?'+(action?' FOR UPDATE':''),[id]);
    check(event,'赛事不存在',404);
    check(event.format==='singles','仅普通单打可用固定赛程');
    check(!await row(db,'SELECT 1 FROM live_sessions WHERE event_id=?',[id]),'随到随打请使用现场看板');
    const control=await row(db,'SELECT * FROM event_control WHERE event_id=?',[id]);
    const manager=!!me && await canOrganizeEvent(db,me,event.club_id,event.id);
    const draw=await row(db,'SELECT * FROM draw_events WHERE event_id=?',[id])??
      {event_id:id,phase:null,config:null};
    const pendingRuling=Boolean(draw.sheet && await row(db,`SELECT 1 FROM casework w
      JOIN matches m ON m.id=w.object_id WHERE m.event_id=? AND w.kind='correction' AND w.status='pending'
      AND JSON_EXTRACT(w.payload,'$.drawDecision') IS NOT NULL LIMIT 1`,[id]));
    if (action) {
      check(!control?.cancelled_at&&!control?.ended_at&&draw.phase!=='ended','赛事已取消或结束');
      if (action!=='check-in') check(manager,'需要本场赛事管理权限',403);
      check(!pendingRuling,'晋级或赛程更正正在平台复核，暂不能操作赛程或结赛');
    }
    const roster=await rows(db,`SELECT p.id,p.rating,r.club_id,${isPublic('p.id')} published,
        ${publicName('p')} AS name,
        (s.player_id IS NOT NULL) AS checked
      FROM registrations r JOIN players p ON p.id=r.player_id
      LEFT JOIN draw_checkins s ON s.event_id=r.event_id AND s.player_id=r.player_id
      WHERE r.event_id=? AND NOT EXISTS(SELECT 1 FROM event_reconfirm x WHERE x.event_id=r.event_id AND x.player_id=r.player_id)
      ORDER BY r.created_at,r.player_id`,[id]);
    const results=await getResults(db,event,draw);
    if (!action) return view(event,draw,roster,results,manager,me,control,pendingRuling);
    const rev=contextHash(event,draw,roster,results,control);
    if (action==='configure') {
      check(!draw.sheet,'开赛后不能改赛制');
      check(!await row(db,'SELECT 1 FROM matches WHERE event_id=? LIMIT 1',[id]) &&
        !await row(db,'SELECT 1 FROM qp_awards WHERE event_id=? LIMIT 1',[id]),'已有对阵或名次，请沿用原赛事入口');
      const checked=roster.filter(p=>p.checked).length;
      const n=checked>=2?checked:roster.length>=2?roster.length:event.capacity;
      const config=settings(data.config??{},Math.max(2,n));
      if (draw.config) {
        check(data.rev===rev,'名单或规程已更新，请重新核对');
        if (Object.keys(config).some(k=>config[k]!==draw.config[k])) {
          const reason=String(data.reason||(roster.length?'':'首批球员报名前调整')).trim();
          check(reason&&reason.length<=160,'请向参赛球员说明调整原因（不超过 160 字）',400);
          await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'draw-change',?,?)",
            [me.id,id,json({reason,before:draw.config,after:config})]);
          await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
            SELECT player_id,event_id,'赛制已调整',? FROM registrations WHERE event_id=?`,
            [event.title+' · '+reason+'，请核对最新竞赛规程。',id]);
        }
      }
      await db.execute(`INSERT INTO draw_events(event_id,phase,config,seed) VALUES(?,'open',?,?)
        ON DUPLICATE KEY UPDATE config=?`,[id,json(config),randomBytes(16).toString('hex'),json(config)]);
      return {ok:true};
    }
    check(draw.phase,'请主办方先设置赛制');
    if (action==='check-in') {
      check(draw.phase==='open','名单已锁定，不能修改签到');
      const target=Number(data.playerId??me.id);
      check(target===me.id||manager,'只能为自己签到',403);
      check(lookup(roster,target),'请先报名并确认赛事变更');
      if (data.cancel) await db.execute('DELETE FROM draw_checkins WHERE event_id=? AND player_id=?',[id,target]);
      else await db.execute(`INSERT INTO draw_checkins(event_id,player_id,checked_by) VALUES (?,?,?)
        ON DUPLICATE KEY UPDATE checked_by=draw_checkins.checked_by`,[id,target,me.id]);
      return {ok:true};
    }
    if (action==='preview') {
      check(data.rev===undefined||data.rev===rev,'名单、赛制或成绩已变化，请刷新后重新核对');
      check(draw.phase==='open','赛程已生成');
      return {...preview(event,draw,roster,draw.config),rev};
    }
    check(data.rev===rev,'名单、赛制或成绩已变化，请刷新后重新核对');
    if (action==='start') {
      check(draw.phase==='open' && event.deadline<=new Date(),'请在报名截止后锁定赛程');
      check(!await row(db,'SELECT 1 FROM event_reconfirm WHERE event_id=? AND confirm_until>NOW(3)',[id]),'仍有报名待确认，请先处理');
      check(event.starts_at<=new Date() || !await row(db,'SELECT 1 FROM event_change_exits WHERE event_id=? LIMIT 1',[id]),
        '重大变更前报名的球员仍可退出，请开赛后锁定赛程');
      const people=roster.filter(p=>p.checked);
      check(people.length>=2,'至少两人到场签到后才能排赛');
      const config=settings(draw.config,people.length);
      const sheet=makeSheet(people,config,draw.seed);
      if (seasonForTime) {
        const season=await seasonForTime(db,event.starts_at);
        if (season.id!==event.season_id) await db.execute('UPDATE events SET season_id=? WHERE id=?',[season.id,id]);
      }
      await writeWave(db,event,sheet);
      await db.execute("UPDATE draw_events SET phase='playing',started_at=NOW(3),sheet=? WHERE event_id=?",[json(sheet),id]);
      return {ok:true};
    }
    check(draw.phase==='playing','请先锁定赛程');
    if (action==='judge') {
      await adjudicate(db,event,draw,results,data,me,control);
      await db.execute('UPDATE draw_events SET sheet=? WHERE event_id=?',[json(draw.sheet),id]);
      return {ok:true};
    }
    const next=progress(draw,results,event.tier);
    check(next.action,'请先完成本批全部对局并确认比分');
    if (action==='advance') {
      check(next.action!=='finish','已完成所有轮次，请核对成绩后结赛');
      await writeWave(db,event,next.proposed);
      await db.execute('UPDATE draw_events SET sheet=? WHERE event_id=?',[json(next.proposed),id]);
      return {ok:true};
    }
    check(next.action==='finish','还有未排轮次');
    check(event.starts_at<=new Date(),'尚未到开赛时间');
    await postResults(db,event,next.standings);
    await db.execute("UPDATE draw_events SET phase='ended',ended_at=NOW(3),standings=?,sheet=? WHERE event_id=?",
      [json(next.standings),json(next.proposed),id]);
    await db.execute('INSERT INTO event_control(event_id,ended_at) VALUES(?,NOW(3)) ON DUPLICATE KEY UPDATE ended_at=NOW(3)',[id]);
    await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
      SELECT player_id,event_id,'比赛已结束',? FROM draw_checkins WHERE event_id=?`,[event.title+' · 请在赛程页查看成绩单',id]);
    return {ok:true};
  });
}
