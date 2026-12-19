import {cleanPublicImage} from './public-image.js';
import {eventPlayer} from './event-identity.js';
import { eventTiers } from '../rules.js';
import { publicName,photoRef,visible } from './public.js';
import { playerNo,numberOf } from './official.js';
import {settleTeamDeadline,teamResultSql} from './team.js';
import {createHash} from 'node:crypto';

const local = when => new Date(+when + 8 * 3600000).toISOString().slice(0,16).replace('T',' ');
const day = when => Math.floor((+when + 8 * 3600000) / 86400000);
const clock = (value, fail) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(400,'请核对日期与时间');
  return new Date(value);
};
const display = e => [local(e.starts_at), e.city, e.venue, e.fee_yuan+'元', '截止 '+local(e.deadline)].join(' · ');
const dutyTitle={publisher:'发布人',lead:'当班负责人',backup:'替班人',desk:'前台核对'};

export function eventFee(value,fail,previous){
  const fee=Number(value);
  // Legacy events may retain an old price when only the schedule is edited.
  if(!['number','string'].includes(typeof value) || !String(value).trim() ||
      !Number.isSafeInteger(fee) || fee<0 || (fee>2000 && fee!==previous))
    fail(400,'赛务费须为 0 至 2000 元的整数');
  return fee;
}

export async function publication(db,actor,data,fail) {
  const key=data.publish_key;
  if (key==null) return null;
  if (typeof key!=='string' || !/^[a-zA-Z0-9_-]{12,72}$/.test(key)) fail(400,'发布标识无效，请重新创建');
  const digest=createHash('sha256').update(JSON.stringify(data,Object.keys(data).sort())).digest('hex');
  await db.execute(`INSERT INTO event_publications(actor,request_key,fingerprint) VALUES(?,?,?)
    ON DUPLICATE KEY UPDATE actor=actor`,[actor,key,digest]);
  const [[existing]]=await db.execute('SELECT event_id,fingerprint FROM event_publications WHERE actor=? AND request_key=? FOR UPDATE',[actor,key]);
  if (existing.fingerprint!==digest) fail(409,'该次发布已成功，请返回赛事页调整原场次');
  return existing.event_id;
}

export async function recordPublisher(db,id,actor,key) {
  if (key) await db.execute('UPDATE event_publications SET event_id=? WHERE actor=? AND request_key=?',[id,actor,key]);
  await db.execute("INSERT INTO event_duty(event_id,duty,player_id) VALUES (?,'publisher',?),(?,'lead',?)",[id,actor,id,actor]);
}

async function deskAccess(ctx,db,e) {
  if(!ctx.me || ctx.me.review_status!=='approved') return false;
  return Boolean(await ctx.row(db,`SELECT 1 FROM event_duty d JOIN events e ON e.id=d.event_id
      LEFT JOIN event_control c ON c.event_id=d.event_id LEFT JOIN live_sessions l ON l.event_id=d.event_id
      LEFT JOIN draw_events de ON de.event_id=d.event_id
      WHERE d.event_id=? AND d.player_id=? AND d.duty='desk' AND c.cancelled_at IS NULL
      AND COALESCE(c.ended_at,l.ended_at,de.ended_at) IS NULL AND e.starts_at>NOW(3)-INTERVAL 24 HOUR`,
      [e.id,ctx.me.id]));
}

