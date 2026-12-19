import { winner } from '../rules.js';
import { validatePartial } from './team.js';
import {eventAlias,anonymousName} from './event-identity.js';
import { numberOf, publicName, visible } from './public.js';
import {caseText,evidenceExpired} from './retention.js';
export { numberOf };

const list = async (db,sql,args=[]) => (await db.execute(sql,args))[0];
const one = async (...args) => (await list(...args))[0];
const notify = (db,id,event,title,detail) => db.execute('INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,?,?)',[id,event,title,detail.slice(0,500)]);
export function playerNo(raw,fail) {
  const id = Number(String(raw).trim().toUpperCase().replace(/^QT-/,''));
  if (!Number.isSafeInteger(id) || id<=0 || numberOf(id)!==String(raw).trim().toUpperCase()) fail(400,'请填写完整球员编号，如 QT-00000001');
  return id;
}
// Batch the read model for the whole schedule. Writes recheck one locked event.
export async function scoreContexts(db,eventId,me,ctx) {
  const result=new Map();
  const ids=Array.isArray(eventId)?eventId:eventId?[eventId]:[];
  const where=column=>ids.length?column+' IN ('+ids.map(()=>'?').join(',')+')':'1';
  const [controls,staff,managers,city]=await Promise.all([
    list(db,`SELECT e.id,e.club_id,c.mode,c.double_check,c.cancelled_at,(e.starts_at>NOW(3) AND l.opened_at IS NULL) early,
      COALESCE(c.ended_at,l.ended_at) ended_at FROM events e LEFT JOIN event_control c ON c.event_id=e.id
      LEFT JOIN live_sessions l ON l.event_id=e.id WHERE ${where('e.id')}`,ids),
    me?list(db,`SELECT o.* FROM officials o JOIN players p ON p.id=o.player_id
      WHERE ${where('event_id')} AND p.review_status='approved'`,ids):[],
    me?list(db,`SELECT c.id club_id,c.owner_id player_id FROM clubs c JOIN players p ON p.id=c.owner_id WHERE p.review_status='approved'
      UNION SELECT a.club_id,a.player_id FROM club_admins a JOIN players p ON p.id=a.player_id WHERE p.review_status='approved'`):[],
    me?list(db,`SELECT e.id,g.player_id FROM events e JOIN clubs c ON e.club_id=c.id
      LEFT JOIN event_host_history h ON h.event_id=e.id
      JOIN city_grants g ON g.city=COALESCE(h.city,c.city) AND g.province=COALESCE(h.province,c.province)
      JOIN players p ON p.id=g.player_id AND p.review_status='approved'
      WHERE g.expires_at>NOW(3) AND ${where('e.id')}`,ids):[]
  ]);
  const byClub=new Map();
  for(const a of managers) {
    if(!byClub.has(a.club_id))byClub.set(a.club_id,[]);
    byClub.get(a.club_id).push(a.player_id);
  }
  const byEvent=new Map();
  for(const a of city){
    if(!byEvent.has(a.id))byEvent.set(a.id,[]);
    byEvent.get(a.id).push(a.player_id);
  }
  for(const c of controls){
    const ids=[...new Set([...(byClub.get(c.club_id)||[]),...(byEvent.get(c.id)||[])])];
    result.set(c.id,{...c,me,staff:[],manager:ctx.isPlatformAdmin(me)||ids.includes(me?.id),managers:ids});
  }
  for(const o of staff) result.get(o.event_id)?.staff.push(o);
  return result;
}

