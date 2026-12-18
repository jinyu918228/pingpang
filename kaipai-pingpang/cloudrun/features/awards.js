import { eventTiers,qpPlacements } from '../rules.js';
import { numberOf,publicName,visible } from './public.js';
import { eventPlayer,eventAlias } from './event-identity.js';

// Bind the editing screen and the review to the same results and placements.
async function version(db,id,rows,digest){
  const old=await rows(db,'SELECT player_id,placement,points FROM qp_awards WHERE event_id=? ORDER BY player_id',[id]);
  const matches=await rows(db,'SELECT id,status,games FROM matches WHERE event_id=? ORDER BY id',[id]);
  // An empty sheet after withdrawal must not validate an old first-publication form.
  const [withdrawal]=await rows(db,"SELECT id FROM operations WHERE action='withdraw-qp' AND target=? ORDER BY id DESC LIMIT 1",[id]);
  return {version:digest(JSON.stringify(withdrawal?[old,matches,withdrawal.id]:[old,matches])),
    published:old.length>0 || Boolean(withdrawal)};
}

export async function awardSheet(ctx,id){
  const {row,rows,me,fail,canOrganizeEvent,digest}=ctx;
  return ctx.transaction(async db=>{
    const event=await row(db,`SELECT e.*,COALESCE(c.ended_at,l.ended_at) ended,c.cancelled_at,
      EXISTS(SELECT 1 FROM draw_events WHERE event_id=e.id) fixed,
      EXISTS(SELECT 1 FROM team_settings WHERE event_id=e.id) by_team
      FROM events e LEFT JOIN event_control c ON e.id=c.event_id LEFT JOIN live_sessions l ON e.id=l.event_id
      WHERE e.id=? FOR SHARE`,[id]);
    if(!event||!await canOrganizeEvent(db,me,event.club_id,id))fail(403,'仅赛事管理员可操作');
    if(!event.ended||event.cancelled_at||event.fixed||event.by_team||event.tier==='T0')fail(409,'本场不能手动登记名次，请先核对赛制及结赛状态');
    const people=await rows(db,`SELECT p.id,${publicName('p')} nickname,${visible('p.id')} published,q.placement,q.points,
      EXISTS(SELECT 1 FROM matches m WHERE m.event_id=r.event_id AND m.status='confirmed' AND p.id IN(m.a,m.b)) eligible
      FROM (SELECT player_id FROM registrations WHERE event_id=? UNION SELECT player_id FROM qp_awards WHERE event_id=?) ids
      JOIN players p ON p.id=ids.player_id
      LEFT JOIN registrations r ON r.player_id=p.id AND r.event_id=?
      LEFT JOIN qp_awards q ON q.event_id=? AND q.player_id=p.id
      HAVING eligible OR q.placement IS NOT NULL ORDER BY p.id`,[id,id,id,id]);
    const points=eventTiers[event.tier].qp;
    return {title:event.title,...await version(db,id,rows,digest),
      people:people.map(player=>{
        const p=eventPlayer(id,player,true);
        return {...p,number:p.alias?'':numberOf(p.id),withdrawOnly:!p.eligible,
          priorLabel:qpPlacements.find(o=>o.code===p.placement)?.label};
      }),
      options:qpPlacements.filter(p=>Object.hasOwn(points,p.code)).map(p=>({...p,points:points[p.code]}))};
  });
}