export async function saveAccess(db,eventId,data,fail) {
  if(data.format!=='team') {
    const minutes=data.drawMode==='live'?0:Number(data.offer_minutes ?? 120);
    if (![0,30,60,120,360].includes(minutes)) fail(400,'请选择个人候补确认时限');
    await db.execute('INSERT INTO event_wait_rules(event_id,offer_minutes) VALUES (?,?)',[eventId,minutes]);
  }
  const scope=data.scope || 'public';
  if (scope==='public') return;
  if (!['members','invited'].includes(scope) || data.format==='team') fail(400,'请选择单打报名范围');
  await db.execute('INSERT INTO event_access(event_id,scope) VALUES (?,?)',[eventId,scope]);
  if (scope==='members') return;
  const ids=Array.from(new Set(String(data.invitees || '').trim().split(/[\s,，、]+/).filter(Boolean).map(v=>playerNo(v,fail))));
  if (!ids.length || ids.length>300) fail(400,'请填写 1 至 300 位受邀球员的完整编号');
  const [valid]=await db.execute(`SELECT id FROM players WHERE review_status='approved' AND id IN (${ids.map(()=>'?').join(',')})`,ids);
  if (valid.length!==ids.length) {
    const missing=ids.find(id=>!valid.some(p=>p.id===id));
    fail(400,numberOf(missing)+' 不存在或尚未完成登记');
  }
  await db.execute('INSERT INTO event_invites(event_id,player_id) VALUES '+ids.map(()=>'(?,?)').join(','),ids.flatMap(id=>[eventId,id]));
  await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
    SELECT i.player_id,i.event_id,'收到参赛邀请',CONCAT(e.title,' · 请在赛事页核对并报名，邀请不预留名额。')
    FROM event_invites i JOIN events e ON e.id=i.event_id WHERE i.event_id=?`,[eventId]);
}

export async function checkAccess(db,event,playerId,row,fail) {
  const rule=await row(db,'SELECT scope FROM event_access WHERE event_id=?',[event.id]);
  if (!rule) return;
  if (rule.scope==='members' && !await row(db,'SELECT 1 FROM club_members WHERE player_id=? AND club_id=? FOR SHARE',[playerId,event.club_id]))
    fail(403,'仅主办方会员可报名，请先申请入会');
  if (rule.scope==='invited' && !await row(db,'SELECT 1 FROM event_invites WHERE player_id=? AND event_id=?',[playerId,event.id]))
    fail(403,'本场仅限受邀球友报名');
}

export async function checkHostOpen(db,clubId,row,fail) {
  if (clubId && await row(db,'SELECT 1 FROM club_closures WHERE club_id=? FOR SHARE',[clubId]))
    fail(409,'主办方已停业，暂停调整赛事和接受报名');
}

export function changePolicy(before, after, hours, now) {
  const major = day(before.starts_at) !== day(after.starts_at)
    || Math.abs(after.starts_at - before.starts_at) > 7200000
    || before.venue !== after.venue || before.city !== after.city || after.fee_yuan > before.fee_yuan;
  const locked = before.deadline <= now;
  return {
    major, locked, recheck: day(after.starts_at) - day(before.original_start || before.starts_at) > 30,
    until: new Date(Math.min(+now + hours * 3600000, +(locked ? after.starts_at : after.deadline))),
  };
}

// Keep event -> registration lock order for every writer. Reads exclude expired reservations too.
export async function releaseExpired(db, id) {
  await db.execute(`DELETE r FROM registrations r JOIN event_reconfirm q
    ON r.event_id=q.event_id AND r.player_id=q.player_id
    WHERE r.event_id=? AND q.confirm_until <= NOW(3)`,[id]);
}

// Called with the event row locked. Queued players do not count as entrants until they explicitly accept.
export async function advanceWaitlist(db,id) {
  const [[event]]=await db.execute(`SELECT e.capacity,e.title,e.deadline,r.offer_minutes,e.club_id,a.scope,
    e.deadline>NOW(3) AND c.cancelled_at IS NULL AND c.ended_at IS NULL AND l.event_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM club_closures cc WHERE cc.club_id=e.club_id)
    AND (de.phase IS NULL OR de.phase='open') AS accepting
    FROM events e JOIN event_wait_rules r ON r.event_id=e.id
    LEFT JOIN event_access a ON a.event_id=e.id
    LEFT JOIN event_control c ON c.event_id=e.id LEFT JOIN live_sessions l ON l.event_id=e.id
    LEFT JOIN draw_events de ON de.event_id=e.id WHERE e.id=? AND e.format='singles'`,[id]);
  if (!event?.offer_minutes) return {enabled:false,held:0};
  await db.execute('DELETE FROM event_waitlist WHERE event_id=? AND offer_until<=NOW(3)',[id]);
  if (!event.accepting) return {enabled:false,held:0};
  // A queue created before membership changes released offers may still have
  // former members, including the current holder of the last seat.
  if (event.scope==='members') {
    const [invalid]=await db.execute(`SELECT w.player_id FROM event_waitlist w
      LEFT JOIN club_members cm ON cm.club_id=? AND cm.player_id=w.player_id
      WHERE w.event_id=? AND cm.player_id IS NULL FOR UPDATE OF w`,[event.club_id,id]);
    for (const {player_id} of invalid) await removeMemberSeat(db,id,player_id,event.title);
  }
  const [[{n}]]=await db.execute('SELECT COUNT(*) n FROM registrations WHERE event_id=?',[id]);
  const [queue]=await db.execute('SELECT seq,player_id,offer_until FROM event_waitlist WHERE event_id=? ORDER BY seq',[id]);
  let held=queue.filter(p=>p.offer_until).length;
  for (const candidate of queue) {
    if (n+held>=event.capacity) break;
    if (candidate.offer_until) continue;
    const until=new Date(Math.min(+event.deadline,Date.now()+event.offer_minutes*60000));
    if (+until<=Date.now()) break;
    await db.execute('UPDATE event_waitlist SET offer_until=? WHERE seq=?',[until,candidate.seq]);
    await db.execute("INSERT INTO notices(player_id,event_id,title,detail) VALUES(?,?,'候补名额已到',?)",
      [candidate.player_id,id,event.title+' · 请在 '+local(until)+' 前核对条件并确认参赛，逾期释放。']);
    held++;
  }
  return {enabled:true,held};
}

async function removeMemberSeat(db,id,player,title) {
  const [removed]=await db.execute('DELETE FROM event_waitlist WHERE event_id=? AND player_id=?',[id,player]);
  if (removed.affectedRows) await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
    VALUES(?,?,'会员赛候补已取消',?)`,[player,id,title+' · 会员关系已解除，候补资格已失效。']);
}