export async function scoreContext(db, eventId, clubId, me, ctx, write=false) {
  const control = await one(db,`SELECT c.mode,c.double_check,c.cancelled_at,(e.starts_at>NOW(3) AND l.opened_at IS NULL) early,COALESCE(c.ended_at,l.ended_at) ended_at
    FROM events e LEFT JOIN event_control c ON c.event_id=e.id LEFT JOIN live_sessions l ON l.event_id=e.id WHERE e.id=?`,[eventId]);
  const staff=await list(db,`SELECT player_id,duty,scope,target FROM officials o JOIN players p ON p.id=o.player_id
    WHERE event_id=? AND p.review_status='approved'`,[eventId]);
  const managers=clubId?(await list(db,`SELECT c.owner_id id FROM clubs c JOIN players p ON p.id=c.owner_id WHERE c.id=? AND p.review_status='approved'
    UNION SELECT a.player_id FROM club_admins a JOIN players p ON p.id=a.player_id WHERE a.club_id=? AND p.review_status='approved'
    UNION SELECT g.player_id FROM clubs c LEFT JOIN event_host_history h ON h.event_id=?
      JOIN city_grants g ON g.city=COALESCE(h.city,c.city) AND g.province=COALESCE(h.province,c.province)
      JOIN players p ON p.id=g.player_id AND p.review_status='approved'
     WHERE c.id=? AND g.expires_at>NOW(3)`,[clubId,clubId,eventId,clubId])).map(p=>p.id):[];
  const manager=write ? await ctx.canOrganizeEvent(db,me,clubId,eventId) : ctx.isPlatformAdmin(me)||managers.includes(me?.id);
  return {...control,staff,managers,manager,me};
}

export function scoreRights(m,c) {
  const id=c.me?.id;
  if (!id || c.cancelled_at || m.status==='void') return [];
  const mine=m.a===id || m.b===id;
  if (m.status==='confirmed') return c.manager && !mine ? ['correct'] : [];
  if (c.ended_at || c.early) return [];
  const scoped=c.staff.filter(o=>o.scope==='event'||(o.scope==='table'?m.table_no===o.target:m.id===o.target));
  const scorer=c.manager||scoped.some(o=>o.player_id===id&&o.duty==='score');
  const allowed=pid=>pid!==m.a && pid!==m.b && (!c.double_check||m.reporter!==pid);
  if (m.status==='scheduled') {
    if (c.mode==='players' && c.double_check && mine) return [];
    return scorer?['report']:[];
  }
  if (m.status!=='reported') return [];
  let confirm=false;
  if (c.mode==='players') confirm=mine && !(m.a===id?m.a_ok:m.b_ok);
  else if (c.mode==='direct' && !c.double_check && m.reporter===id && !mine) confirm=scorer;
  else {
    const admins=c.managers.filter(allowed);
    const referees=scoped.filter(o=>o.duty==='ref' && allowed(o.player_id));
    confirm=c.manager && allowed(id);
    if (!admins.length && !confirm) {
      if (referees.length) confirm=referees.some(o=>o.player_id===id);
      else confirm=mine && !c.manager && (c.managers.includes(m.a)||c.managers.includes(m.b)||m.reporter===(id===m.a?m.b:m.a));
    }
  }
  if (c.double_check && id===m.reporter) confirm=false;
  const actions=confirm?['confirm']:[];
  if (confirm||c.manager||mine||scorer&&m.reporter===id) actions.push('return-score');
  return actions;
}

// Manual singles never manufacture a finished score from an absence or injury.
// Fixed draws, live tables and team rubbers have their own completion paths.
export function manualExitActions(m,c) {
  if (!c.manager || c.early || c.cancelled_at || c.ended_at || [m.a,m.b].includes(c.me?.id) ||
      m.event_format!=='singles' || m.team_match_id || m.draw_id || m.live_id) return [];
  if (m.status==='scheduled') return ['manual-exit'];
  if (m.status!=='disputed' || m.dispute!=='manual-exit') return [];
  return m.reporter===c.me.id ? ['return-exit'] : ['approve-exit','return-exit'];
}

