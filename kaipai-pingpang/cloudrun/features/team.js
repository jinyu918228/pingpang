import { checkDivisionEligibility, eventTiers, winner, clubTeamEloDelta } from '../rules.js';
import { fail } from './errors.js';
import { rollingPeak } from './club-scores.js';
import { publicName,visible } from './public.js';
import { eventAlias, anonymousName } from './event-identity.js';

const result = async (db, sql, params = []) => (await db.execute(sql, params))[0];
const one = async (db, sql, params) => (await result(db, sql, params))[0];
const demand = (condition, message, status = 409) => {
  if (!condition) fail(status, message);
};

// Awarded rubbers are void for individual results, but settle the team score.
// Use the same test on the event card and inside the locked cancellation.
export const teamResultSql = `(e.format='team' AND (
  EXISTS(SELECT 1 FROM team_matches tm WHERE tm.event_id=e.id AND tm.status='confirmed')
  OR EXISTS(SELECT 1 FROM matches m JOIN team_rulings tr ON tr.match_id=m.id
    WHERE m.event_id=e.id AND tr.judged_at IS NOT NULL)))`;

// Legacy matches used club identity as team identity. Only remove that exact
// constraint, after the new squad-level constraint has been installed.
export async function enableSameClubDuels(db) {
  const checks = await result(db, `SELECT t.CONSTRAINT_NAME AS name,c.CHECK_CLAUSE AS clause_text
    FROM information_schema.TABLE_CONSTRAINTS t
    JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME
    WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME='team_matches' AND t.CONSTRAINT_TYPE='CHECK'`);
  for (const check of checks) {
    if (check.clause_text.replace(/[`\s()]/g, '') !== 'club_a_id<>club_b_id') continue;
    await db.query('ALTER TABLE team_matches DROP CHECK `' + check.name.replaceAll('`', '``') + '`');
  }
  // Keep a later transfer cooldown. Only actual, confirmed appearances count.
  await db.execute(`INSERT INTO player_details(player_id,team_lock_until)
    SELECT player_id,DATE_ADD(MIN(first_play),INTERVAL 90 DAY) AS until_at FROM (
      SELECT a AS player_id,MIN(confirmed_at) AS first_play FROM matches
        WHERE team_match_id IS NOT NULL AND status='confirmed' AND confirmed_at IS NOT NULL GROUP BY a
      UNION ALL SELECT b,MIN(confirmed_at) FROM matches
        WHERE team_match_id IS NOT NULL AND status='confirmed' AND confirmed_at IS NOT NULL GROUP BY b
    ) played GROUP BY player_id ON DUPLICATE KEY UPDATE team_lock_until=COALESCE(team_lock_until,VALUES(team_lock_until))`);
}

export function teamSettings(data, capacity) {
  const min = Number(data.team_min ?? 3);
  const limit = Number(data.team_limit ?? 2);
  const fill = Number(data.team_fill_hours ?? 6);
  const offer = Number(data.team_offer_minutes ?? 120);
  demand(Number.isInteger(min) && min >= 3 && min <= 100, '每队最低人数须为 3 至 100 人', 400);
  demand(Number.isInteger(limit) && limit > 0 && limit <= capacity, '每馆队数上限须在 1 和总队数之间', 400);
  demand([2,6,12,24].includes(fill) && [30,60,120,360].includes(offer), '请选择有效的补人和候补期限', 400);
  return [min, limit, fill, offer];
}

export async function createTeamSettings(db, id, data, capacity) {
  await db.execute('INSERT INTO team_settings(event_id,minimum_players,per_club,fill_hours,offer_minutes) VALUES (?,?,?,?,?)',
    [id, ...teamSettings(data, capacity)]);
}

export async function hasTeamLock(db, playerId) {
  // Legacy team events recorded individual registrations without invitations.
  return Boolean(await one(db, `SELECT 1 FROM team_invitations i JOIN team_squads s ON i.squad_id=s.id
    JOIN events e ON e.id=s.event_id LEFT JOIN event_control c ON c.event_id=e.id
    WHERE i.player_id=? AND i.status='accepted' AND c.ended_at IS NULL AND c.cancelled_at IS NULL
    AND (s.state='confirmed' OR (e.deadline>NOW(3) AND s.state<>'out' AND (s.until_at IS NULL OR s.until_at>NOW(3))))
    UNION ALL
    SELECT 1 FROM registrations r JOIN events e ON e.id=r.event_id
    LEFT JOIN event_control c ON c.event_id=e.id
    WHERE r.player_id=? AND e.format='team' AND c.ended_at IS NULL AND c.cancelled_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM team_settings t WHERE t.event_id=e.id)
    LIMIT 1`, [playerId,playerId]));
}

export function validateLineup(pairs, left, right, cap) {
  demand(Array.isArray(pairs) && [3,5].includes(pairs.length), '请选择三盘或五盘对抗', 400);
  const seen = new Set();
  const totals = [0, 0];
  for (const pair of pairs) {
    for (const [side, roster, key] of [[0,left,'a'],[1,right,'b']]) {
      const id = Number(pair?.[key]);
      demand(roster.has(id), '请核对每盘球员的队伍、报名状态与主战资格');
      demand(!seen.has(id), '同一名球员在一次团体对抗中只能出场一盘');
      seen.add(id);
      totals[side] += roster.get(id);
    }
  }
  demand(!cap || totals.every(n => n <= cap), '出场阵容超出团队总分上限 ' + cap + ' 分');
  return totals;
}

// A duel can start with three different players. Use their locked entry
// ratings, not the sum of the entire roster (which can include substitutes).
export function canFieldLineup(ratings, cap) {
  const lowest=ratings.filter(Number.isSafeInteger).sort((a,b)=>a-b).slice(0,3);
  return lowest.length===3 && (!cap || lowest[0]+lowest[1]+lowest[2]<=cap);
}

const occupied = s => ['confirmed','filling','offered'].includes(s.state);
const cutoff = (now, minutes, deadline) => new Date(Math.min(+now + minutes * 60000, +deadline));
export function selectOffers(squads, capacity, perClub) {
  const taken = squads.filter(occupied);
  const picked = [];
  for (const s of squads.filter(s => s.state === 'waiting' && !s.suspended).sort((a,b) => a.queue_no - b.queue_no)) {
    if (taken.length >= capacity) break;
    if (taken.filter(t => t.club_id === s.club_id).length >= perClub) continue;
    picked.push(s);
    taken.push(s);
  }
  return picked;
}

const loadTeams = (db, id) => result(db, `SELECT s.*, c.name AS club_name, c.suspended_until>NOW(3) AS suspended,
  ${publicName('p')} AS leader, ${visible('p.id')} AS leader_published
  FROM team_squads s JOIN clubs c ON c.id=s.club_id JOIN players p ON p.id=s.leader_id
  WHERE s.event_id=? ORDER BY s.id`, [id]);

async function notify(db, squad, title, playerId) {
  const recipients = playerId ? [playerId] : [squad.leader_id, ...(await result(db,
    "SELECT player_id FROM team_invitations WHERE squad_id=? AND status='accepted'", [squad.id])).map(p => p.player_id)];
  for (const id of new Set(recipients)) {
    await db.execute('INSERT INTO notices (player_id,event_id,title,detail) VALUES (?,?,?,?)',
      [id,squad.event_id,title,squad.name + ' · 请进入本场团体赛查看队伍与截止时间']);
  }
}

async function setState(db, squad, state, until = null) {
  await db.execute('UPDATE team_squads SET state=?,until_at=? WHERE id=?', [state,until,squad.id]);
  Object.assign(squad, {state, until_at:until});
}

async function withdraw(db, squad, reason) {
  await notify(db, squad, reason);
  await db.execute(`DELETE r FROM registrations r JOIN team_invitations i ON i.player_id=r.player_id
    WHERE r.event_id=? AND i.squad_id=? AND i.status='accepted'`, [squad.event_id,squad.id]);
  await db.execute("UPDATE team_invitations SET status='withdrawn' WHERE squad_id=? AND status IN ('accepted','pending')", [squad.id]);
  await setState(db,squad,'out');
}

// Older versions admitted full but over-limit squads. Recheck before
// assigning seats, without changing the lineups of already scheduled duels.
async function recheckTeamLimits(db,event,squads,now) {
  if (!event.team_rating_cap || now>=event.deadline ||
      !squads.some(s=>['waiting','offered','confirmed'].includes(s.state))) return;
  const entries=await result(db,`SELECT s.id,i.entry_rating FROM team_squads s
    LEFT JOIN team_invitations i ON i.squad_id=s.id AND i.status='accepted'
    WHERE s.event_id=? AND s.state IN ('waiting','offered','confirmed')
      AND NOT EXISTS(SELECT 1 FROM team_duels d WHERE s.id=d.squad_a_id OR s.id=d.squad_b_id)`,[event.id]);
  const ratings=new Map();
  for (const row of entries) {
    if (!ratings.has(row.id)) ratings.set(row.id,[]);
    ratings.get(row.id).push(row.entry_rating);
  }
  for (const s of squads) {
    if (!ratings.has(s.id) || canFieldLineup(ratings.get(s.id),event.team_rating_cap)) continue;
    if (s.state==='confirmed') {
      await setState(db,s,'filling',cutoff(now,event.fill_hours*60,event.deadline));
      await notify(db,s,'三人阵容超限，请在期限内补人');
    } else {
      await setState(db,s,'forming');
      await notify(db,s,'三人阵容超限，调整后重新报名');
    }
  }
}

// All state transitions for an event run under the same event row lock.
async function advance(db, event, squads, now) {
  if (event.ended_at || event.cancelled_at) return;
  await recheckTeamLimits(db,event,squads,now);
  for (const squad of squads) {
    if (squad.state === 'confirmed' || squad.state === 'out') continue;
    if (now >= event.deadline || (squad.until_at && now >= squad.until_at)) {
      await withdraw(db, squad, now >= event.deadline ? '报名截止，未取得参赛名额' : '确认或补人超时，名额已释放');
    }
  }
  if (now >= event.deadline || event.host_closed) return;
  for (const squad of selectOffers(squads,event.capacity,event.per_club)) {
    await setState(db, squad, 'offered', cutoff(now,event.offer_minutes,event.deadline));
    await notify(db,squad,'候补有空位，请及时确认',squad.leader_id);
  }
}

async function afterRosterChange(db, event, squads, squad, now) {
  const active=await result(db,"SELECT entry_rating FROM team_invitations WHERE squad_id=? AND status='accepted'",[squad.id]);
  const short=active.length<event.minimum_players;
  const over=!short && event.team_rating_cap && !canFieldLineup(active.map(i=>i.entry_rating),event.team_rating_cap);
  if (short || over) {
    const reason=short?'人数不足':'三人阵容超限';
    if (squad.state === 'confirmed') {
      await setState(db,squad,'filling',cutoff(now,event.fill_hours*60,event.deadline));
      await notify(db,squad,reason+'，请在期限内补人');
    } else if (squad.state === 'waiting' || squad.state === 'offered') {
      await setState(db,squad,'forming');
      await notify(db,squad,reason+'，重新凑齐后排队');
    }
  } else if (squad.state === 'filling') {
    await setState(db,squad,'confirmed');
    await notify(db,squad,'补人完成，已保留原名额');
  } else if (squad.state === 'forming') {
    const available = selectOffers([...squads.filter(s => s !== squad),
      {...squad,state:'waiting',queue_no:Infinity}],event.capacity,event.per_club).some(s => s.id === squad.id);
    if (available) {
      await setState(db,squad,'confirmed');
      await notify(db,squad,'队伍报名成功');
    } else {
      await db.execute('UPDATE team_settings SET next_position=next_position+1 WHERE event_id=?',[event.id]);
      squad.queue_no = ++event.next_position;
      await db.execute('UPDATE team_squads SET queue_no=? WHERE id=?',[squad.queue_no,squad.id]);
      await setState(db,squad,'waiting');
      await notify(db,squad,'已加入候补队列');
    }
  }
  await advance(db,event,squads,now);
  if (over) return '三人阵容超出 '+event.team_rating_cap+' 分，请继续补人';
}

async function eventInfo(db,id) {
  return one(db,`SELECT e.*, t.minimum_players,t.per_club,t.fill_hours,t.offer_minutes,t.next_position,
    c.ended_at,c.cancelled_at,c.double_check,EXISTS(SELECT 1 FROM team_resumptions r WHERE r.event_id=e.id) AS resumed,
    cc.club_id IS NOT NULL AS host_closed
    FROM events e JOIN team_settings t ON t.event_id=e.id
    LEFT JOIN club_closures cc ON cc.club_id=e.club_id
    LEFT JOIN event_control c ON c.event_id=e.id WHERE e.id=? AND e.format='team' FOR UPDATE`,[id]);
}

// The caller holds the event lock. Apply the same expiry rules on a manual
// cutoff as on a natural deadline, including roster cleanup and notifications.
export async function settleTeamDeadline(db,id,now) {
  const event=await eventInfo(db,id);
  if (!event) {
    const {n}=await one(db,'SELECT COUNT(DISTINCT club_id) n FROM registrations WHERE event_id=?',[id]);
    return n;
  }
  const squads=await loadTeams(db,id);
  await advance(db,event,squads,now);
  return squads.filter(s=>s.state==='confirmed').length;
}

// Optional periodic sweep. Accessing the event also runs the exact same check,
// including after a cloud container restarts.
export async function sweepTeamTimers(pool, transaction, catchUp=false) {
  let after=0, failure;
  do {
    const due = await result(pool,`SELECT DISTINCT s.event_id FROM team_squads s JOIN events e ON e.id=s.event_id
      LEFT JOIN event_control c ON c.event_id=e.id WHERE s.event_id>? AND c.ended_at IS NULL AND c.cancelled_at IS NULL AND
      (s.until_at<=NOW(3) OR (s.state IN ('forming','waiting') AND e.deadline<=NOW(3))
       ${catchUp?"OR (e.team_rating_cap>0 AND e.deadline>NOW(3) AND s.state IN ('confirmed','waiting','offered'))":""})
      ORDER BY s.event_id LIMIT 100`,[after]);
    for (const {event_id} of due) await transaction(async db => {
      const event = await eventInfo(db,event_id);
      if (event) await advance(db,event,await loadTeams(db,event_id),new Date());
    }).catch(error=>{failure??=error;});
    if(due.length<100) break;
    after=due.at(-1).event_id;
  } while(catchUp);
  if(failure) throw failure;
}

async function member(db,club,id,primaryOnly=false) {
  const player = await one(db,`SELECT p.*, ${rollingPeak} AS peak_rating_12m FROM players p WHERE p.id=? AND p.review_status='approved'
    AND (p.club_id=? OR (?=0 AND EXISTS (SELECT 1 FROM club_members cm WHERE cm.club_id=? AND cm.player_id=p.id))) FOR SHARE`,
    [id,club,Number(primaryOnly),club]);
  demand(player,primaryOnly?'仅可邀请和确认本馆主战球员':'领队须是本馆已登记的会员');
  return player;
}

async function schedule(db, event, squads, data, actor) {
  const left = squads.find(s=>s.id===Number(data.a));
  const right = squads.find(s=>s.id===Number(data.b));
  demand(left && right && left.id!==right.id && [left,right].every(s=>s.state==='confirmed'),'请选择两支不同的已报名队伍');
  const existing = await one(db,`SELECT * FROM team_duels WHERE (squad_a_id=? AND squad_b_id=?) OR (squad_a_id=? AND squad_b_id=?)`,
    [left.id,right.id,right.id,left.id]);
  if (data.duel) {
    demand(existing?.team_match_id===Number(data.duel) && existing.squad_a_id===left.id,'原对阵已变更，请刷新后调整阵容');
  } else demand(!existing,'这两支队伍已排过对抗，请刷新查看');
  const rosters = [];
  for (const squad of [left,right]) {
    const roster = await result(db,`SELECT i.player_id,i.entry_rating FROM team_invitations i
      JOIN players p ON p.id=i.player_id JOIN clubs c ON c.id=p.club_id
      WHERE i.squad_id=? AND i.status='accepted' AND p.review_status='approved' AND c.id=?
      AND (c.suspended_until IS NULL OR c.suspended_until<=NOW()) FOR SHARE`,[squad.id,squad.club_id]);
    rosters.push(new Map(roster.map(p=>[p.player_id,p.entry_rating])));
  }
  validateLineup(data.pairs,rosters[0],rosters[1],event.team_rating_cap);
  if (existing) {
    const games = await result(db,'SELECT id,a,b,status FROM matches WHERE team_match_id=? ORDER BY rubber_no FOR UPDATE',[existing.team_match_id]);
    demand(games.length===data.pairs.length,'换人不能改变盘数');
    for (const [idx,game] of games.entries()) {
      demand(data.original?.[idx]?.a===game.a && data.original?.[idx]?.b===game.b,'原阵容已变化，请刷新');
      const {a,b} = data.pairs[idx];
      if (a===game.a && b===game.b) continue;
      demand(game.status==='scheduled','仅未录分的盘次允许换人');
      await db.execute('UPDATE matches SET a=?,b=? WHERE id=?',[a,b,game.id]);
      await db.execute(`INSERT INTO score_state(match_id,revision) VALUES (?,1)
        ON DUPLICATE KEY UPDATE revision=revision+1`,[game.id]);
    }
    await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'team-lineup',?,?)",
      [actor,existing.team_match_id,JSON.stringify({before:games,after:data.pairs})]);
    await notify(db,left,'团体赛阵容已调整');
    await notify(db,right,'团体赛阵容已调整');
    return {ok:true,team_match_id:existing.team_match_id};
  }
  const tm = await result(db,'INSERT INTO team_matches(event_id,club_a_id,club_b_id,total_rubbers) VALUES (?,?,?,?)',
    [event.id,left.club_id,right.club_id,data.pairs.length]);
  await db.execute('INSERT INTO team_duels(team_match_id,squad_a_id,squad_b_id) VALUES (?,?,?)',[tm.insertId,left.id,right.id]);
  for (const [idx, pair] of data.pairs.entries()) {
    await db.execute(`INSERT INTO matches(event_id,team_match_id,rubber_no,a,b,starts_at,venue,status)
      VALUES (?,?,?,?,?,?,?,'scheduled')`,[event.id,tm.insertId,idx+1,Number(pair.a),Number(pair.b),event.starts_at,event.venue]);
  }
  await notify(db,left,'团体对阵已公布');
  await notify(db,right,'团体对阵已公布');
  return {ok:true,team_match_id:tm.insertId};
}

export async function lockTeamAppearance(db, match) {
  if (!match.team_match_id) return;
  await db.execute(`INSERT INTO player_details(player_id,team_lock_until)
    VALUES (?,DATE_ADD(NOW(3),INTERVAL 90 DAY)),(?,DATE_ADD(NOW(3),INTERVAL 90 DAY))
    ON DUPLICATE KEY UPDATE team_lock_until=COALESCE(team_lock_until,DATE_ADD(NOW(3),INTERVAL 90 DAY))`,
    [match.a,match.b]);
}

async function managedClubs(db,ctx) {
  if (!ctx.me || ctx.me.review_status!=='approved') return [];
  return result(db,`SELECT c.id,c.name FROM clubs c WHERE (c.suspended_until IS NULL OR c.suspended_until<=NOW())
    AND (?=1 OR c.owner_id=? OR EXISTS (SELECT 1 FROM club_admins a WHERE a.club_id=c.id AND a.player_id=?))
    ORDER BY c.id FOR SHARE`,[Number(ctx.isPlatformAdmin(ctx.me)),ctx.me.id,ctx.me.id]);
}

// Project only the outgoing list. Scheduling, invitations and adjudication
// still use the original player IDs inside the transaction.
function teamMembers(people,eventId,viewer,canManage) {
  const members=people.map(p=>{
    const self=p.player_id===viewer;
    if (p.published) return {...p,self};
    // An invited player may be playing on a different squad. Do not let an
    // invitation reveal the mapping of that player's public event alias.
    if (p.status==='pending') return {...p,self,nickname:'未公开昵称',entry_rating:null};
    const alias=eventAlias(eventId,p.player_id);
    return {...p,self,alias,player_id:canManage?p.player_id:alias,nickname:anonymousName(alias),
      entry_rating:canManage || self ? p.entry_rating : null};
  });
  // Ordering by account ID would also link the same lineup across events.
  if (!canManage) members.sort((a,b)=>String(a.player_id).localeCompare(String(b.player_id)));
  return members;
}

async function rosterView(db,event,squads,ctx,clubs,manager,now) {
  const id = ctx.me?.id;
  const open = !event.host_closed && !event.cancelled_at && !event.ended_at && now < event.deadline;
  const roster = await result(db,`SELECT i.squad_id,i.player_id,i.status,${visible('p.id')} published,i.entry_rating,${publicName('p')} AS nickname
    FROM team_invitations i JOIN team_squads s ON s.id=i.squad_id JOIN players p ON p.id=i.player_id
    WHERE s.event_id=? AND i.status IN ('pending','accepted') ORDER BY i.player_id`,[event.id]);
  const teams = [];
  for (const s of squads) {
    if (s.state==='out') continue;
    const invitations = roster.filter(i=>i.squad_id===s.id);
    const active = invitations.filter(i=>i.status==='accepted');
    const mine = invitations.find(i=>i.player_id===id)?.status || '';
    const leader = s.leader_id===id;
    const admin = clubs.some(c=>c.id===s.club_id);
    const fullClub = squads.filter(t=>t.club_id===s.club_id && occupied(t)).length>=event.per_club;
    const {leader_published,leader_id,leader:leaderName,...squad}=s;
    const leaderId=leader_published?leader_id:eventAlias(event.id,leader_id);
    const canView=leader || manager || admin || mine==='accepted' || s.state==='confirmed';
    const canInvite=leader && open;
    const overLimit=Boolean((leader || manager || admin || mine==='accepted') && event.team_rating_cap && active.length>=event.minimum_players &&
      !canFieldLineup(active.map(i=>i.entry_rating),event.team_rating_cap));
    teams.push({...squad,overLimit,leader_id:leaderId,leader:leader_published?leaderName:anonymousName(leaderId),
      mine, leaderAccess:leader, admin, count:active.length, fullClub,
      members:canView ? teamMembers(active,event.id,id,manager || canInvite) : [],
      pending:canInvite ? teamMembers(invitations.filter(i=>i.status==='pending'),event.id,id,true) : []});
  }
  const duels = await result(db,`SELECT tm.id,tm.status,tm.club_a_wins,tm.club_b_wins,tm.total_rubbers,
      d.squad_a_id,d.squad_b_id,a.name AS a_name,b.name AS b_name,a.club_id=b.club_id AS internal
    FROM team_matches tm JOIN team_duels d ON tm.id=d.team_match_id
    JOIN team_squads a ON a.id=d.squad_a_id JOIN team_squads b ON b.id=d.squad_b_id
    WHERE tm.event_id=? ORDER BY tm.id`, [event.id]);
  return {event,teams,duels,clubs,manager,unplayed:manager?unplayed(squads,duels):[],open,meId:id || null,rulings:await readRulings(db,event,id,manager),
    closed:now>=event.deadline, occupied:squads.filter(occupied).length,
    requireWaiver:Boolean(eventTiers[event.tier]?.requireWaiver)};
}

async function candidates(db,ctx,clubs,squads) {
  const query = ctx.urlObj.searchParams;
  const squad = squads.find(s=>s.id===Number(query.get('squad')));
  const clubId = squad ? squad.club_id : ctx.integer(query.get('club'));
  if (squad) {
    demand(squad.leader_id===ctx.me.id && squad.state!=='out','仅本队领队可邀请队员',403);
    await member(db,clubId,ctx.me.id);
  } else {
    demand(clubs.some(c=>c.id===clubId),'仅本馆管理员可选择领队',403);
  }
  const keyword = (query.get('q') || '').trim().slice(0,80);
  const number = Number(keyword.slice(3));
  const publicId = Number.isSafeInteger(number) && number>0 && keyword.toUpperCase()==='QT-'+String(number).padStart(8,'0') ? number : -1;
  const choices=await result(db,`SELECT p.id,${publicName('p')} AS nickname,${visible('p.id')} AS published FROM players p WHERE p.review_status='approved'
    AND (p.club_id=? OR (?=0 AND EXISTS (SELECT 1 FROM club_members m WHERE m.club_id=? AND m.player_id=p.id)))
    AND (LOCATE(?,${publicName('p')})>0 OR p.id=?)
    AND NOT EXISTS (SELECT 1 FROM team_invitations i WHERE i.squad_id=? AND i.player_id=p.id AND i.status IN ('pending','accepted'))
    ORDER BY nickname,p.id LIMIT 50`,[clubId,Number(Boolean(squad)),clubId,keyword,publicId,squad?.id || 0]);
  return choices.map(p=>({id:p.id,nickname:p.published?p.nickname:'未公开昵称'}));
}

// Before team_settings was introduced, players registered individually and each
// club fielded a single side. Keep its original rating and substitution rules.
async function legacyTeam(db,id,ctx,action) {
  const event = await one(db,`SELECT e.*,c.ended_at,c.cancelled_at,c.double_check,
    EXISTS(SELECT 1 FROM team_resumptions r WHERE r.event_id=e.id) AS resumed FROM events e
    LEFT JOIN event_control c ON c.event_id=e.id WHERE e.id=? AND e.format='team' FOR UPDATE`,[id]);
  demand(event,'未找到团体赛',404);
  const manager = await ctx.canOrganizeEvent(db,ctx.me,event.club_id,event.id);
  const closed = new Date()>=event.deadline;
  if (action) {
    demand(action==='finish' || isRuling(action),'本场沿用个人报名，请在赛事页操作');
    demand(manager,'需要赛事管理权限',403);
    demand(closed && !event.ended_at && !event.cancelled_at,'报名尚未截止或赛事已结束');
    return isRuling(action) ? judgeRubber(db,event,ctx,action) : finish(db,event,[],true);
  }
  const participants = await result(db,`SELECT r.player_id,${publicName('p')} AS nickname,${visible('p.id')} AS published, p.rating AS entry_rating,
    COALESCE(r.club_id,p.club_id) AS club_id,c.name AS club_name FROM registrations r
    JOIN players p ON p.id=r.player_id LEFT JOIN clubs c ON c.id=COALESCE(r.club_id,p.club_id)
    WHERE r.event_id=? ORDER BY r.player_id`,[id]);
  const sides = new Map();
  for (const p of teamMembers(participants,id,ctx.me?.id,manager)) {
    if (!p.club_id) continue;
    if (!sides.has(p.club_id)) sides.set(p.club_id,{id:p.club_id,name:p.club_name,state:'confirmed',members:[],pending:[],count:0});
    const side = sides.get(p.club_id);
    side.members.push(p);
    side.count++;
  }
  const duels = await result(db,`SELECT tm.id,tm.status,tm.club_a_wins,tm.club_b_wins,tm.total_rubbers,
    tm.club_a_id AS squad_a_id,tm.club_b_id AS squad_b_id,a.name AS a_name,b.name AS b_name
    FROM team_matches tm JOIN clubs a ON a.id=tm.club_a_id JOIN clubs b ON b.id=tm.club_b_id
    WHERE tm.event_id=? ORDER BY tm.id`,[id]);
  return {event,legacy:true,teams:[...sides.values()],duels,clubs:[],manager,open:false,
    meId:ctx.me?.id || null,closed,occupied:participants.length,rulings:await readRulings(db,event,ctx.me?.id,manager)};
}

function unplayed(squads,duels){
  const played=new Set(duels.flatMap(d=>[d.squad_a_id,d.squad_b_id]));
  return squads.filter(s=>s.state==='confirmed'&&!played.has(s.id)).map(s=>s.id).sort((a,b)=>a-b);
}

async function finish(db,event,squads,legacy=false,ctx=null) {
  const duels = await result(db,'SELECT * FROM team_matches WHERE event_id=? FOR UPDATE',[event.id]);
  demand(duels.length && duels.every(d=>d.status==='confirmed'),'请先完成所有团体对抗');
  if(!legacy){
    const entries=await result(db,`SELECT d.squad_a_id,d.squad_b_id FROM team_duels d
      JOIN team_matches m ON m.id=d.team_match_id WHERE m.event_id=? FOR UPDATE`,[event.id]);
    const missing=unplayed(squads,entries);
    const confirmed=ctx.data.confirmUnplayed??[];
    demand(Array.isArray(confirmed)&&JSON.stringify(confirmed)===JSON.stringify(missing),'请刷新并核对未出场队伍，明确确认后再结赛');
    if(missing.length)await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'finish-unplayed',?,?)",
      [ctx.me.id,event.id,JSON.stringify({squads:missing})]);
  }
  if (legacy) {
    await db.execute(`UPDATE matches SET status='void',dispute='team-majority'
      WHERE event_id=? AND team_match_id IS NOT NULL AND status='scheduled'`,[event.id]);
  }
  demand(!await one(db,"SELECT 1 FROM matches WHERE event_id=? AND status NOT IN ('confirmed','void') LIMIT 1",[event.id]),
    '仍有进行中或待确认的比赛，请先处理');
  await db.execute(`INSERT INTO event_control(event_id,ended_at) VALUES (?,NOW(3))
    ON DUPLICATE KEY UPDATE ended_at=NOW(3)`,[event.id]);
  if (legacy) {
    await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
      SELECT player_id,event_id,'团体赛已结束，请查看成绩',? FROM registrations WHERE event_id=?`,[event.title,event.id]);
  }
  for (const s of squads.filter(s=>s.state==='confirmed')) await notify(db,s,'团体赛已结束，请查看成绩');
  return {ok:true};
}

async function updateInvitation(db,event,squad,action,ctx) {
  const {me,data,integer,getPlayerGraduations} = ctx;
  const self = ['accept','decline','leave'].includes(action);
  const id = self ? me.id : integer(data.player);
  const invitation = await one(db,'SELECT status FROM team_invitations WHERE squad_id=? AND player_id=? FOR UPDATE',[squad.id,id]);
  if (action==='invite') {
    await member(db,squad.club_id,id,true);
    demand(!['pending','accepted'].includes(invitation?.status),'这名球员已收到邀请或已确认');
    await db.execute(`INSERT INTO team_invitations(squad_id,player_id) VALUES (?,?)
      ON DUPLICATE KEY UPDATE status='pending',entry_rating=NULL`,[squad.id,id]);
    await notify(db,squad,'收到团体赛邀请，请本人确认',id);
    return;
  }
  if (action==='accept') {
    demand(invitation?.status==='pending','邀请已失效，请刷新');
    demand(!eventTiers[event.tier]?.requireWaiver || data.waiver_agreed===true,'请先确认健康安全声明',400);
    const player = await member(db,squad.club_id,id,true);
    demand(!await one(db,'SELECT 1 FROM registrations WHERE event_id=? AND player_id=? FOR UPDATE',[event.id,id]),
      '同场只能代表一支队伍，请先退出原队');
    const grad = await getPlayerGraduations(db,id);
    const elig = checkDivisionEligibility(event.division,player,grad.get(id) ?? []);
    demand(elig.eligible,elig.reason);
    await db.execute(`INSERT INTO registrations(event_id,player_id,club_id,waiver_agreed,entry_rating) VALUES (?,?,?,?,?)`,
      [event.id,id,squad.club_id,data.waiver_agreed===true,elig.entryRating]);
    await db.execute("UPDATE team_invitations SET status='accepted',entry_rating=? WHERE squad_id=? AND player_id=?",
      [elig.entryRating,squad.id,id]);
    await notify(db,squad,'球员已确认，请查看队伍名单',squad.leader_id);
    return;
  }
  if (action==='decline') demand(invitation?.status==='pending','邀请已失效，请刷新');
  else if (action==='leave') demand(invitation?.status==='accepted','你尚未确认加入此队');
  else demand(action==='remove' && ['pending','accepted'].includes(invitation?.status),'名单已变化，请刷新');
  if (invitation.status==='accepted') {
    await db.execute('DELETE FROM registrations WHERE event_id=? AND player_id=?',[event.id,id]);
  }
  await db.execute("UPDATE team_invitations SET status='withdrawn' WHERE squad_id=? AND player_id=?",[squad.id,id]);
  if (self) await notify(db,squad,'球员已退出或拒绝邀请',squad.leader_id);
  else await notify(db,squad,'领队已取消你的邀请或参赛资格',id);
}

export async function teamApi(ctx) {
  const {path,method,me,transaction,data,clean,integer,canOrganizeEvent} = ctx;
  const parts = path.match(/^\/api\/team\/(\d+)(?:\/([a-z-]+))?$/);
  demand(parts,'团体赛接口不存在',404);
  const id = integer(parts[1]), action = parts[2];
  demand(method==='GET' ? !action || action==='candidates' : method==='POST' && action && action!=='candidates','团体赛操作无效',405);
  if (action) demand(me,'请先登录',401);
  return transaction(async db => {
    // Take the same global order lock as confirmation and correction, before
    // the event lock. Rulings must retain their place in a later replay.
    if (isRuling(action)) await one(db,'SELECT confirmation_order FROM rating_state WHERE id=1 FOR UPDATE');
    const event = await eventInfo(db,id);
    if (!event) return legacyTeam(db,id,ctx,action);
    const now = new Date();
    const squads = await loadTeams(db,id);
    await advance(db,event,squads,now);
    const manager = await canOrganizeEvent(db,me,event.club_id,event.id);
    const clubs = await managedClubs(db,ctx);
    if (!action) return rosterView(db,event,squads,ctx,clubs,manager,now);
    demand(!event.cancelled_at && !event.ended_at,'赛事已取消或结束');
    if (['schedule','finish'].includes(action) || isRuling(action)) {
      demand(manager,'需要赛事管理权限',403);
      demand(now>=event.deadline,'报名截止后才能安排对阵和结赛');
      if (isRuling(action)) return judgeRubber(db,event,ctx,action);
      demand(action==='finish' || !event.resumed,'补赛期间仅可完成原定盘次');
      return action==='schedule' ? schedule(db,event,squads,data,me.id) : finish(db,event,squads,false,ctx);
    }

    demand(now<event.deadline,'已过报名截止时间，无法变更名单');
    demand(!event.host_closed || ['decline','leave','withdraw','pass'].includes(action),'主办方已停业，暂停组队报名');
    if (action==='candidates') return candidates(db,ctx,clubs,squads);
    if (action==='create') {
      const club = integer(data.club), leader = integer(data.leader);
      demand(clubs.some(c=>c.id===club),'仅参赛俱乐部管理员可指定领队，停赛期不能组队',403);
      await member(db,club,leader);
      const name = clean(data.name,'队伍名称',60);
      demand(!squads.some(s=>s.club_id===club && s.name===name),'本馆队名已使用，请更换');
      const insert = await result(db,'INSERT INTO team_squads(event_id,club_id,leader_id,name) VALUES (?,?,?,?)',[id,club,leader,name]);
      await notify(db,{name,event_id:id},'你已被指定为领队，请邀请本馆球员',leader);
      return {ok:true,id:insert.insertId};
    }

    const squad = squads.find(s=>s.id===integer(data.squad));
    demand(squad && squad.state!=='out','队伍已退出或名额已过期');
    const leader = squad.leader_id===me.id;
    const admin = clubs.some(c=>c.id===squad.club_id);
    if (!['decline','leave','withdraw','pass'].includes(action)) {
      demand(await one(db,'SELECT 1 FROM clubs WHERE id=? AND (suspended_until IS NULL OR suspended_until<=NOW(3)) FOR SHARE',[squad.club_id]),'本馆正在停赛');
    }
    if (action==='leader') {
      demand(admin,'仅本馆管理员可更换领队',403);
      const id = integer(data.leader);
      await member(db,squad.club_id,id);
      await db.execute('UPDATE team_squads SET leader_id=? WHERE id=?',[id,squad.id]);
      await notify(db,squad,'本队领队已变更',squad.leader_id);
      await notify(db,squad,'你已被指定为领队，请核对名单和期限',id);
    } else if (action==='withdraw' || action==='pass') {
      demand(leader || (action==='withdraw' && admin),'需要本队领队或本馆管理权限',403);
      if (leader && !admin) await member(db,squad.club_id,me.id);
      if (action==='pass') demand(squad.state==='offered','候补确认已失效');
      await withdraw(db,squad,'本队已放弃本场名额');
      await advance(db,event,squads,now);
    } else if (action==='take') {
      demand(leader,'仅本队领队可以确认候补',403);
      await member(db,squad.club_id,me.id);
      demand(squad.state==='offered' && squad.until_at>now,'候补确认已失效');
      await setState(db,squad,'confirmed');
      await notify(db,squad,'领队已确认候补，报名成功');
    } else {
      demand(['invite','remove','accept','decline','leave'].includes(action),'团体赛操作不存在',404);
      if (action==='invite' || action==='remove') {
        demand(leader,'仅本队领队可管理队员',403);
        await member(db,squad.club_id,me.id);
      }
      await updateInvitation(db,event,squad,action,ctx);
      const message=await afterRosterChange(db,event,squads,squad,now);
      return {ok:true,state:squad.state,message};
    }
    return {ok:true,state:squad.state};
  });
}

const isRuling = action => ['judge','approve-judgment','return-judgment'].includes(action);

export function validatePartial(kind, partial, bestOf) {
  demand(['absent','retired'].includes(kind),'请指定赛前弃权或比赛中伤退',400);
  demand(Array.isArray(partial) && partial.length<=bestOf,'请核对实际局数',400);
  if (kind==='absent') {
    demand(!partial.length,'赛前弃权不能填比分',400);
    return;
  }
  demand(partial.length,'请填写中止时的真实局分',400);
  const wins=[0,0];
  for (const [index,pair] of partial.entries()) {
    demand(Array.isArray(pair) && pair.length===2 && pair.every(n=>Number.isSafeInteger(n) && n>=0 && n<10000),
      '请填写双方真实得分',400);
    const high=Math.max(...pair), low=Math.min(...pair);
    const complete=high===11 && low<=9 || high>11 && high-low===2;
    if (!complete) {
      demand(index===partial.length-1 && (high<11 || high-low<2),'请核对局分，仅最后一局可未完成',400);
    } else {
      const side=pair[0]>pair[1]?0:1;
      demand(++wins[side]<Math.ceil(bestOf/2),'已有完整胜负，请正常记分',400);
    }
  }
}

async function readRulings(db,event,viewer,manager) {
  const entries=await result(db,`SELECT r.match_id,r.kind,r.winner_side,r.partial,r.reason,r.submitted_by,
      r.judged_at,m.a,m.b
    FROM team_rulings r JOIN matches m ON m.id=r.match_id WHERE m.event_id=?`,[event.id]);
  return entries.flatMap(r=>{
    const involved=viewer===r.a || viewer===r.b;
    if (!manager && !involved && (!r.judged_at || event.tier==='T0')) return [];
    const info={match_id:r.match_id,winner_side:r.winner_side,pending:!r.judged_at};
    if (manager || involved) Object.assign(info,{kind:r.kind,partial:r.partial,reason:r.reason});
    if (manager) info.mine=r.submitted_by===viewer;
    return [info];
  });
}

async function judgeRubber(db,event,ctx,action) {
  const {me,integer,clean,data}=ctx;
  demand(event.starts_at<=new Date(),'尚未开赛，不能裁定');
  const id=integer(data.matchId,'盘次编号');
  const m=await one(db,`SELECT m.*,tm.status AS duel_status,COALESCE(ss.revision,0) AS revision
    FROM matches m JOIN team_matches tm ON tm.id=m.team_match_id AND tm.event_id=m.event_id
    LEFT JOIN score_state ss ON ss.match_id=m.id WHERE m.id=? AND m.event_id=? FOR UPDATE`,[id,event.id]);
  demand(m,'未找到本场团体对局',404);
  demand(me.id!==m.a && me.id!==m.b,'请未参加本盘的其他赛事管理员裁定',403);
  demand(data.expected===m.revision,'对阵或比分有变化，请刷新核对');
  const create=action==='judge';
  demand(create ? m.status==='scheduled' && m.duel_status==='scheduled' : m.status==='disputed',
    '仅可处理尚未录分的有效盘次或待复核裁定');
  let ruling=await one(db,'SELECT * FROM team_rulings WHERE match_id=? FOR UPDATE',[id]);
  const log=detail=>db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
    [me.id,'team-'+action,id,JSON.stringify(detail)]);
  await db.execute(`INSERT INTO score_state(match_id,revision) VALUES (?,1)
    ON DUPLICATE KEY UPDATE revision=revision+1`,[id]);
  if (create) {
    demand(!ruling,'该盘已有裁定，请刷新');
    const withdrawn=integer(data.player,'退出球员编号');
    demand([m.a,m.b].includes(withdrawn),'请在本盘双方中选择退出球员',400);
    const {kind,partial=[]}=data;
    validatePartial(kind,partial,event.best_of);
    const reason=clean(data.reason,'裁定原因',150);
    ruling={kind,partial,reason,winner_side:withdrawn===m.a?1:0,submitted_by:me.id};
    await db.execute(`INSERT INTO team_rulings(match_id,kind,partial,reason,winner_side,submitted_by)
      VALUES (?,?,?,?,?,?)`,[id,kind,JSON.stringify(partial),reason,ruling.winner_side,me.id]);
    await log(ruling);
    if (event.double_check) {
      await db.execute("UPDATE matches SET status='disputed',dispute='team-pending' WHERE id=?",[id]);
      return {ok:true,pending:true,message:'待另一位管理员复核'};
    }
  } else {
    demand(ruling && !ruling.judged_at,'裁定已处理，请刷新');
    if (action==='return-judgment') {
      await log({...ruling,returnedBecause:clean(data.reason,'退回理由',150)});
      await db.execute('DELETE FROM team_rulings WHERE match_id=?',[id]);
      const stopped=m.duel_status==='confirmed';
      await db.execute('UPDATE matches SET status=?,dispute=? WHERE id=?',
        [stopped?'void':'scheduled',stopped?'team-majority':null,id]);
      return {ok:true,message:stopped?'胜负已定，已停打':'裁定已退回'};
    }
    demand(me.id!==ruling.submitted_by,'请另一位赛事管理员复核',403);
    await log({submittedBy:ruling.submitted_by,revision:m.revision});
  }
  // Keep the match outside confirmed results. Only the separate ruling has
  // an order, so a correction never feeds partial scores into player Elo.
  await db.execute('UPDATE rating_state SET confirmation_order=confirmation_order+1 WHERE id=1');
  await db.execute(`UPDATE team_rulings SET ruling_order=(SELECT confirmation_order FROM rating_state WHERE id=1),
    judged_by=?,judged_at=NOW(3) WHERE match_id=?`,[me.id,id]);
  const finalized=await one(db,'SELECT ruling_order AS confirmed_order,judged_at AS confirmed_at FROM team_rulings WHERE match_id=?',[id]);
  await db.execute("UPDATE matches SET status='void',dispute='team-judged' WHERE id=?",[id]);
  await settleTeamRubber(db,{...m,...finalized},event);
  if (ruling.kind==='retired') await lockTeamAppearance(db,m);
  for (const player of [m.a,m.b]) {
    const won=player===(ruling.winner_side===0?m.a:m.b);
    await db.execute('INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,?,?)',
      [player,event.id,'团体赛裁定已生效',event.title+' · 第 '+m.rubber_no+' 盘，'+(won?'本队':'对方')+'获胜。本盘不计个人成绩，请在队伍与对阵核对。']);
  }
  return {ok:true,message:'裁定已生效'};
}

// Count only rulings already in force at this point in a replay. A ruling is
// not a player result, so it never creates a match score or individual points.
export async function settleTeamRubber(db, match, event) {
  const bestOf = event?.best_of ?? 3;
  const refTime = match.confirmed_at ?? new Date();
  if (match.team_match_id) {
    const tm = await one(db, `SELECT tm.*, d.squad_a_id FROM team_matches tm
      LEFT JOIN team_duels d ON tm.id=d.team_match_id WHERE tm.id=? FOR UPDATE`, [match.team_match_id]);
    if (tm) {
      const rubbers = await result(
        db,
        `SELECT m.id,m.games,r.winner_side FROM matches m
         LEFT JOIN team_rulings r ON r.match_id=m.id AND r.ruling_order IS NOT NULL
         WHERE m.team_match_id=? AND (m.status='confirmed' OR r.match_id IS NOT NULL)
           AND (?=1 OR COALESCE(m.confirmed_order,r.ruling_order)<=?) ORDER BY m.rubber_no,m.id`,
        [tm.id, Number(event?.tier === 'T0'), match.confirmed_order]
      );
      let aWins = 0;
      let bWins = 0;
      for (const r of rubbers) {
        const w = r.winner_side ?? winner(r.games, bestOf);
        if (w === 0) aWins++;
        else if (w === 1) bWins++;
      }
      const majority = Math.ceil(tm.total_rubbers / 2);
      const decided = aWins >= majority || bWins >= majority;
      if (tm.squad_a_id) {
        // Never discard a score that has already been reported or confirmed.
        if (decided) {
          await db.execute("UPDATE matches SET status='void',dispute='team-majority' WHERE team_match_id=? AND status='scheduled'", [tm.id]);
        } else {
          await db.execute("UPDATE matches SET status='scheduled',dispute=NULL WHERE team_match_id=? AND status='void' AND dispute='team-majority'", [tm.id]);
        }
      }
      if (tm.club_a_id === tm.club_b_id || event?.tier === 'T0') {
        await db.execute(`UPDATE team_matches SET club_a_wins=?,club_b_wins=?,winner_club_id=?,status=?,confirmed_at=? WHERE id=?`,
          [aWins,bWins,decided ? (aWins >= majority ? tm.club_a_id : tm.club_b_id) : null,
            decided ? 'confirmed' : 'scheduled',decided ? refTime : null,tm.id]);
      } else if (tm.status === 'scheduled' && decided) {
        const clubRows = await result(
          db,
          'SELECT id, team_elo FROM clubs WHERE id IN (?,?) ORDER BY id FOR UPDATE',
          [Math.min(tm.club_a_id, tm.club_b_id), Math.max(tm.club_a_id, tm.club_b_id)]
        );
        const clubA = clubRows.find(c => c.id === tm.club_a_id);
        const clubB = clubRows.find(c => c.id === tm.club_b_id);
        const aWonTeam = aWins >= majority;
        const winnerClub = aWonTeam ? clubA : clubB;
        const loserClub = aWonTeam ? clubB : clubA;
        const delta = clubTeamEloDelta(winnerClub.team_elo, loserClub.team_elo);
        const aAfter = aWonTeam ? clubA.team_elo + delta : clubA.team_elo - delta;
        const bAfter = aWonTeam ? clubB.team_elo - delta : clubB.team_elo + delta;

        await db.execute('UPDATE clubs SET team_elo = CASE WHEN id=? THEN ? ELSE ? END WHERE id IN (?,?)', [tm.club_a_id, aAfter, bAfter, tm.club_a_id, tm.club_b_id]);
        await db.execute(
          `UPDATE team_matches
           SET club_a_wins=?, club_b_wins=?, winner_club_id=?,
               club_a_elo_before=?, club_a_elo_after=?,
               club_b_elo_before=?, club_b_elo_after=?,
               status='confirmed', confirmed_at=?
           WHERE id=?`,
          [aWins, bWins, winnerClub.id, clubA.team_elo, aAfter, clubB.team_elo, bAfter, refTime, tm.id]
        );
      } else {
        await db.execute('UPDATE team_matches SET club_a_wins=?, club_b_wins=? WHERE id=?', [aWins, bWins, tm.id]);
      }
    }
  }
}

// Only inspect the final result after all affected ratings have been replayed.
// A temporary tie halfway through a replay must never reopen another duel.
export async function resumeTeamAfterReview(db,event,match,actor) {
  if (!match.team_match_id) return;
  const state = await one(db,`SELECT ec.ended_at,ec.cancelled_at,tm.status,r.event_id AS prior
    FROM team_matches tm JOIN event_control ec ON ec.event_id=tm.event_id
    LEFT JOIN team_resumptions r ON r.event_id=ec.event_id
    WHERE tm.id=? AND tm.event_id=? FOR UPDATE`,[match.team_match_id,event.id]);
  if (!state || state.cancelled_at || state.status==='confirmed' || (!state.ended_at && !state.prior)) return;
  await db.execute(`UPDATE matches SET status='scheduled',dispute=NULL
    WHERE team_match_id=? AND status='void' AND dispute='team-majority'`,[match.team_match_id]);
  demand(await one(db,"SELECT 1 FROM matches WHERE team_match_id=? AND status IN ('scheduled','reported') LIMIT 1",[match.team_match_id]),
    '未找到可补赛的盘次，请核对原始赛程');
  const staff=state.ended_at ? await result(db,'SELECT * FROM officials WHERE event_id=? FOR UPDATE',[event.id]) : [];
  await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'team-resume',?,?)",
    [actor,event.id,JSON.stringify({duel:match.team_match_id,match:match.id,previousEnd:state.ended_at,expiredStaff:staff})]);
  if (state.ended_at) {
    // Their grants expired at the first finish. Preserve the audit above and
    // require fresh grants for this session rather than reviving old rights.
    if (staff.length) await db.execute('DELETE FROM officials WHERE event_id=?',[event.id]);
    await db.execute(`INSERT INTO team_resumptions(event_id,original_end,approved_by) VALUES (?,?,?)
      ON DUPLICATE KEY UPDATE reopened_at=NOW(3),approved_by=?`,[event.id,state.ended_at,actor,actor]);
    await db.execute('UPDATE event_control SET ended_at=NULL WHERE event_id=?',[event.id]);
  }
  const awards=await one(db,'SELECT 1 FROM qp_awards WHERE event_id=? LIMIT 1',[event.id]);
  await db.execute(`INSERT INTO notices(player_id,event_id,title,detail)
    SELECT u.player_id,?,'团体赛改判后需补赛',? FROM (
      SELECT player_id FROM registrations WHERE event_id=?
      UNION SELECT leader_id FROM team_squads WHERE event_id=? AND state='confirmed'
      UNION SELECT owner_id FROM clubs WHERE id=? AND owner_id IS NOT NULL
      UNION SELECT player_id FROM club_admins WHERE club_id=?
    ) u`,[event.id,event.title+' · 请核对恢复的盘次，原临时授权已失效。'+(awards?'原赛季分保留，补赛后请主办方核对名次。':''),
      event.id,event.id,event.club_id,event.club_id]);
}