export async function authorizeAwards(db,ctx){
  const {event,live,prior,changes,data,actor,approved,fail,clean,rows,row,digest}=ctx;
  const id=event.id;
  if(!live?.ended_at&&!await row(db,'SELECT 1 FROM event_control WHERE event_id=? AND ended_at IS NOT NULL AND cancelled_at IS NULL',[id]))
    fail(409,'请先整场结赛，核对所有轮次再发分');
  const existing=new Map(prior.map(p=>[p.player_id,p.placement]));
  const edited=[...changes].filter(([player,place])=>existing.get(player)!==place);
  if(!edited.length)return {ok:true,unchanged:true};
  const {version:current,published}=await version(db,id,rows,digest);
  if((published||approved||data.version)&&data.version!==current)fail(409,'成绩已变化，请刷新并重新核对');
  const awards=edited.map(([player_id,placement])=>({player_id,placement,before:existing.get(player_id)||null}));
  if(!approved){
    if(await row(db,"SELECT 1 FROM casework WHERE kind='award' AND object_id=? AND status='pending'",[id]))fail(409,'本场已有名次申请，待平台处理');
    if(published||changes.has(actor)){
      const reason=clean(data.reason,'名次复核说明',500);
      const [work]=await db.execute(`INSERT INTO casework(kind,author,object_id,detail,payload)
        VALUES ('award',?,?,?,?)`,[actor,id,reason,JSON.stringify({version:current,awards})]);
      return {ok:true,review:true,id:work.insertId,message:'名次已提交平台复核'};
    }
  }
  const action=awards.some(p=>p.placement==='withdraw')?'withdraw-qp':'award-qp';
  await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
    [actor,action,id,JSON.stringify({awards,approved})]);
}

export async function awardCases({rows,pool,isPlatformAdmin,me}){
  const admin=isPlatformAdmin(me);
  const list=await rows(pool,`SELECT w.*,e.id event_id,e.title FROM casework w JOIN events e ON e.id=w.object_id
    WHERE w.kind='award' AND (w.author=? OR ?)`,[me.id,admin]);
  // A player can withdraw consent while their placement is awaiting review.
  const ids=[...new Set(list.flatMap(w=>w.payload.awards.map(p=>p.player_id)))];
  const published=new Set(ids.length?(await rows(pool,`SELECT p.id FROM players p
    WHERE p.id IN (${ids.map(()=>'?').join(',')}) AND ${visible('p.id')}`,ids)).map(p=>p.id):[]);
  const name=code=>code==='withdraw'?'撤销名次及本场赛季分':qpPlacements.find(x=>x.code===code)?.label||'无';
  return list.map(({payload,...w})=>({...w,canAct:admin&&w.author!==me.id&&w.status==='pending'&&!payload.awards.some(p=>p.player_id===me.id),
    changes:payload.awards.map(p=>{
      const number=published.has(p.player_id)?numberOf(p.player_id):eventAlias(w.event_id,p.player_id);
      return number+' '+name(p.before)+' → '+name(p.placement);
    }).join('、')}));
}

export async function reviewAwards(ctx,id,action,data){
  const {row,me,fail,clean,isPlatformAdmin,transaction,awardSeasonPoints}=ctx;
  if(!isPlatformAdmin(me))fail(403,'仅平台可以复核名次');
  return transaction(async db=>{
    const w=await row(db,"SELECT * FROM casework WHERE kind='award' AND id=? FOR UPDATE",[id]);
    if(!w||w.status!=='pending')fail(409,'申请已处理或不存在');
    if(w.author===me.id||w.payload.awards.some(p=>p.player_id===me.id))fail(403,'请另一位无利益冲突的平台管理员处理');
    const ok=action==='approve',reply=clean(data.reply,'审核说明',500);
    if(ok){
      const event=await row(db,'SELECT * FROM events WHERE id=? FOR UPDATE',[w.object_id]);
      const live=await row(db,'SELECT * FROM live_sessions WHERE event_id=?',[w.object_id]);
      await awardSeasonPoints(db,event,live,w.payload,me.id,true);
    }
    await db.execute('UPDATE casework SET status=?,handler=?,reply=?,handled_at=NOW(3) WHERE id=?',[ok?'approved':'rejected',me.id,reply,id]);
    await db.execute('INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,?,?)',
      [w.author,w.object_id,ok?'名次复核通过':'名次申请已退回',reply]);
    return {ok:true};
  });
}