export async function applyManualExit(db,ctx,event,m,action,data) {
  const {me,integer,clean,fail}=ctx;
  const c=await scoreContext(db,event.id,event.club_id,me,ctx,true);
  if (!c.manager || [m.a,m.b].includes(me.id)) fail(403,'请未参加本场对局的赛事管理员操作');
  const info=await one(db,`SELECT COALESCE(s.revision,0) revision,d.match_id draw_id,l.match_id live_id
    FROM matches m LEFT JOIN score_state s ON s.match_id=m.id
    LEFT JOIN draw_matches d ON d.match_id=m.id LEFT JOIN live_tables l ON l.match_id=m.id WHERE m.id=?`,[m.id]);
  if (info.revision!==data.expected ||
      !manualExitActions({...m,...info,event_format:event.format},c).includes(action))
    fail(409,'对阵状态或权限已变化，请刷新后核对');
  const pending=action==='manual-exit' && c.double_check;
  const returned=action==='return-exit';
  let detail={revision:info.revision};
  if (action==='manual-exit') {
    const player=integer(data.player,'退出方');
    if (![m.a,m.b].includes(player)) fail(400,'请选择本场退出方');
    const partial=data.partial ?? [];
    validatePartial(data.kind,partial,event.best_of);
    detail={...detail,player,kind:data.kind,partial,reason:clean(data.reason,'裁定原因',150)};
  } else if (returned) detail.reason=clean(data.reason,'退回原因',150);
  await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
    [me.id,action,m.id,JSON.stringify(detail)]);
  await db.execute('UPDATE matches SET status=?,dispute=?,reporter=? WHERE id=?',
    [returned?'scheduled':pending?'disputed':'void',returned?null:'manual-exit',returned?null:m.reporter??me.id,m.id]);
  await db.execute(`INSERT INTO score_state(match_id,revision) VALUES(?,1)
    ON DUPLICATE KEY UPDATE revision=revision+1,a_ok=0,b_ok=0`,[m.id]);
  if (returned) await notify(db,m.reporter,event.id,'弃权或伤退已退回',event.title+' · 第 '+m.id+' 场，请核对后重新处理');
  else if (!pending) for (const player of [m.a,m.b])
    await notify(db,player,event.id,'手动排赛裁定',event.title+' · 第 '+m.id+' 场因弃权或伤退结束，不计个人胜负和水平分。');
  return {ok:true,message:pending?'待另一位管理员复核':returned?'已退回':'裁定已生效'};
}