// Account erasure releases every offer. Leaving a club releases only its
// members-only offers, without changing public or invited registrations.
export async function removeFromWaitlists(db,player,clubId=null) {
  const [events]=await db.execute(`SELECT e.id,e.title FROM event_waitlist w JOIN events e ON e.id=w.event_id
    WHERE w.player_id=? ${clubId===null?'':`AND e.club_id=? AND EXISTS(
      SELECT 1 FROM event_access a WHERE a.event_id=e.id AND a.scope='members')`}
    ORDER BY e.id FOR UPDATE OF e`,clubId===null?[player]:[player,clubId]);
  for (const {id,title} of events) {
    if (clubId===null) await db.execute('DELETE FROM event_waitlist WHERE event_id=? AND player_id=?',[id,player]);
    else await removeMemberSeat(db,id,player,title);
    await releaseExpired(db,id);
    await advanceWaitlist(db,id);
  }
}

// A previous version could remove the only held offer during account erasure.
// Such queues have no timer left. Find open vacancies once at startup, then
// recheck the full eligibility and capacity rules under the normal event lock.
const abandonedOffers = `UNION SELECT e.id FROM events e JOIN event_wait_rules r ON r.event_id=e.id
  WHERE e.id>? AND e.deadline>NOW(3) AND e.format='singles' AND r.offer_minutes>0
    AND ((EXISTS(SELECT 1 FROM event_waitlist w WHERE w.event_id=e.id AND w.offer_until IS NULL)
    AND e.capacity>(SELECT COUNT(*) FROM registrations WHERE event_id=e.id)
      +(SELECT COUNT(*) FROM event_waitlist WHERE event_id=e.id AND offer_until>NOW(3)))
    OR EXISTS(SELECT 1 FROM event_waitlist w JOIN event_access a ON a.event_id=w.event_id
      WHERE w.event_id=e.id AND a.scope='members' AND NOT EXISTS(
        SELECT 1 FROM club_members cm WHERE cm.club_id=e.club_id AND cm.player_id=w.player_id)))`;

async function* pendingEvents(pool,catchUp) {
  let after=0;
  do {
    const [due]=await pool.execute(`SELECT event_id FROM event_reconfirm WHERE event_id>? AND
      (confirm_until<=NOW(3) OR (NOT reminded AND confirm_until<=DATE_ADD(NOW(3),INTERVAL 1 HOUR)))
      UNION SELECT event_id FROM event_waitlist WHERE event_id>? AND offer_until<=NOW(3)
      ${catchUp?abandonedOffers:''} ORDER BY event_id LIMIT 50`,
      catchUp?[after,after,after]:[after,after]);
    for(const {event_id} of due) yield event_id;
    if(due.length<50) return;
    after=due.at(-1).event_id;
  } while(catchUp);
}