export async function applyScore(db,ctx,event,m,action,data) {
  const {me,fail,checkGames}=ctx;
  const c=await scoreContext(db,event.id,event.club_id,me,ctx,true);
  if(await one(db,`SELECT 1 FROM casework w JOIN matches prior ON prior.id=w.object_id
    WHERE prior.event_id=? AND w.kind='correction' AND w.status='pending'
      AND w.payload->>'$.drawDecision' IS NOT NULL LIMIT 1`,[event.id]))
    fail(409,'晋级改判正在审核，请等待裁定后再录入成绩');
  if (c.cancelled_at || (c.ended_at && action!=='correct')) fail(409,'赛事已结束或取消');
  if(c.early && action!=='correct') fail(409,'尚未开赛，请在开赛后记分');
  const expectedStatus={report:'scheduled',confirm:'reported','return-score':'reported',correct:'confirmed'};
  if (m.status!==expectedStatus[action]) fail(409,'比赛状态已变化，请刷新');
  await db.execute('INSERT IGNORE INTO score_state(match_id) VALUES (?)',[m.id]);
  Object.assign(m,await one(db,`SELECT s.*,COALESCE(lt.table_no,d.table_no) table_no FROM score_state s
    LEFT JOIN live_tables lt ON lt.match_id=s.match_id LEFT JOIN draw_matches d ON d.match_id=s.match_id
    WHERE s.match_id=? FOR UPDATE`,[m.id]));
  if(!scoreRights(m,c).includes(action)) fail(403,'无权操作此比分，请由其他有权限的人员核对');
  if ((data.expected!=null && data.expected!==m.revision) || (data.expected==null && m.revision>1))
    fail(409,'比分已变化，请刷新后重新核对');
  const log=async()=>db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
    [me.id,action,m.id,JSON.stringify({revision:m.revision,games:data.games||m.games})]);
  await log();
  if (action==='correct') {
    checkGames(data.games,event.best_of);
    const reason=ctx.clean(data.reason,'更正原因',500);
    const ranked=c.ended_at||await one(db,'SELECT 1 FROM qp_awards WHERE event_id=? LIMIT 1',[event.id])||
      (m.team_match_id && await one(db,'SELECT 1 FROM team_resumptions WHERE event_id=?',[event.id]));
    const changed=winner(m.games,event.best_of)!==winner(data.games,event.best_of);
    let review=ranked&&changed;
    const impact={};
    const before=await one(db,'SELECT sheet IS NOT NULL hasSheet,standings FROM draw_events WHERE event_id=?',[event.id]);
    if (before?.hasSheet) {
        await db.query('SAVEPOINT assess_score');
        try {
          await db.execute('UPDATE matches SET games=? WHERE id=?',[JSON.stringify(data.games),m.id]);
          await ctx.refreshDrawResults(db,event.id);
          const after=await one(db,'SELECT standings FROM draw_events WHERE event_id=?',[event.id]);
          const places=t=>JSON.stringify(t.map(r=>[r.id,r.player_id,r.rank,r.placement]));
          if(before.standings) review=review||places(before.standings)!==places(after.standings||[]);
        } catch(e) {
          if(!e.drawDecision) throw e;
          review=true;
          Object.assign(impact,{drawDecision:e.drawDecision,drawImpact:e.drawImpact,drawDigest:e.drawDigest});
        }
        await db.query('ROLLBACK TO SAVEPOINT assess_score');
    }
    if(review) {
      if(!before&&event.format==='singles'&&event.tier!=='T0'&&changed){
        impact.awardImpact='批准后，两人仅一场有效对局且冠亚军已发齐的，按新胜负更新名次和赛季分。其他手动单打撤回对局双方已发名次和赛季分，由主办方重新核对。旧名次申请将退回。';
      }
      if (await one(db,"SELECT 1 FROM casework WHERE kind='correction' AND object_id=? AND status='pending'",[m.id])) fail(409,'更正已在审核中');
      await db.execute("INSERT INTO casework(author,kind,object_id,detail,payload) VALUES (?,'correction',?,?,?)",
        [me.id,m.id,reason,JSON.stringify({revision:m.revision,old:m.games,games:data.games,...impact})]);
      return {ok:true,review:true,message:'已提交平台审核，原成绩保留'};
    }
    await ctx.applyCorrection(db,event,m,data.games,reason,me.id);
    return {ok:true};
  }
  if (action==='report'||action==='return-score') {
    const reporting=action==='report';
    await db.execute('UPDATE matches SET status=?,games=?,reporter=? WHERE id=?',
      [reporting?'reported':'scheduled',reporting?checkGames(data.games,event.best_of):null,reporting?me.id:null,m.id]);
    await db.execute('UPDATE score_state SET revision=revision+1,a_ok=0,b_ok=0 WHERE match_id=?',[m.id]);
    if (!reporting && m.reporter) await notify(db,m.reporter,event.id,'比分退回重录',event.title+' · 第 '+m.id+' 场，请重新核对');
    if(reporting && c.mode==='players') for(const id of [m.a,m.b]) await notify(db,id,event.id,'请确认比分',event.title+' · 第 '+m.id+' 场');
    return {ok:true};
  }
  if (c.mode==='players') {
    await db.execute('UPDATE score_state SET '+(m.a===me.id?'a_ok':'b_ok')+'=1 WHERE match_id=?',[m.id]);
    if (!(m.a===me.id?m.b_ok:m.a_ok)) return {ok:true,waiting:true,message:'已确认，等待对手核对'};
  }
  await db.execute('UPDATE score_state SET confirmed_by=? WHERE match_id=?',[me.id,m.id]);
  return {settle:true};
}