export async function eventReminders(pool,catchUp=false) {
  let failure;
  for await (const id of pendingEvents(pool,catchUp)) {
    const db = await pool.getConnection();
    try {
      await db.beginTransaction();
      await db.execute('SELECT id FROM events WHERE id=? FOR UPDATE',[id]);
      await releaseExpired(db,id);
      await advanceWaitlist(db,id);
      // Use one database timestamp for both statements at the one-hour boundary.
      const [[{now}]]=await db.execute('SELECT NOW(3) AS now');
      const condition='event_id=? AND NOT reminded AND confirm_until>? AND confirm_until<=DATE_ADD(?,INTERVAL 1 HOUR)';
      const params=[id,now,now];
      await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
        SELECT q.player_id,q.event_id,'确认期限即将截止',CONCAT(e.title,' · 请进入赛事页确认，超时将释放名额')
        FROM event_reconfirm q JOIN events e ON e.id=q.event_id WHERE ${condition}`,params);
      await db.execute('UPDATE event_reconfirm SET reminded=TRUE WHERE '+condition,params);
      await db.commit();
    } catch (e) {
      await db.rollback();
      failure??=e;
    } finally { db.release(); }
  }
  if(failure) throw failure;
}

async function notify(db,id,title,detail) {
  await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
    SELECT targets.player_id,?,?,? FROM (
      SELECT player_id FROM registrations WHERE event_id=?
      UNION SELECT leader_id FROM team_squads WHERE event_id=? AND state<>'out'
      UNION SELECT i.player_id FROM team_invitations i JOIN team_squads s ON s.id=i.squad_id
        WHERE s.event_id=? AND s.state<>'out' AND i.status IN ('pending','accepted')
    ) targets`,[id,title,detail.slice(0,500),id,id,id]);
}

async function roster(ctx, db, e) {
  const {me,rows,canOrganizeEvent}=ctx;
  const manager = Boolean(me && await canOrganizeEvent(db,me,e.club_id,e.id));
  const internal=manager || await deskAccess(ctx,db,e);
  const assignments=internal ? await rows(db,`SELECT d.duty,d.player_id,${publicName('p')} nickname
    FROM event_duty d JOIN players p ON d.player_id=p.id WHERE d.event_id=?`,[e.id]) : [];
  for (const a of assignments) {
    a.label=dutyTitle[a.duty];
    a.number=numberOf(a.player_id);
  }
  const people = await rows(db,`SELECT p.id, ${publicName('p')} nickname,${visible('p.id')} published,
    p.rating,c.name AS club_name,
    ${internal ? `q.confirm_until,r.created_at,
        EXISTS(SELECT 1 FROM event_roll er WHERE er.event_id=r.event_id AND er.player_id=p.id) AS verified,
        (EXISTS(SELECT 1 FROM draw_checkins dc WHERE dc.event_id=r.event_id AND dc.player_id=p.id)
          OR EXISTS(SELECT 1 FROM live_queue lq WHERE lq.event_id=r.event_id AND lq.player_id=p.id)) AS checked_in,` : ''}
    ${manager ? 'pay.status AS payment,' : ''}
    ${photoRef()} AS avatar_url
    FROM registrations r JOIN players p ON p.id=r.player_id
    LEFT JOIN player_details d ON d.player_id=p.id LEFT JOIN clubs c ON c.id=p.club_id
    LEFT JOIN event_reconfirm q ON q.player_id=r.player_id AND q.event_id=r.event_id
    LEFT JOIN event_payments pay ON pay.player_id=r.player_id AND pay.event_id=r.event_id
    WHERE r.event_id=? AND (q.confirm_until IS NULL OR q.confirm_until>NOW(3))
      AND (? OR q.confirm_until IS NULL)
      AND (NOT EXISTS(SELECT 1 FROM team_settings WHERE event_id=r.event_id)
        OR EXISTS(SELECT 1 FROM team_invitations i JOIN team_squads t ON t.id=i.squad_id
          WHERE i.player_id=p.id AND t.event_id=r.event_id AND i.status='accepted' AND t.state='confirmed'))
    ORDER BY r.created_at,p.id`,[e.id,internal]);
  // Cancelled teams can still have registrations in a non-confirmed state.
  // Every payment must then be actionable exactly once, even off the roster.
  const onRoster=new Set(people.map(p=>p.id));
  const accounts = manager ? (await rows(db,`SELECT p.id,${publicName('p')} nickname,${visible('p.id')} published,pay.status AS payment
    FROM event_payments pay JOIN players p ON p.id=pay.player_id WHERE pay.event_id=? AND
      (EXISTS(SELECT 1 FROM event_control c WHERE c.event_id=pay.event_id AND c.cancelled_at IS NOT NULL)
       OR NOT EXISTS(SELECT 1 FROM registrations r WHERE r.event_id=pay.event_id AND r.player_id=pay.player_id))`,
    [e.id])).filter(p=>!onRoster.has(p.id)) : [];
  const receipts=manager ? await rows(db,`SELECT r.id,r.status,r.amount_yuan,r.due_yuan,r.created_at,
    r.player_id,${publicName('p')} nickname,${visible('p.id')} published,
    r.actor,${publicName('a')} handled_by,${visible('a.id')} actor_published
    FROM event_receipts r JOIN players p ON p.id=r.player_id JOIN players a ON a.id=r.actor
    WHERE r.event_id=? ORDER BY r.id DESC`,[e.id]) : [];
  const waitlist=manager?await rows(db,`SELECT p.id,${publicName('p')} nickname,${visible('p.id')} published,w.offer_until
    FROM event_waitlist w JOIN players p ON p.id=w.player_id
    WHERE w.event_id=? AND (w.offer_until IS NULL OR w.offer_until>NOW(3)) ORDER BY w.seq`,[e.id]):[];
  const person=p=>eventPlayer(e.id,p,internal);
  return {manager,internal,assignments,people:people.map(person),accounts:accounts.map(person),waitlist:waitlist.map(person),
    receipts:receipts.map(({published,actor,actor_published,...r})=>{
      const {nickname,alias}=person({id:r.player_id,published,nickname:r.nickname});
      const handler=person({id:actor,published:actor_published,nickname:r.handled_by});
      return {...r,nickname,alias,handled_by:handler.nickname};
    })};
}

export async function eventApi(ctx) {
  const {path,method,data,me,row,transaction,fail,integer,clean,canOrganizeEvent,loadClubsWithScores,seasonForTime}=ctx;
  const route=path.match(/^\/api\/event\/(\d+)\/(roster|poster|change|cancel|reopen|close|start-now|absent|confirm|leave|finish|payment|duty|roll)$/);
  if (!route) fail(404,'操作不存在');
  const id=integer(route[1]), op=route[2];
  const read=method==='GET';
  if (!read && !me) fail(401,'请登录');
  return transaction(async db=>{
    const e=await row(db,'SELECT * FROM events WHERE id=?'+(read?'':' FOR UPDATE'),[id]);
    if (!e) fail(404,'赛事不存在');
    if (read) {
      if (op==='roster') return roster(ctx,db,e);
      if (op==='poster') {
        const file=await row(db,'SELECT poster FROM event_details WHERE event_id=?',[id]);
        return {poster:cleanPublicImage(file?.poster)};
      }
      fail(405,'请提交操作');
    }
    const mine=['confirm','leave'].includes(op);
    if (!mine && !await canOrganizeEvent(db,me,e.club_id,e.id) && !(op==='roll' && await deskAccess(ctx,db,e))) fail(403,'仅本场授权人员可操作');
    const controls=await row(db,`SELECT ec.cancelled_at,
      COALESCE(ec.ended_at,ls.ended_at,de.ended_at) ended_at,ls.opened_at,de.phase,
      ed.original_start,COALESCE(ed.revision,0) revision,ed.changed_at
      FROM events x LEFT JOIN event_control ec ON ec.event_id=x.id
      LEFT JOIN live_sessions ls ON ls.event_id=x.id LEFT JOIN draw_events de ON de.event_id=x.id
      LEFT JOIN event_details ed ON ed.event_id=x.id WHERE x.id=?`,[id]);
    const now=new Date();
    const log=details=>db.execute('INSERT INTO operations(actor,action,target,detail) VALUES(?,?,?,?)',
      [me.id,'event-'+op,id,JSON.stringify(details)]);
    await releaseExpired(db,id);
    if (!['cancel','change','reopen','close'].includes(op)) await advanceWaitlist(db,id);
    if (op==='payment') {
      const who=integer(data.player_id), payment=data.payment;
      if (!['paid','refunded','unpaid'].includes(payment)) fail(400,'请核对线下收款状态');
      const previous=await row(db,'SELECT status FROM event_payments WHERE event_id=? AND player_id=?',[id,who]);
      if (!previous && !await row(db,'SELECT 1 FROM registrations WHERE event_id=? AND player_id=?',[id,who])) fail(404,'该球友没有报名或账目');
      const amount=payment==='unpaid'?0:Number(data.amount_yuan ?? e.fee_yuan);
      if (!Number.isInteger(amount) || amount<0 || amount>2147483647 || data.amount_yuan==='') fail(400,'请核对线下处理金额');
      if (data.previous!=null && data.previous!==(previous?.status || 'unpaid')) fail(409,'收款状态有变，请刷新后核对');
      await db.execute('INSERT INTO event_receipts(event_id,player_id,due_yuan,amount_yuan,status,actor) VALUES(?,?,?,?,?,?)',
        [id,who,e.fee_yuan,amount,payment,me.id]);
      await db.execute(`INSERT INTO event_payments(event_id,player_id,status,updated_by) VALUES(?,?,?,?)
        ON DUPLICATE KEY UPDATE status=?,updated_by=?`,[id,who,payment,me.id,payment,me.id]);
      await log({who,from:previous?.status,to:payment,amount});
      return {ok:true};
    }
    if (controls.cancelled_at || controls.ended_at) fail(409,'本场已取消或已结束');
    if (['change','reopen','confirm'].includes(op)) await checkHostOpen(db,e.club_id,row,fail);
    if (op==='duty') {
      const role=data.duty;
      if(!['lead','backup','desk'].includes(role)) fail(400,'请选择当班、替班或前台');
      const {player_id:old}=await row(db,'SELECT player_id FROM event_duty WHERE event_id=? AND duty=?',[id,role])||{};
      if(Number(data.previous || 0)!==(old || 0)) fail(409,'人员已变动，请刷新名单');
      const target=data.remove===true ? null : playerNo(data.number,fail);
      if (!target && role==='lead') fail(409,'请指定新负责人');
      if (target && role==='desk' && +e.starts_at+86400000<=+now) fail(409,'已过临时前台授权时限');
      if (target) {
        const player=await row(db,`SELECT p.id,p.role,p.admin,p.review_status,v.policy,v.age_band,v.closed_at
          FROM players p LEFT JOIN player_privacy v ON v.player_id=p.id
          WHERE p.id=? AND p.review_status='approved' FOR SHARE`,[target]);
        if (!player) fail(409,'请指定已完成登记的球友');
        if (role!=='desk' && !await canOrganizeEvent(db,player,e.club_id,e.id)) fail(403,'当班及替班人员需已有本场管理权限');
        if (role!=='desk' && await row(db,"SELECT 1 FROM event_duty WHERE event_id=? AND player_id=? AND duty IN ('lead','backup') AND duty<>?",[id,target,role])) {
          if (role==='backup') fail(409,'替班人与当班负责人不能相同');
          await db.execute("DELETE FROM event_duty WHERE event_id=? AND duty='backup'",[id]);
        }
        await db.execute('INSERT INTO event_duty(event_id,duty,player_id) VALUES(?,?,?) ON DUPLICATE KEY UPDATE player_id=?',[id,role,target,target]);
        await db.execute("INSERT INTO notices(player_id,event_id,title,detail) VALUES(?,?,'赛事分工已更新',?)",[target,id,e.title+' · '+dutyTitle[role]]);
      } else await db.execute('DELETE FROM event_duty WHERE event_id=? AND duty=?',[id,role]);
      if (old && old!==target) await db.execute("INSERT INTO notices(player_id,event_id,title,detail) VALUES(?,?,'赛事分工已解除',?)",[old,id,e.title+' · '+dutyTitle[role]]);
      await log({role,old,target});
      return {ok:true};
    }
    if (op==='roll') {
      const who=integer(data.player_id);
      if(!await row(db,`SELECT 1 FROM registrations r WHERE r.event_id=? AND r.player_id=?
         AND NOT EXISTS(SELECT 1 FROM event_reconfirm q WHERE q.event_id=r.event_id AND q.player_id=r.player_id)
         AND (NOT EXISTS(SELECT 1 FROM team_settings WHERE event_id=r.event_id)
           OR EXISTS(SELECT 1 FROM team_invitations i JOIN team_squads s ON s.id=i.squad_id
             WHERE i.player_id=r.player_id AND s.event_id=r.event_id AND i.status='accepted' AND s.state='confirmed'))`,[id,who])) fail(409,'请先核对本场有效报名');
      if (data.checked===true) await db.execute('INSERT IGNORE INTO event_roll(event_id,player_id,clerk) VALUES(?,?,?)',[id,who,me.id]);
      else if (data.checked===false) await db.execute('DELETE FROM event_roll WHERE event_id=? AND player_id=?',[id,who]);
      else fail(400,'请指定核对结果');
      await log({who,checked:data.checked});
      return {ok:true};
    }
    if (op==='poster') {
      const p=ctx.publicImage;
      await db.execute(`INSERT INTO event_details(event_id,original_start,poster) VALUES(?,?,?)
        ON DUPLICATE KEY UPDATE poster=?`,[id,e.starts_at,p,p]);
      await log({removed:!p});
      return {ok:true};
    }
    // Called under the event lock, including for roster changes and score writes.
    if (['close','start-now','absent'].includes(op)) {
      if (controls.opened_at || controls.phase==='ended') fail(409,'请在对应赛制页面办理');
      if (Number(data.revision)!==controls.revision) fail(409,'赛事信息已更新，请刷新后重试');
      const reason=clean(data.reason,'操作原因',160);
      if (!reason) fail(400,'请说明操作原因');
      if (await row(db,'SELECT 1 FROM event_reconfirm WHERE event_id=? LIMIT 1',[id])) fail(409,'仍有报名待重新确认');
      if (op==='absent') {
        if (e.format!=='singles' || e.deadline>now || (controls.phase && controls.phase!=='open') ||
            await row(db,"SELECT 1 FROM matches WHERE event_id=? AND (status<>'void' OR dispute='manual-exit') LIMIT 1",[id]))
          fail(409,'仅限单打报名截止后、排赛前处理缺席');
        const who=integer(data.player_id,'参赛者');
        const [removed]=await db.execute(`DELETE r FROM registrations r
          LEFT JOIN event_roll v ON v.event_id=r.event_id AND v.player_id=r.player_id
          LEFT JOIN draw_checkins d ON d.event_id=r.event_id AND d.player_id=r.player_id
          WHERE r.event_id=? AND r.player_id=? AND v.player_id IS NULL AND d.player_id IS NULL`,[id,who]);
        if (!removed.affectedRows) fail(409,'该球员已到场、已签到或报名已变动，请核对名单');
        await db.execute(`INSERT INTO notices(player_id,event_id,title,detail) VALUES(?,?,'已登记缺席',?)`,
          [who,id,e.title+' · '+reason+'。如有疑问或涉及退费，请联系主办方。']);
        await log({who,reason,revision:controls.revision});
      } else if (op==='close') {
        if (e.deadline<=now || (controls.phase && controls.phase!=='open')) fail(409,'报名已截止或赛程已锁定');
        if (await row(db,'SELECT 1 FROM event_waitlist WHERE event_id=? AND offer_until>NOW(3) LIMIT 1',[id]) ||
            await row(db,"SELECT 1 FROM team_squads WHERE event_id=? AND state IN ('offered','filling') LIMIT 1",[id]))
          fail(409,'尚有候补保留名额或队伍补人，请等待处理完毕');
        await db.execute('UPDATE events SET deadline=? WHERE id=?',[now,id]);
        if (e.format==='team') await settleTeamDeadline(db,id,now);
        await notify(db,id,'报名提前截止',e.title+' · '+reason+'。开赛时间仍为 '+local(e.starts_at));
        await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
          SELECT player_id,event_id,'候补报名提前截止',? FROM event_waitlist WHERE event_id=? AND offer_until IS NULL`,
          [e.title+' · '+reason+'。未转正的候补暂停。',id]);
        await log({reason,previous:e.deadline,deadline:now});
      } else {
        if (e.deadline>now || e.starts_at<=now) fail(409,'仅限报名已截止、尚未开赛的比赛');
        if (day(now)!==day(e.starts_at) || e.starts_at-now>7200000)
          fail(409,'跨日或提前超过 2 小时请通过调整安排重新确认');
        if (e.format==='team' && (await settleTeamDeadline(db,id,now))<2)
          fail(409,'至少两支已报名队伍才能提前开赛');
        const attendance=await row(db,`SELECT COUNT(*) n,COUNT(COALESCE(d.player_id,v.player_id)) arrived
          FROM registrations r LEFT JOIN draw_checkins d ON d.event_id=r.event_id AND d.player_id=r.player_id
          LEFT JOIN event_roll v ON v.event_id=r.event_id AND v.player_id=r.player_id WHERE r.event_id=?`,[id]);
        if (attendance.n<2 || attendance.n!==attendance.arrived) fail(409,'至少两人且全员签到或核对到场后才能提前开赛');
        if (await row(db,"SELECT 1 FROM matches WHERE event_id=? AND (status NOT IN ('scheduled','void') OR dispute='manual-exit') LIMIT 1",[id]))
          fail(409,'已有赛果，请刷新后核对');
        const season=await seasonForTime(db,now);
        await db.execute('UPDATE events SET starts_at=?,season_id=? WHERE id=?',[now,season.id,id]);
        await db.execute("UPDATE matches SET starts_at=? WHERE event_id=? AND status='scheduled'",[now,id]);
        await notify(db,id,'赛事提前开赛',e.title+' · '+local(now)+' 开始。'+reason);
        await log({reason,previous:e.starts_at,starts_at:now});
      }
      // Do not put a player's absence reason on the public event card.
      const note=op==='absent'?'参赛名单已调整':(op==='close'?'提前截止报名':'提前开赛');
      await db.execute(`INSERT INTO event_details(event_id,original_start,change_reason,changed_at,revision)
        VALUES(?,?,?,NOW(3),1) ON DUPLICATE KEY UPDATE change_reason=?,changed_at=NOW(3),revision=revision+1`,
        [id,e.starts_at,note,note]);
      return {ok:true,revision:controls.revision+1};
    }
    if (controls.opened_at || ['playing','ended'].includes(controls.phase)) fail(409,'赛程已锁定');
    if (op==='finish') {
      if (controls.phase || e.deadline>now || await row(db,'SELECT 1 FROM team_settings WHERE event_id=?',[id]))
        fail(409,'请在对应赛制页面结赛');
      const m=await row(db,`SELECT SUM(m.status='confirmed') played,
        SUM(m.status='void' AND m.dispute='manual-exit') exits,
        SUM(CASE WHEN m.status IN ('void','confirmed') THEN 0
          WHEN m.status='scheduled' AND t.status='confirmed' THEN 0 ELSE 1 END) pending
        FROM matches m LEFT JOIN team_matches t ON t.id=m.team_match_id WHERE m.event_id=?`,[id]);
      if (!(Number(m.played)||Number(m.exits)) || Number(m.pending) || await row(db,"SELECT 1 FROM team_matches WHERE event_id=? AND status<>'confirmed' LIMIT 1",[id]))
        fail(409,'请确认全部对局后再结赛');
      await db.execute('INSERT INTO event_control(event_id,ended_at) VALUES(?,NOW(3)) ON DUPLICATE KEY UPDATE ended_at=NOW(3)',[id]);
      await log({played:m.played});
      return {ok:true};
    }
    if (e.format==='team' && await row(db,`SELECT 1 FROM events e WHERE e.id=? AND ${teamResultSql}`,[id]))
      fail(409,'已有团体裁定或结算结果，不能取消或调整赛事');
    if (await row(db,"SELECT 1 FROM matches WHERE event_id=? AND (status<>'void' OR dispute='manual-exit') LIMIT 1",[id])) fail(409,'已有对阵，请先处理对阵');
    if (Number(data.revision)!==controls.revision) fail(409,'赛事信息已更新，请刷新后重试');
    if (mine) {
      if (e.format!=='singles') fail(409,'请从团体赛管理报名');
      const member=await row(db,`SELECT q.confirm_until,EXISTS(SELECT 1 FROM event_change_exits x
          WHERE x.event_id=r.event_id AND x.player_id=r.player_id) entitled FROM registrations r LEFT JOIN event_reconfirm q
          ON q.event_id=r.event_id AND q.player_id=r.player_id WHERE r.event_id=? AND r.player_id=?`,[id,me.id]);
      if (!member) fail(409,'报名已失效，请刷新');
      if (op==='confirm') {
        if (!member.confirm_until || member.confirm_until<=now) fail(409,'当前无需确认或已过确认期限');
        // Include pending confirmations issued before this table was introduced.
        await db.execute('INSERT INTO event_change_exits VALUES (?,?) ON DUPLICATE KEY UPDATE event_id=event_id',[id,me.id]);
        await db.execute('DELETE FROM event_reconfirm WHERE event_id=? AND player_id=?',[id,me.id]);
      } else {
        if ((!member.entitled && !member.confirm_until) || now>=e.starts_at) fail(409,'当前不适用变更退出');
        await db.execute('DELETE FROM registrations WHERE event_id=? AND player_id=?',[id,me.id]);
        await advanceWaitlist(db,id);
      }
      await log({revision:controls.revision});
      return {ok:true};
    }
    if (op==='cancel') {
      const reason=clean(data.reason,'取消原因',160);
      await notify(db,id,'赛事已取消',e.title+' · '+reason+'。已缴费请联系主办方核对退费。');
      await db.execute('INSERT INTO event_control(event_id,cancelled_at) VALUES(?,NOW(3)) ON DUPLICATE KEY UPDATE cancelled_at=NOW(3)',[id]);
      await db.execute('DELETE FROM event_reconfirm WHERE event_id=?',[id]);
      await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
        SELECT player_id,event_id,'候补赛事已取消',? FROM event_waitlist WHERE event_id=?`,[e.title+' · '+reason,id]);
      await db.execute('DELETE FROM event_waitlist WHERE event_id=?',[id]);
      await db.execute(`INSERT INTO event_details(event_id,original_start,change_reason,changed_at,revision)
        VALUES(?,?,?,NOW(3),1) ON DUPLICATE KEY UPDATE change_reason=?,changed_at=NOW(3),revision=revision+1`,[id,e.starts_at,reason,reason]);
      await log({reason});
      return {ok:true};
    }
    if (!['change','reopen'].includes(op)) fail(405,'不支持该操作');
    if (e.format==='team' && (await row(db,"SELECT 1 FROM team_squads WHERE event_id=? AND state<>'out' LIMIT 1",[id])
        || await row(db,'SELECT 1 FROM registrations WHERE event_id=? LIMIT 1',[id]))) fail(409,'团体赛已有组队，请保留原安排或取消后重新发布');
    if (await row(db,'SELECT 1 FROM event_reconfirm WHERE event_id=? LIMIT 1',[id])) fail(409,'请先等待原报名球员完成确认');
    const updated={...e};
    const locked=e.deadline<=now;
    let reason='重新开放报名';
    if (op==='reopen') {
      if (!controls.changed_at || !locked || e.format!=='singles') fail(409,'仅允许已变更且截止的个人赛重开报名');
      updated.deadline=clock(data.deadline,fail);
    } else {
      reason=clean(data.reason,'变更说明',160);
      updated.starts_at=clock(data.starts_at,fail);
      updated.city=clean(data.city,'城市',40);
      updated.venue=clean(data.venue,'场地',100);
      updated.capacity=integer(data.capacity,'名额上限');
      updated.fee_yuan=eventFee(data.fee_yuan,fail,e.fee_yuan);
      if (!locked) updated.deadline=clock(data.deadline,fail);
    }
    if (updated.starts_at<=now || updated.deadline>updated.starts_at || ((!locked || op==='reopen') && updated.deadline<=now))
      fail(400,'请核对开赛与截止时间，截止不得晚于开赛');
    const {n}=await row(db,'SELECT COUNT(*) n FROM registrations WHERE event_id=?',[id]);
    const {held}=await row(db,'SELECT COUNT(*) held FROM event_waitlist WHERE event_id=? AND offer_until>NOW(3)',[id]);
    if (updated.capacity<Math.max(n+held,2)) fail(400,'容量不得低于报名与候补保留的总人数或 2');
    if (op==='reopen' && n>=updated.capacity) fail(409,'名额已满，无需重开');
    const original=controls.original_start || e.starts_at;
    const hours=Number(data.hours || 24);
    if (![6,12,24,48].includes(hours)) fail(400,'请选择确认时长');
    const {major,recheck,until}=changePolicy({...e,original_start:original},updated,hours,now);
    if (recheck) {
      const club=(await loadClubsWithScores(db)).find(c=>c.id===e.club_id);
      const approved=await row(db,'SELECT certified FROM club_details WHERE club_id=?',[e.club_id]);
      if (!club || club.suspended || club.starLevel<eventTiers[e.tier].minStar || (e.tier>='T3' && !approved?.certified))
        fail(409,'累计延期超过 30 天，请核对当前办赛星级及认证');
    }
    const season=await seasonForTime(db,updated.starts_at);
    await db.execute(`UPDATE events SET starts_at=?,deadline=?,city=?,venue=?,capacity=?,fee_yuan=?,season_id=? WHERE id=?`,
      [updated.starts_at,updated.deadline,updated.city,updated.venue,updated.capacity,updated.fee_yuan,season.id,id]);
    await db.execute(`INSERT INTO event_details(event_id,original_start,change_reason,changed_at,revision)
      VALUES(?,?,?,NOW(3),1) ON DUPLICATE KEY UPDATE change_reason=?,changed_at=NOW(3),revision=revision+1`,[id,original,reason,reason]);
    if (major && n>0) {
      await db.execute(`INSERT INTO event_change_exits(event_id,player_id)
        SELECT r.event_id,r.player_id FROM registrations r LEFT JOIN event_change_exits x
          ON x.event_id=r.event_id AND x.player_id=r.player_id
        WHERE r.event_id=? AND x.event_id IS NULL`,[id]);
      await db.execute('DELETE FROM draw_checkins WHERE event_id=?',[id]);
      await db.execute('DELETE FROM event_roll WHERE event_id=?',[id]);
      await db.execute(`INSERT INTO event_reconfirm(event_id,player_id,confirm_until)
        SELECT event_id,player_id,? FROM registrations WHERE event_id=?`,[until,id]);
    }
    await db.execute('UPDATE event_waitlist SET offer_until=LEAST(offer_until,?) WHERE event_id=? AND offer_until IS NOT NULL',[updated.deadline,id]);
    await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
      SELECT player_id,event_id,'候补赛事有变更',? FROM event_waitlist WHERE event_id=? AND (offer_until IS NULL OR offer_until>NOW(3))`,
      [(e.title+' · '+display(updated)+' · '+reason+'。请重新核对候补状态，候补不代表已报名。').slice(0,500),id]);
    await advanceWaitlist(db,id);
    await notify(db,id,major?'赛事变更，请重新确认':'赛事安排已更新',
      e.title+' · '+(major?'请在 '+local(until)+' 前确认，超时释放名额。确认后仍可在实际开赛前无责退出。':'保留原报名。')
      +'原安排 '+display(e)+'。新安排 '+display(updated)+'。'+reason);
    await log({reason,from:display(e),to:display(updated),major,until:major?until:null});
    return {ok:true,major,until:major?until:null};
  });
}