export async function officialApi(ctx) {
  const {me,method,path,transaction,row,rows,integer,clean,data,fail,isPlatformAdmin,canOrganizeEvent,pool}=ctx;
  if (!me) fail(401,'请先登录');
  const admin=isPlatformAdmin(me);
  const clubActor=me.review_status==='approved'?me.id:null;
  if(path==='/api/official/cases' && method==='GET') {
    const result=await rows(pool,`SELECT w.id,w.kind,w.author,w.handler,w.object_id,${caseText},w.status,w.created_at,w.handled_at,
       IF(${evidenceExpired},NULL,JSON_REMOVE(w.payload,'$.proof')) payload,
       (NOT ${evidenceExpired} AND COALESCE(LENGTH(w.payload->>'$.proof'),0)>0) hasProof,
       m.a,m.b,e.club_id,e.id event_id,e.title,${visible('a.id')} a_public,${visible('b.id')} b_public,
       ${publicName('a')} an,${publicName('b')} bn,
       w.created_at<=NOW(3)-INTERVAL 48 HOUR overdue
       FROM casework w JOIN matches m ON m.id=w.object_id JOIN events e ON e.id=m.event_id
       JOIN players a ON m.a=a.id JOIN players b ON m.b=b.id
       WHERE (w.kind='correction' AND (w.author=? OR ?))
          OR (w.kind='appeal' AND (w.author=? OR
            (? NOT IN (m.a,m.b) AND (? OR e.club_id IN
              (SELECT id FROM clubs WHERE owner_id=? UNION SELECT club_id FROM club_admins WHERE player_id=?)))))
       ORDER BY w.id DESC`,[me.id,admin,me.id,me.id,admin,clubActor,clubActor]);
    return result.map(w=>{
      const mine=w.author===me.id;
      const firstReviewer=w.kind==='appeal' && w.status==='escalated' && w.handler===me.id;
      delete w.handler;
      // A stable author ID would identify an otherwise anonymous participant.
      if(w.kind==='appeal')delete w.author;
      // Older clients unconditionally render both score arrays, even for erased tickets.
      if(w.kind==='correction' && !w.payload) w.payload={old:[],games:[]};
      const canAct=!mine && !firstReviewer && ![w.a,w.b].includes(me.id) &&
        ((w.kind==='appeal' && w.status==='pending') || (admin && (w.status==='escalated'||w.kind==='correction'&&w.status==='pending')));
      for(const side of ['a','b']){
        if(!w[side+'_public']){
          w[side]=eventAlias(w.event_id,w[side]);
          w[side+'n']=anonymousName(w[side]);
        }
        delete w[side+'_public'];
      }
      return {...w,mine,canAct,canEscalate:mine&&w.kind==='appeal'&&(w.status==='answered'||w.status==='pending'&&w.overdue)};
    });
  }
  const [, , ,raw,action]=path.split('/');
  const id=integer(raw);
  if (method==='GET') {
    if(action==='evidence'){
      const w=await row(pool,`SELECT w.payload->>'$.proof' proof FROM casework w JOIN matches m ON m.id=w.object_id
        JOIN events e ON e.id=m.event_id JOIN clubs c ON c.id=e.club_id
        WHERE w.id=? AND w.kind='appeal' AND NOT ${evidenceExpired} AND (w.author=? OR
        (? NOT IN (m.a,m.b) AND (? OR c.owner_id=? OR EXISTS
          (SELECT 1 FROM club_admins a WHERE a.player_id=? AND a.club_id=c.id))))`,[id,me.id,me.id,admin,clubActor,clubActor]);
      if(!w?.proof)fail(403,'无权查看材料或未附证明');
      return {files:[w.proof]};
    }
    const event=await row(pool,'SELECT id,title,club_id FROM events WHERE id=?',[id]);
    if(!event||!await canOrganizeEvent(pool,me,event.club_id,event.id)) fail(403,'仅赛事管理员可操作');
    const c=await scoreContext(pool,id,event.club_id,me,ctx);
    const staff=await rows(pool,`SELECT o.*,${publicName('p')} nickname FROM officials o JOIN players p ON p.id=o.player_id WHERE event_id=?`,[id]);
    return {title:event.title,mode:c.mode||'admin',double_check:!!c.double_check,ended:!!(c.ended_at||c.cancelled_at),
      staff:staff.map(o=>({...o,number:numberOf(o.player_id)}))};
  }
  return transaction(async db=>{
    if (action==='appeal') {
      const match=await row(db,`SELECT m.*,COALESCE(c.ended_at,l.ended_at) ended_at FROM matches m
        LEFT JOIN event_control c ON c.event_id=m.event_id LEFT JOIN live_sessions l ON l.event_id=m.event_id
        WHERE m.id=? AND m.status='confirmed' AND ? IN (a,b) FOR UPDATE`,[id,me.id]);
      if(!match?.ended_at || Date.now()-new Date(match.ended_at).getTime()>72*3600000) fail(409,'限本人在结赛后 72 小时内申诉');
      if(await row(db,"SELECT 1 FROM casework WHERE author=? AND kind='appeal' AND object_id=?",[me.id,id])) fail(409,'请查看原申诉进度');
      const proof=data.proof?clean(data.proof,'证明',530000):'';
      if(proof && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(proof)) fail(400,'证明图片格式错误');
      await db.execute("INSERT INTO casework(author,kind,object_id,detail,payload) VALUES (?,'appeal',?,?,?)",
        [me.id,id,clean(data.detail,'申诉原因',500),JSON.stringify({proof})]);
      return {ok:true};
    }
    if(['answer','escalate','approve','reject'].includes(action)) {
      if (action==='approve') await row(db,'SELECT * FROM rating_state WHERE id=1 FOR UPDATE');
      const w=await row(db,"SELECT *,created_at<=NOW(3)-INTERVAL 48 HOUR overdue FROM casework WHERE id=? AND kind IN ('appeal','correction') FOR UPDATE",[id]);
      if(!w) fail(404,'记录不存在');
      const event=await row(db,'SELECT * FROM events WHERE id=(SELECT event_id FROM matches WHERE id=?) FOR UPDATE',[w.object_id]);
      const m=await row(db,'SELECT * FROM matches WHERE id=? FOR UPDATE',[w.object_id]);
      if (action==='escalate') {
        if(w.author!==me.id||w.kind!=='appeal'||!(w.status==='answered'||w.status==='pending'&&w.overdue)) fail(409,'尚未满足升级条件');
        await db.execute("UPDATE casework SET status='escalated' WHERE id=?",[id]);
        return {ok:true};
      }
      if ([m.a,m.b,w.author].includes(me.id)) fail(403,'请由无利益冲突的人员处理');
      let status;
      if (w.kind==='appeal') {
        if(action!=='answer'||!(w.status==='pending'&&await canOrganizeEvent(db,me,event.club_id,event.id)||w.status==='escalated'&&admin)) fail(403,'不能处理该申诉');
        if(w.status==='escalated' && w.handler===me.id)fail(403,'初审人不能终审，请交由另一位平台管理员');
        status=w.status==='pending'?'answered':'closed';
        if(status==='closed' && w.reply) {
          await db.execute("UPDATE casework SET payload=JSON_SET(COALESCE(payload,JSON_OBJECT()),'$.firstReply',reply) WHERE id=?",[id]);
        }
      } else {
        if(!admin||w.status!=='pending'||!['approve','reject'].includes(action)) fail(403,'请由另一位平台管理员审核');
        if(action==='approve') {
          const state=await row(db,'SELECT revision FROM score_state WHERE match_id=?',[m.id]);
          if(state.revision!==w.payload.revision || JSON.stringify(m.games)!==JSON.stringify(w.payload.old)) fail(409,'比分已改变，需退回后重新申请');
          if(w.payload.drawDecision && data.drawDecision!==w.payload.drawDecision)fail(409,'请明确确认对后续赛程的处理');
          const decision=w.payload.drawDecision?{action:data.drawDecision,digest:w.payload.drawDigest,
            actor:me.id,caseId:id,matchId:m.id,reason:clean(data.reply,'处理说明',500)}:undefined;
          const awardMessage=await ctx.applyCorrection(db,event,m,w.payload.games,w.detail,me.id,decision);
          if(awardMessage)await notify(db,w.author,event.id,'改判后名次处理',event.title+' · '+awardMessage);
        }
        status=action==='approve'?'approved':'rejected';
      }
      const reply=clean(data.reply,'处理说明',500);
      await db.execute('UPDATE casework SET status=?,reply=?,handler=?,handled_at=NOW(3) WHERE id=?',[status,reply,me.id,id]);
      const appeal=w.kind==='appeal';
      await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
        [me.id,action,id,JSON.stringify(appeal?{kind:w.kind,status}:{reply})]);
      await notify(db,w.author,event.id,'成绩工单更新',appeal?'请在成绩申诉记录中查看处理意见。':reply);
      return {ok:true};
    }
    const event=await row(db,'SELECT * FROM events WHERE id=? FOR UPDATE',[id]);
    if(!event||!await canOrganizeEvent(db,me,event.club_id,event.id)) fail(403,'仅赛事管理员可操作');
    const c=await scoreContext(db,id,event.club_id,me,ctx);
    if(c.ended_at||c.cancelled_at) fail(409,'本场授权已失效');
    if(['grant','mode'].includes(action) && await row(db,'SELECT 1 FROM clubs WHERE id=? AND suspended_until>NOW(3) FOR SHARE',[event.club_id])) fail(409,'停赛期间不能扩大授权');
    if(action==='grant'){
      const player=playerNo(data.number,fail);
      if(!await row(db,"SELECT 1 FROM players WHERE id=? AND review_status='approved' FOR SHARE",[player])) fail(404,'未找到已登记的球员');
      if(!['score','ref'].includes(data.duty)||!['event','match','table'].includes(data.scope)) fail(400,'请选择岗位和范围');
      const target=data.scope==='event'?0:integer(data.target);
      if(data.scope==='match'&&!await row(db,"SELECT 1 FROM matches WHERE id=? AND event_id=? AND status IN ('scheduled','reported')",[target,id])) fail(409,'请核对本场对局编号');
      await db.execute('INSERT INTO officials(event_id,player_id,duty,scope,target,granted_by) VALUES (?,?,?,?,?,?)',[id,player,data.duty,data.scope,target,me.id]);
      await notify(db,player,id,'现场分工',event.title+' · '+(data.duty==='score'?'记分员':'临时裁判'));
    } else if (action==='revoke') {
      await db.execute('DELETE FROM officials WHERE event_id=? AND id=?',[id,integer(data.staffId)]);
    } else if (action==='mode') {
      if(!['admin','direct','players'].includes(data.mode)||typeof data.double_check!=='boolean'||data.mode==='direct'&&data.double_check) fail(400,'请核对确认方式和双人复核');
      if(await row(db,"SELECT 1 FROM matches WHERE event_id=? AND status IN ('reported','confirmed','disputed')",[id])) fail(409,'已有比分或待复核裁定，不能修改确认方式');
      await db.execute('INSERT IGNORE INTO event_control(event_id) VALUES (?)',[id]);
      await db.execute('UPDATE event_control SET mode=?,double_check=? WHERE event_id=?',[data.mode,data.double_check,id]);
    } else fail(404,'操作不存在');
    await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',[me.id,'official-'+action,id,JSON.stringify(data)]);
    return {ok:true};
  });
}
