import {cleanPublicImage} from './features/public-image.js';
import {stableToken,wechatPost} from './features/wechat-api.js';
import {clubDirectory} from './features/directory.js';
import { linkIdentity, needsPhoneConfirmation } from './features/identity.js';
import { historyFor, nationalRank, playerStats, publicName, rankings } from './features/rankings.js';
import {active,consent,policy,policyStatus,privacy,validateConsent} from './features/privacy.js';
import {purgeExpiredEvidence} from './features/retention.js';
import {moderate,nicknameApproval} from './features/moderation.js';
import {eventAlias,eventPlayer,initializeEventIdentity,maskMatch} from './features/event-identity.js';
import { visible as isPublic, cardName, photoRef,acceptedPolicy,regionAllowed,playerCity,hasPlatformRole,isPlatformAdmin } from './features/public.js';
import { awardSheet, awardCases, reviewAwards, authorizeAwards, checkPlacementLimits, reconcileManualAwards } from './features/awards.js';
import {teamApi,hasTeamLock,resumeTeamAfterReview,settleTeamRubber,teamResultSql} from './features/team.js';
import { rollingPeak, rememberMatchClubs, hostedActivity, playerActivity, clubEventTotals } from './features/club-scores.js';
import { changePenalty, penaltyList } from './features/club-penalties.js';
import {drawApi,refreshDrawResults} from './features/draw.js';
import {eventApi,releaseExpired,eventReminders,saveAccess,checkAccess,checkHostOpen,publication,recordPublisher,advanceWaitlist,eventFee} from './features/event.js';
import {settings as drawSettings} from './features/draw-engine.js';
import {communityApi,flagReview,reviewPlayers} from './features/community.js';
import {scoreContexts,numberOf,officialApi,scoreRights,scoreContext,applyScore,manualExitActions,applyManualExit} from './features/official.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createDatabasePool } from './database.js';
import { beginUpgrade, finishUpgrade } from './scripts/verify-upgrade.js';
import { createTeamSettings, enableSameClubDuels, sweepTeamTimers, lockTeamAppearance } from './features/team.js';
import {
  nextLivePair,
  QR_MIN,
  QR_MAX,
  RD_INIT,
  BEST_N_EVENTS,
  TRANSFER_COOLDOWN_DAYS,
  winner,
  calculateQrMatch,
  repeatDecayFactor,
  effectiveEntryRating,
  ratingConfidence,
  divisions,
  findDivision,
  checkDivisionEligibility,
  eventTiers,
  eventFormats,
  qpPlacements,
  qpForPlacement,
  seasonQpTotal,
  computeClubScores,
  startingLevels,
  ratingLevels,
  ratingProgress,
  ratingGuide,
} from './rules.js';

import {checkServer, checkGateway} from './guard.js';
import { fail, publicError, installFatalGuard, connectionFailure } from './features/errors.js';
let pool;
const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const sessionAge = 7 * 86400;
const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
const rows = async (db, sql, args = []) => (await db.execute(sql, args))[0];
const row = async (db, sql, args = []) => (await rows(db, sql, args))[0];

const clean = (value, label, max = 100) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(400, `请输入有效的${label}`);
  return value.trim();
};
const optionalClean = (value, max = 100) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) fail(400, `输入内容不可超过 ${max} 字`);
  return trimmed;
};
const integer = (value, label = '有效编号或人数') => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) fail(400, `请输入${label}`);
  return n;
};
const nonNegInt = (value, fallback = 0) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 2147483647) fail(400, '请输入有效的非负整数');
  return n;
};
const date = value => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(400, '请输入有效时间');
  return new Date(value);
};
const checkGames = (games, bestOf = 3) => {
  if (winner(games, bestOf) === null) fail(400, `请输入有效的${bestOf === 5 ? '五局三胜' : '三局两胜'}比分`);
  return JSON.stringify(games);
};

function application(data) {
  const name = clean(data.real_name, '姓名', 40);
  const phone = clean(data.phone, '手机号', 11);
  if (!/^1[3-9][0-9]{9}$/.test(phone)) fail(400, '请输入 11 位手机号');
  const points = Number(data.initial_rating);
  if (!startingLevels.some(level => level.points === points)) fail(400, '请选择初始积分档');
  const gender = data.gender === 'F' ? 'F' : 'M';
  const city = optionalClean(data.city, 40) ?? '未填写';
  return { name, phone, points, gender, city };
}

async function transaction(run, borrowed) {
  const db = borrowed ?? await pool.getConnection();
  let reusable = true;
  try {
    await db.beginTransaction();
    const result = await run(db);
    await db.commit();
    return result;
  } catch (error) {
    // A closed connection may reject rollback as well. Preserve the original
    // failure so the client knows a commit may have reached the database.
    try { await db.rollback(); }
    catch { reusable = false; }
    if (['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT'].includes(error?.code))
      fail(409,'有其他操作正在处理，本次未完成，请刷新后重试');
    throw error;
  } finally {
    if (!borrowed) {
      if (reusable) db.release();
      else db.destroy();
    }
  }
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '请使用 JSON');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > (/^\/api\/(community|official|event)\//.test(req.url) ? 750000 : 32768)) fail(413, '请求过大');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    return data;
  } catch {
    fail(400, '请求格式错误');
  }
}

async function issueSession(req, res, playerId) {
  const token = randomBytes(32).toString('hex');
  await pool.execute('INSERT INTO sessions VALUES (?,?,DATE_ADD(NOW(3), INTERVAL ? SECOND))', [digest(token), playerId, sessionAge]);
  if (req.headers['x-club-client'] === 'miniprogram') return { ok: true, sessionToken: token };
  res.setHeader('Set-Cookie', `club_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionAge}${secure}`);
  return { ok: true };
}

// Recheck current authority and the session before committing or releasing any result.
// Taking a player lock before a match/club transaction would invert its lock order.
// Privacy changes and admin transfers lock their own participants separately.
function requestTransaction(me,sessionHash,method,path) {
  if (method!=='POST' || !isPlatformAdmin(me) || path.startsWith('/api/privacy/') ||
      ['/api/auth/wechat','/api/logout','/api/login','/api/register','/api/identity/link',
        '/api/community/add-admin','/api/community/remove-admin'].includes(path)) return transaction;
  return (run,borrowed)=>transaction(async db=>{
    const result=await run(db);
    const actor=await row(db,'SELECT admin,role,review_status FROM players WHERE id=? FOR SHARE',[me.id]);
    const privacy=await row(db,'SELECT age_band,policy,closed_at FROM player_privacy WHERE player_id=? FOR SHARE',[me.id]);
    if (!isPlatformAdmin({...actor,...privacy}) ||
        !await row(db,'SELECT 1 FROM sessions WHERE player_id=? AND token_hash=? AND expires_at>NOW(3) FOR SHARE',[me.id,sessionHash]))
      fail(403,'平台权限已变更，请刷新后重试');
    return result;
  },borrowed);
}

// A suspended assignment still exists and still requires handover before leaving.
async function clubAuthority(db, clubId, me, lock = false) {
  const suffix = lock ? ' FOR SHARE' : '';
  const club = await row(db, 'SELECT owner_id,name FROM clubs WHERE id=?' + suffix, [clubId]);
  if (!club) fail(404, '俱乐部不存在');
  const delegates = await rows(db, 'SELECT player_id FROM club_admins WHERE club_id=?' + suffix, [clubId]);
  const assigned=club.owner_id===me.id || delegates.some(d=>d.player_id===me.id);
  const enabled=me.review_status==='approved';
  return {
    assigned,
    manager: assigned && enabled,
    canRevoke: (club.owner_id === me.id && enabled) || isPlatformAdmin(me),
    vacant: club.owner_id == null && !delegates.length,
    ownerId: club.owner_id,
    clubName: club.name,
  };
}

async function canOrganizeEvent(db, me, clubId, eventId=null) {
  if (!me) return false;
  if (isPlatformAdmin(me)) return true;
  if(me.review_status!=='approved') return false;
  if (clubId && await row(db,`SELECT 1 FROM clubs c LEFT JOIN event_host_history h ON h.event_id=?
    JOIN city_grants g ON g.province=COALESCE(h.province,c.province) AND g.city=COALESCE(h.city,c.city)
    WHERE c.id=? AND g.player_id=? AND g.expires_at>NOW(3) FOR SHARE`,[eventId,clubId,me.id])) return true;
  return Boolean(clubId && (await clubAuthority(db,clubId,me,true)).manager);
}

async function managedIds(me) {
  if(me.review_status!=='approved') return [];
  const clubs = await rows(pool,
    `SELECT id FROM clubs WHERE owner_id=? UNION SELECT club_id AS id FROM club_admins WHERE player_id=?
       UNION SELECT c.id FROM clubs c JOIN city_grants g ON c.province=g.province AND c.city=g.city
         WHERE g.player_id=? AND g.expires_at>NOW(3)`,
    [me.id, me.id, me.id]);
  return clubs.map(c => c.id);
}

async function removeDelegate(db, clubId, playerId) {
  const [removed] = await db.execute('DELETE FROM club_admins WHERE club_id=? AND player_id=?', [clubId, playerId]);
  if (!removed.affectedRows) return false;
  await db.execute(`UPDATE players SET role='player' WHERE id=? AND role='club_admin'
      AND NOT EXISTS (SELECT 1 FROM clubs WHERE owner_id=?)
      AND NOT EXISTS (SELECT 1 FROM club_admins WHERE player_id=?)`, [playerId, playerId, playerId]);
  return true;
}

async function changeDelegate(db, me, clubId, playerId, grant) {
  // Either administrator can be the other's delegate, even for different clubs.
  const participants = await rows(db, 'SELECT id,club_id,review_status FROM players WHERE id IN (?,?) ORDER BY id FOR UPDATE',
    [Math.min(me.id,playerId), Math.max(me.id,playerId)]);
  const target = participants.find(p=>p.id===playerId);
  if (!target) fail(404, '球友不存在');
  const club = await row(db, 'SELECT id,suspended_until FROM clubs WHERE id=? FOR UPDATE', [clubId]);
  const auth = await clubAuthority(db,clubId,me,true);
  if (!auth.canRevoke) fail(403, '没有此俱乐部的管理权限');
  if (playerId === auth.ownerId) fail(409, '请先进行负责人交接');
  if (grant) {
    if (club.suspended_until && club.suspended_until>new Date()) fail(403,'停赛期间不能新增管理员，可撤销原授权');
    if (target.review_status !== 'approved' || !await row(db,'SELECT 1 FROM club_members WHERE club_id=? AND player_id=? FOR SHARE',[clubId,playerId])) fail(409, '只能指定本俱乐部已登记的成员');
    if (await row(db, 'SELECT 1 FROM club_admins WHERE club_id=? AND player_id=? FOR UPDATE',[clubId,playerId])) fail(409, '该成员已是管理员');
    await db.execute('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,?,?)', [clubId,playerId,me.id]);
    const [nominations]=await db.execute(`SELECT id,author FROM casework WHERE kind='nominate'
      AND object_id=? AND status='pending' AND payload->>'$.target'=? FOR UPDATE`,[clubId,String(playerId)]);
    for(const n of nominations){
      await db.execute("UPDATE casework SET status='approved',reply='已直接授权',handler=?,handled_at=NOW(3) WHERE id=?",[me.id,n.id]);
      await db.execute("INSERT INTO notices(player_id,title,detail) VALUES (?,'提名已办结','候选人已获得管理权限')",[n.author]);
    }
    await db.execute("UPDATE players SET role='club_admin' WHERE id=? AND role='player' AND admin=0", [playerId]);
  } else if (!await removeDelegate(db,clubId,playerId)) fail(409, '该成员未被指定为管理员');
  await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',[me.id,grant?'grant':'revoke',clubId,JSON.stringify({playerId})]);
  await db.execute('INSERT INTO notices(player_id,title,detail) SELECT ?,?,name FROM clubs WHERE id=?',[playerId,grant?'已获本馆管理权限':'本馆管理权限已撤销',clubId]);
  return { ok: true };
}

async function requestMembership(db, applicantId, clubId) {
  const player = await row(db, 'SELECT * FROM players WHERE id=? FOR UPDATE', [applicantId]);
  if (player.review_status !== 'approved') fail(403, '请先完成参赛登记或处理复核');
  const club = await row(db, 'SELECT id,name FROM clubs WHERE id=?', [clubId]);
  if (!club) fail(404, '俱乐部不存在');
  if(await row(db,'SELECT 1 FROM club_closures WHERE club_id=? FOR SHARE',[clubId])) fail(409,'组织已停业');
  if (await row(db,'SELECT 1 FROM club_members WHERE player_id=? AND club_id=?',[applicantId,clubId])) fail(409,'已是本馆会员');
  if (await row(db, "SELECT id FROM club_requests WHERE applicant_id=? AND kind='join' AND status='pending' AND club_id=? FOR UPDATE", [applicantId,clubId])) {
    fail(409, '已有入会申请，请在「我的」查看或撤回');
  }
  const [saved] = await db.execute("INSERT INTO club_requests(applicant_id,kind,club_id,name) VALUES (?,'join',?,?)",
    [applicantId, clubId, club.name]);
  return { id: saved.insertId, status: 'pending' };
}

async function listClubRequests(me,{status,clubId,scope,page}={}) {
  const conditions=[],args=[];
  if(status){conditions.push('r.status=?');args.push(status);}
  if(clubId){conditions.push('r.club_id=?');args.push(clubId);}
  if(scope==='history'){conditions.push("r.applicant_id=? AND r.status<>'pending'");args.push(me.id);}
  const requests = await rows(pool,
    `SELECT r.id,r.kind,r.name,r.status,r.applicant_id,r.club_id,r.reason,r.details,r.created_at,
            ${publicName('p')} nickname,${playerCity('p')},
            (r.status='pending' AND ? AND (CASE
              WHEN r.kind='create' THEN ?
              WHEN c.owner_id IS NULL AND NOT EXISTS (SELECT 1 FROM club_admins WHERE club_id=r.club_id) THEN ?
              ELSE c.owner_id <=> ? OR EXISTS (SELECT 1 FROM club_admins WHERE club_id=r.club_id AND player_id=?)
            END)) AS canReview
     FROM club_requests r JOIN players p ON r.applicant_id=p.id LEFT JOIN clubs c ON c.id=r.club_id
     WHERE (r.applicant_id=? OR r.status='pending') ${conditions.length?'AND '+conditions.join(' AND '):''}
     HAVING r.applicant_id=? OR canReview=1 ORDER BY r.id DESC${page?.sql||''}`,
    [me.review_status==='approved'||isPlatformAdmin(me),isPlatformAdmin(me),isPlatformAdmin(me),me.id,me.id,me.id,...args,me.id]);
  return requests.map(r => {
    const mine = r.applicant_id === me.id;
    const canReview = Boolean(r.canReview && !mine);
    const canContact = canReview && me.review_status==='approved' && r.kind==='create' && r.details?.shareContact===true;
    return {...r,mine,canReview,canContact};
  });
}

async function decideClubRequest(db, me, id, action, data) {
  const info = await row(db, 'SELECT applicant_id FROM club_requests WHERE id=?', [id]);
  if (!info) fail(404, '申请不存在');
  const player = await row(db, 'SELECT * FROM players WHERE id=? FOR UPDATE', [info.applicant_id]);
  const r = await row(db, 'SELECT * FROM club_requests WHERE id=? FOR UPDATE', [id]);
  if (r.status !== 'pending') fail(409, '申请已处理，请刷新');
  let allowed = isPlatformAdmin(me);
  if (r.kind === 'join') {
    const auth = await clubAuthority(db, r.club_id, me, true);
    r.name=auth.clubName;
    allowed = auth.manager || (auth.vacant && isPlatformAdmin(me));
  }
  if (action === 'cancel' ? player.id !== me.id : (!allowed||player.id===me.id)) fail(403, '没有权限处理此申请');
  const status = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' }[action];
  const reason = action === 'reject' ? clean(data.reason, '退回原因', 300) : null;
  let clubId = r.club_id;
  if (action === 'approve') {
    if (player.review_status !== 'approved') fail(409, '请先完成申请人的参赛资料复核');
    if (r.kind === 'create') {
      const d = r.details;
      if (await row(db, 'SELECT id FROM clubs WHERE name=? AND province=? AND city=? AND district=? FOR UPDATE', [r.name,d.province,d.city,d.district])) fail(409, '已有同名俱乐部，请退回改名');
      const [created] = await db.execute(
        `INSERT INTO clubs (name,org_type,province,city,district,address,table_count,owner_id) VALUES (?,?,?,?,?,?,?,?)`,
        [r.name,d.orgType==='venue'?'venue':'club',d.province,d.city,d.district,d.address,d.tableCount,player.id]);
      clubId = created.insertId;
      await db.execute('INSERT INTO founders(club_id,player_id) VALUES (?,?)',[clubId,player.id]);
      await db.execute('UPDATE clubs SET verified=0 WHERE id=?',[clubId]);
      await db.execute('INSERT INTO club_details (club_id,kind) VALUES (?,?)',[clubId,d.orgType==='partner'?'association':d.orgType]);
      if (player.role === 'player' && !player.admin) {
        await db.execute("UPDATE players SET role='club_admin' WHERE id=?", [player.id]);
      }
    }
    if(await row(db,'SELECT 1 FROM club_closures WHERE club_id=? FOR SHARE',[clubId])) fail(409,'组织已停业');
    await db.execute('INSERT INTO club_members(club_id,player_id) VALUES (?,?)',[clubId,player.id]);
  }
  await db.execute('INSERT INTO notices(player_id,title,detail) VALUES (?,?,?)',[player.id,r.name,
    action==='approve'?'已通过，可在俱乐部页选择主战':(reason || '申请已撤回')]);
  await db.execute('UPDATE club_requests SET status=?,reason=?,club_id=?,reviewer_id=?,decided_at=NOW(3) WHERE id=?',
    [status,reason,clubId,me.id,id]);
  return { status, club_id: clubId };
}

// Dates in SQL are UTC. The season changes at midnight in Beijing, even if the
// service stays up across New Year. The legacy is_active flag is not a clock.
async function seasonForTime(db, when = new Date()) {
  const sql = `SELECT * FROM seasons WHERE ? BETWEEN starts_at AND ends_at
               ORDER BY is_active DESC, starts_at DESC, id DESC LIMIT 1`;
  let season = await row(db, sql, [when]);
  if (!season) {
    const offset = 8 * 3600000;
    const year = new Date(when.getTime() + offset).getUTCFullYear();
    if (year < 1001 || year > 9999) fail(400, '开赛日期超出支持范围');
    const first = new Date(Date.UTC(year, 0, 1) - offset);
    const last = new Date(Date.UTC(year + 1, 0, 1) - offset - 1);
    await db.execute(
      `INSERT INTO seasons(code,name,starts_at,ends_at,best_n)
       VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE code=seasons.code`,
      [year + '-S1', year + ' 全国赛季', first, last, BEST_N_EVENTS]
    );
    season = await row(db, sql + ' FOR SHARE', [when]);
    if (!season) fail(409, '赛季时间范围存在冲突，请联系平台核对');
  }
  const now = new Date();
  return { ...season, is_active: season.starts_at <= now && season.ends_at >= now };
}

// The caller holds the event row lock through validation and all writes. Check
// the final standings so a batch can also replace a champion in either order.
async function awardSeasonPoints(db,event,live,data,actor,approved=false) {
  const { id, tier, format } = event;
  if (!eventTiers[tier]?.qp) fail(400, 'T0 馆内练球不发赛季分');
  const starts = live?.opened_at ?? event.starts_at;
  if (starts > new Date()) fail(409, '比赛尚未开始，不能颁发赛季分');
  const list = data.awards ?? [data];
  if (!Array.isArray(list) || !list.length) fail(400, '请提供获奖选手列表');
  const changes = new Map();
  for (const item of list) {
    const player = integer(item?.player_id, '选手编号');
    if (item.placement!=='withdraw' && !qpPlacements.some(p => p.code === item.placement && Object.hasOwn(eventTiers[tier].qp,p.code)))
      fail(400, '本场不支持该名次档位');
    if (changes.has(player)) fail(400, '同一选手只能提交一个名次');
    changes.set(player, item.placement);
  }

  const team = format === 'team';
  const matches = await rows(db,
    `SELECT m.status, m.a, m.b, t.status AS team_status, t.club_a_id, t.club_b_id
     FROM matches m LEFT JOIN team_matches t ON t.id=m.team_match_id
     WHERE m.event_id=? AND m.status <> 'void'`, [id]);
  const played = new Map();
  for (const match of matches) {
    // A clinched team match may have an unplayed final rubber.
    if (team && match.team_status === 'confirmed' && match.status === 'scheduled') continue;
    if (match.status !== 'confirmed' || (team && match.team_status !== 'confirmed')) {
      fail(409, '还有未完成的对阵或待确认比分，请先核对赛果');
    }
    // A player's current club may have changed since the original lineup.
    for (const [player, club] of [[match.a,match.club_a_id], [match.b,match.club_b_id]]) {
      if (team && played.has(player) && played.get(player) !== club) fail(409, '请先核对团体参赛归属');
      played.set(player, club);
    }
  }
  const roster = await rows(db, 'SELECT player_id, club_id FROM registrations WHERE event_id=?', [id]);
  const clubs = new Map(roster.map(r => [r.player_id, r.club_id]));
  const prior = await rows(db, 'SELECT player_id,placement,season_id FROM qp_awards WHERE event_id=?', [id]);
  const standings = new Map(prior.map(p => [p.player_id, p.placement]));
  for (const [player,place] of changes) {
    if (place==='withdraw') {
      if (!standings.delete(player)) fail(409,'没有可撤销的名次，请刷新后核对');
      continue;
    }
    if (!clubs.has(player)) fail(400, '仅可为本场已报名选手颁发赛季分');
    if (!played.has(player)) fail(409, '仅可为本场已有确认赛果的选手颁发赛季分');
    standings.set(player, place);
  }

  const podium = new Map();
  for (const [player, place] of standings) {
    if (place !== 'champion' && place !== 'runner_up') continue;
    const competitor = team ? played.get(player) ?? clubs.get(player) : player;
    if (!competitor) fail(409, '请先核对团体参赛归属');
    if (podium.has(place) && podium.get(place) !== competitor) {
      fail(409, '本场' + (place === 'champion' ? '冠军' : '亚军') + '已登记，请核对原名次');
    }
    podium.set(place, competitor);
  }
  if (team && podium.has('champion') && podium.get('champion') === podium.get('runner_up')) {
    fail(409, '同队不能同时登记为冠军和亚军');
  }
  if (!team) checkPlacementLimits(standings,fail);
  const outcome=await authorizeAwards(db,{event,live,prior,changes,data,actor,approved,fail,clean,rows,row,digest});
  if(outcome)return outcome;

  // Keep previously posted awards in their original season. For old unpublished
  // results ignore any preassigned season based on the date of publication.
  const withdrawn=approved && !prior.length && await row(db,
    "SELECT 1 FROM operations WHERE action='withdraw-qp' AND target=? LIMIT 1",[id]);
  const seasonId = prior[0]?.season_id ?? (withdrawn ? event.season_id : null) ?? (await seasonForTime(db, starts)).id;
  if (prior.some(p => p.season_id !== seasonId)) fail(409, '已有名次跨赛季，请联系平台核对');
  if (event.season_id !== seasonId) await db.execute('UPDATE events SET season_id=? WHERE id=?', [seasonId, id]);
  for (const [player, place] of changes) {
    if (place==='withdraw') {
      await db.execute('DELETE FROM qp_awards WHERE event_id=? AND player_id=?',[id,player]);
      await db.execute("INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,'赛季名次已撤销',?)",
        [player,id,event.title+' · 经平台复核，本场名次和对应赛季分已撤销。']);
      continue;
    }
    const points = qpForPlacement(tier, place);
    await db.execute(
      `INSERT INTO qp_awards (season_id, event_id, player_id, track, placement, points)
       VALUES (?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE placement=?, points=?, track=?`,
      [seasonId, id, player, event.division, place, points, place, points, event.division]
    );
    const old=prior.find(p=>p.player_id===player)?.placement;
    if(old!==place)await db.execute("INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,'赛季名次已更新',?)",
      [player,id,event.title+' · '+qpPlacements.find(p=>p.code===place).label+' · '+points+' 分']);
  }
  return { ok: true };
}

async function getPlayerGraduations(db, playerId = null) {
  const args = playerId ? [playerId] : [];
  const where = playerId ? 'AND q.player_id=?' : '';
  const list = await rows(
    db,
    `SELECT q.player_id, q.track, count(*) AS titles
     FROM qp_awards q
     JOIN events e ON e.id = q.event_id
     WHERE q.placement = 'champion' AND e.tier IN ('T2','T3','T4','T5') ${where}
     GROUP BY q.player_id, q.track
     HAVING count(*) >= 2`,
    args
  );
  const map = new Map();
  for (const r of list) {
    if (!map.has(r.player_id)) map.set(r.player_id, []);
    map.get(r.player_id).push(r.track);
  }
  return map;
}

async function loadClubsWithScores(db, filters = {}) {
  const clubRows = await rows(db, `SELECT c.*,(SELECT closed_at FROM club_closures WHERE club_id=c.id) closed_at,d.kind,d.certified,d.intro,${photoRef('cover')} cover,
    (SELECT COUNT(*) FROM club_members cm WHERE cm.club_id=c.id) AS member_count,
    (SELECT COUNT(*) FROM events e LEFT JOIN event_control ec ON ec.event_id=e.id
      WHERE e.club_id=c.id AND ec.cancelled_at IS NULL) AS all_events,
    (SELECT COUNT(*) FROM events e LEFT JOIN event_control ec ON ec.event_id=e.id
      LEFT JOIN live_sessions ls ON ls.event_id=e.id LEFT JOIN draw_events d ON d.event_id=e.id
      WHERE e.club_id=c.id AND ec.cancelled_at IS NULL AND COALESCE(ec.ended_at,ls.ended_at,d.ended_at) IS NULL) AS upcoming_events
    FROM clubs c LEFT JOIN club_details d ON d.club_id=c.id ORDER BY c.id`);
  const memberRows = await rows(
    db,
    `SELECT p.id, p.club_id, p.rating, p.rd, p.gender
     FROM players p JOIN club_members cm ON cm.club_id=p.club_id AND cm.player_id=p.id
     WHERE p.review_status='approved' AND EXISTS (
       SELECT 1 FROM rating_ledger l JOIN matches m ON m.id=l.match_id JOIN events e ON e.id=m.event_id
       WHERE l.player_id=p.id AND l.qr_weight>0 AND m.status='confirmed' AND e.tier<>'T0')`
  );

  const membersByClub = new Map();
  for (const m of memberRows) {
    if (!membersByClub.has(m.club_id)) membersByClub.set(m.club_id, []);
    membersByClub.get(m.club_id).push(m);
  }
  const eventByClub = clubEventTotals(await rows(db,hostedActivity));
  const contributions = new Map((await rows(db,playerActivity)).map(r=>[r.club_id,r]));

  const now = Date.now();
  const computed = clubRows
    .filter(c => {
      if (filters.city && filters.city !== 'all' && c.city !== filters.city) return false;
      if (filters.org_type && filters.org_type !== 'all' && (c.kind ?? c.org_type) !== filters.org_type) return false;
      return true;
    })
    .map(c => {
      const members = membersByClub.get(c.id) ?? [];
      const ev = eventByClub.get(c.id);
      const crossClubMatches = contributions.get(c.id)?.cross_total ?? 0;
      const calibratedNewPlayers = contributions.get(c.id)?.newcomers ?? 0;
      const scores = computeClubScores({
        teamElo: c.team_elo,
        members,
        hostedEvents: ev?.hosted_events ?? 0,
        completedEntries: ev?.completed_entries ?? 0,
        calibratedNewPlayers,
        crossClubMatches,
        penaltyPoints: c.penalty_points,
        baseStar: c.base_star,
        starDeduction: c.star_deduction,
      });
      const suspended = Boolean(c.suspended_until && Date.parse(c.suspended_until) > now);
      return {
        ...c,
        ...scores,
        org_type:c.kind ?? c.org_type,
        verified:Boolean(c.certified),
        star_level:scores.starLevel,
        memberCount:c.member_count,
        eventCount:c.all_events,
        upcomingCount:c.upcoming_events,
        qualifiedCount:members.length,
        calibratedNewPlayers,
        hostedEvents: ev?.hosted_events ?? 0,
        completedEntries: ev?.completed_entries ?? 0,
        crossClubMatches,
        suspended,
      };
    })
    .sort((a, b) => b.clubPower - a.clubPower || b.influenceScore - a.influenceScore || a.id - b.id)
    .map((c, idx) => ({ ...c, rank: idx + 1 }));

  return computed;
}

async function syncClubStars(db, clubIds) {
  if (!clubIds.length) return;
  const all = await loadClubsWithScores(db);
  const byId = new Map(all.map(c => [c.id, c]));
  for (const cid of clubIds) {
    const club = byId.get(cid);
    if (club) {
      await db.execute('UPDATE clubs SET star_level=? WHERE id=?', [club.starLevel, cid]);
    }
  }
}

async function settleMatch(db, match) {
  const event = await row(db, 'SELECT id, tier, best_of FROM events WHERE id=?', [match.event_id]);
  const tierMeta = eventTiers[event?.tier ?? 'T1'] ?? eventTiers.T1;
  const bestOf = event?.best_of ?? 3;
  const winSide = winner(match.games, bestOf);
  if (winSide === null) fail(400, '比赛比分无效，无法结算');

  if (event?.tier === 'T0') return settleTeamRubber(db,match,event);
  const winningId = winSide === 0 ? match.a : match.b;
  const losingId = winningId === match.a ? match.b : match.a;

  // Lock both players in deterministic id order to prevent deadlocks
  const pRows = await rows(
    db,
    'SELECT id, rating, rd, peak_rating_12m, last_match_at FROM players WHERE id IN (?,?) ORDER BY id FOR UPDATE',
    [Math.min(winningId, losingId), Math.max(winningId, losingId)]
  );
  const winPlayer = pRows.find(p => p.id === winningId);
  const losePlayer = pRows.find(p => p.id === losingId);

  // Count prior confirmed matches between this pair in the last 30 days
  const refTime = match.confirmed_at ?? new Date();
  const priorRes = await row(
    db,
    `SELECT count(*) AS cnt
     FROM matches
     WHERE status='confirmed' AND EXISTS(SELECT 1 FROM events e WHERE e.id=matches.event_id AND e.tier<>'T0')
       AND confirmed_order < ?
       AND COALESCE(confirmed_at, starts_at) >= DATE_SUB(CAST(? AS DATETIME(3)), INTERVAL 30 DAY)
       AND ((a=? AND b=?) OR (a=? AND b=?))`,
    [match.confirmed_order, refTime, winningId, losingId, losingId, winningId]
  );
  const repeatFactor = repeatDecayFactor(priorRes?.cnt ?? 0);

  const settled = calculateQrMatch({
    winner: winPlayer,
    loser: losePlayer,
    tierWeight: tierMeta.qrWeight,
    repeatFactor,
    games: match.games,
    bestOf,
  });

  await db.execute(
    `INSERT INTO rating_ledger (match_id, player_id, before_rating, after_rating, before_rd, after_rd, qr_weight, repeat_factor)
     VALUES (?,?,?,?,?,?,?,?),(?,?,?,?,?,?,?,?)`,
    [
      match.id,
      winningId,
      settled.winnerBefore,
      settled.winnerAfter,
      settled.winnerRdBefore,
      settled.winnerRdAfter,
      tierMeta.qrWeight,
      repeatFactor,
      match.id,
      losingId,
      settled.loserBefore,
      settled.loserAfter,
      settled.loserRdBefore,
      settled.loserRdAfter,
      tierMeta.qrWeight,
      repeatFactor,
    ]
  );

  await db.execute(
    `UPDATE players p
     SET rating = CASE WHEN id=? THEN ? ELSE ? END,
         rd = CASE WHEN id=? THEN ? ELSE ? END,
         peak_rating_12m = ${rollingPeak},
         last_match_at = ?
     WHERE id IN (?,?)`,
    [
      winningId,
      settled.winnerAfter,
      settled.loserAfter,
      winningId,
      settled.winnerRdAfter,
      settled.loserRdAfter,
      refTime,
      winningId,
      losingId,
    ]
  );

  await settleTeamRubber(db, match, event);
}

async function recomputeFromOrder(db, fromOrder, originalGames) {
  // Undo exactly the team settlements inside the replay window, in reverse
  // confirmation order. Later rubbers after a majority only changed the tally.
  const teamRubbers = await rows(
    db,
    `SELECT tm.*, COALESCE(m.confirmed_order,r.ruling_order) AS score_order, r.winner_side, m.games, e.best_of
     FROM matches m
     LEFT JOIN team_rulings r ON r.match_id=m.id
     JOIN team_matches tm ON tm.id = m.team_match_id
     JOIN events e ON e.id = m.event_id
     WHERE COALESCE(m.confirmed_order,r.ruling_order) >= ? AND tm.status='confirmed' AND e.tier <> 'T0' AND tm.club_a_id <> tm.club_b_id
     ORDER BY score_order DESC FOR UPDATE`,
    [fromOrder]
  );
  const remainingWins = new Map();
  for (const tm of teamRubbers) {
    const side = tm.winner_side ?? winner(tm.score_order === fromOrder ? originalGames : tm.games, tm.best_of);
    if (side === null) fail(409, '团体赛原比分异常，请先核实');
    if ((side === 0 ? tm.club_a_id : tm.club_b_id) !== tm.winner_club_id) continue;
    const beforeUndo = remainingWins.get(tm.id) ?? (side === 0 ? tm.club_a_wins : tm.club_b_wins);
    remainingWins.set(tm.id, beforeUndo - 1);
    if (beforeUndo !== Math.ceil(tm.total_rubbers / 2)) continue;
    await db.execute('UPDATE clubs SET team_elo=? WHERE id=?', [tm.club_a_elo_before, tm.club_a_id]);
    await db.execute('UPDATE clubs SET team_elo=? WHERE id=?', [tm.club_b_elo_before, tm.club_b_id]);
    await db.execute(
      `UPDATE team_matches
       SET status='scheduled', winner_club_id=NULL, club_a_wins=0, club_b_wins=0,
           club_a_elo_before=NULL, club_a_elo_after=NULL,
           club_b_elo_before=NULL, club_b_elo_after=NULL, confirmed_at=NULL
       WHERE id=?`,
      [tm.id]
    );
  }

  // Restore rating & RD from earliest affected ledger entry
  await db.execute(
    `UPDATE players p
     JOIN (
       SELECT l.player_id, l.before_rating, l.before_rd,
              ROW_NUMBER() OVER (PARTITION BY l.player_id ORDER BY m.confirmed_order) AS position_no
       FROM rating_ledger l
       JOIN matches m ON m.id = l.match_id
       WHERE m.confirmed_order >= ? AND l.qr_weight>0
     ) x ON x.player_id = p.id AND x.position_no = 1
     SET p.rating = x.before_rating, p.rd = x.before_rd`,
    [fromOrder]
  );

  await db.execute('DELETE l FROM rating_ledger l JOIN matches m ON l.match_id=m.id WHERE m.confirmed_order >= ? AND l.qr_weight>0', [fromOrder]);

  const replayMatches = await rows(
    db,
    `SELECT m.*,r.ruling_order,r.judged_at,e.tier,e.best_of FROM matches m JOIN events e ON e.id=m.event_id
     LEFT JOIN team_rulings r ON r.match_id=m.id
     WHERE e.tier<>'T0' AND COALESCE(m.confirmed_order,r.ruling_order)>=?
     ORDER BY COALESCE(m.confirmed_order,r.ruling_order)`,
    [fromOrder]
  );
  for (const next of replayMatches) {
    if (next.ruling_order != null) {
      await settleTeamRubber(db,{...next,confirmed_order:next.ruling_order,confirmed_at:next.judged_at},next);
    } else await settleMatch(db, next);
  }
}

async function computePlayerCard(db, playerId, viewerId=playerId, detail=false) {
  const own=viewerId===playerId;
  const player=await row(db,`SELECT p.id,${isPublic('p.id')} published,${own?cardName('p'):publicName('p')} nickname,p.rating,p.rd,
    ${rollingPeak} AS peak_rating_12m,p.rating_floor,p.club_id,c.name club_name,c.star_level club_star,d.avatar_url
    FROM players p LEFT JOIN clubs c ON c.id=p.club_id LEFT JOIN player_details d ON d.player_id=p.id
    WHERE p.id=?`,[playerId]);
  if (!player || (!own&&!player.published)) return null;
  const season=await seasonForTime(db);
  const [{official,practice,biggestUpset},awards]=await Promise.all([
    historyFor(db,playerId,detail && own),
    rows(db,`SELECT q.event_id,q.track,q.placement,q.points,e.title event_title,e.tier
      FROM qp_awards q JOIN events e ON e.id=q.event_id LEFT JOIN event_control ec ON ec.event_id=e.id
      WHERE q.player_id=? AND q.season_id=? AND e.tier<>'T0' AND ec.cancelled_at IS NULL
      ORDER BY q.points DESC,q.event_id`,[playerId,season.id]),
  ]);
  const now=Date.now();
  const stats=playerStats(official,now);
  const card={
    id:player.id,number:numberOf(playerId),own,published:!!player.published,nickname:player.nickname,avatar_url:cleanPublicImage(player.avatar_url),
    club_id:player.club_id,club_name:player.club_name,club_star:player.club_star,
    rating:player.rating,...ratingProgress(player.rating),...stats,biggestUpset,
    seasonQp:seasonQpTotal(awards,season.best_n),qpAwards:awards,seasonName:season.name,
  };
  if (detail) {
    card.nationalRank=player.published&&stats.eligible?await nationalRank(db,player.rating,now):null;
    card.official=official;
  }
  if (own) {
    card.rd=player.rd;
    card.confidence=ratingConfidence(player.rd,official.at(-1)?.confirmed_at);
    card.entryRating=effectiveEntryRating(player);
    card.graduatedDivisions=(await getPlayerGraduations(db,playerId)).get(playerId)??[];
    if(detail) {
      card.practice=practice;
      card.practiceWins=practice.filter(m=>m.won).length;
    }
  }
  return card;
}

// The event lock serializes check-in, scheduling, cancellation and score confirmation.
async function fillTables(db, event) {
  const queue = await rows(db, 'SELECT player_id FROM live_queue WHERE event_id=? ORDER BY ticket', [event.id]);
  const {table_count} = await row(db,'SELECT table_count FROM live_sessions WHERE event_id=?',[event.id]);
  const matches = await rows(db, `SELECT a,b,status,table_no FROM matches m
    JOIN live_tables t ON t.match_id=m.id WHERE event_id=?`, [event.id]);
  const busy = new Set(matches.filter(m => ['scheduled','reported'].includes(m.status)).map(m=>m.table_no));
  // Higher numbered tables finish their current game after downsizing.
  for (let n=1; n<=table_count && busy.size<table_count; n++) {
    if (busy.has(n)) continue;
    const pair = nextLivePair(queue.map(p => p.player_id), matches);
    if (!pair) break;
    const [created] = await db.execute(
      "INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES (?,?,?,NOW(3),?,'scheduled')",
      [event.id,...pair,event.venue]
    );
    await db.execute('INSERT INTO live_tables(match_id,table_no) VALUES (?,?)',[created.insertId,n]);
    busy.add(n);
    matches.push({a:pair[0],b:pair[1],status:'scheduled'});
  }
  return { ok:true };
}

async function checkIn(db, event, playerId) {
  const args = [event.id,playerId];
  if (!await row(db,'SELECT 1 FROM registrations WHERE event_id=? AND player_id=?',args)) fail(409,'请先报名');
  if (!await row(db,'SELECT 1 FROM live_queue WHERE event_id=? AND player_id=?',args)) {
    await db.execute('INSERT INTO live_queue(event_id,player_id) VALUES (?,?)',args);
  }
  return fillTables(db,event);
}

async function liveAction(db, event, live, action, data, me) {
  const id = event.id;
  if (action === 'open-live') {
    if (live || event.format !== 'singles' ||
        await row(db,'SELECT 1 FROM matches WHERE event_id=? LIMIT 1',[id]) ||
        await row(db,'SELECT 1 FROM qp_awards WHERE event_id=? LIMIT 1',[id])) {
      fail(409,'仅未排赛、未颁分的单打可开启随到随打');
    }
    const openedAt = new Date();
    const season = await seasonForTime(db, openedAt);
    await db.execute('INSERT INTO live_sessions(event_id,table_count,opened_at) VALUES (?,?,?)',[id,integer(data.table_count ?? 1,'球台数'),openedAt]);
    if (season.id !== event.season_id) await db.execute('UPDATE events SET season_id=? WHERE id=?',[season.id,id]);
    return {ok:true};
  }
  if (!live || live.ended_at) fail(409,'随到随打未开启或已结束');
  if (action === 'check-in') return checkIn(db,event,me.id);
  if (action === 'tables') {
    await db.execute('UPDATE live_sessions SET table_count=? WHERE event_id=?',[integer(data.table_count,'球台数'),id]);
    return fillTables(db,event);
  }
  const active = await rows(db,"SELECT * FROM matches WHERE event_id=? AND status IN ('scheduled','reported') ORDER BY id FOR UPDATE",[id]);
  if (action === 'pause') {
    if (active.some(m => [m.a,m.b].includes(me.id))) fail(409,'请先完成本场，或请管理员取消未打的对阵');
    await db.execute('DELETE FROM live_queue WHERE event_id=? AND player_id=?',[id,me.id]);
    return {ok:true};
  }
  if (action === 'sit-out') {
    const current = active.find(m=>m.id===data.currentId);
    if (!current || current.status !== 'scheduled' || ![current.a,current.b].includes(data.playerId)) fail(409,'对阵已变化，请刷新后核对');
    await db.execute("UPDATE matches SET status='void' WHERE id=?",[current.id]);
    await db.execute('DELETE FROM live_queue WHERE event_id=? AND player_id=?',[id,data.playerId]);
    return fillTables(db,event);
  }
  if (active.some(m=>m.status==='reported')) fail(409,'请先确认已录入的比分');
  if (JSON.stringify(active.map(m=>m.id)) !== JSON.stringify(data.activeIds)) fail(409,'对阵已变化，请刷新后核对');
  await db.execute("UPDATE matches SET status='void' WHERE event_id=? AND status='scheduled'",[id]);
  await db.execute('UPDATE live_sessions SET ended_at=NOW(3) WHERE event_id=?',[id]);
  await db.execute('DELETE FROM live_queue WHERE event_id=?',[id]);
  return {ok:true};
}

// Keep unpaged responses for older clients. Only bounded positive integers reach LIMIT.
function listPage(params, size=30) {
  if (!params.has('page')) return null;
  const offset=(integer(params.get('page'),'页码')-1)*size;
  return {
    sql:` LIMIT ${size+1} OFFSET ${offset}`,
    result:items=>({items:items.slice(0,size),more:items.length>size}),
    slice:items=>({items:items.slice(offset,offset+size),more:items.length>offset+size}),
  };
}

async function visibleMatches(me,context,ids,active=false,provided=null,query={}) {
  if(ids && !ids.length) return [];
  const {view,term,page,clubId,status}=query;
  const conditions=[],args=[];
  if(ids) {
    conditions.push('m.event_id IN ('+ids.map(()=>'?').join(',')+')');
    args.push(...ids);
  }
  if(clubId) {conditions.push('e.club_id=?');args.push(clubId);}
  if(status) {conditions.push('m.status=?');args.push(status);}
  if(active) conditions.push("m.status IN ('scheduled','reported','disputed')");
  if(view==='records' || view==='corrections') {
    conditions.push("m.status='confirmed'",view==='records'?'? IN (m.a,m.b)':'? NOT IN (m.a,m.b)');
    args.push(me.id);
  }
  if(term) {
    conditions.push(`LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',${publicName('a')},${publicName('b')},e.title,host.name,m.id)))>0`);
    args.push(term);
  }
  const result=await rows(pool,
    `SELECT m.id,COALESCE(lt.table_no,dm.table_no) table_no, dm.match_id draw_id,lt.match_id live_id,
            m.event_id, m.team_match_id, m.rubber_no, m.a, m.b, m.starts_at, m.venue, m.status, m.games,
            m.reporter, m.dispute,${publicName('rp')} reporter_name,${isPublic('rp.id')} reporter_public, e.format event_format,
            IF(m.dispute='manual-exit',(SELECT op.detail FROM operations op
              WHERE op.action='manual-exit' AND op.target=m.id ORDER BY op.id DESC LIMIT 1),NULL) AS manual_exit,
            COALESCE(ss.revision,0) revision,ss.a_ok,ss.b_ok,
            ${publicName('a')} AS a_name, ${publicName('b')} AS b_name,
            ${isPublic('a.id')} a_public,${isPublic('b.id')} b_public, ca.name AS a_club, cb.name AS b_club,
            e.title AS event_title, e.tier AS event_tier, e.best_of, e.club_id AS event_club_id,host.name event_club_name,
            la.after_rating - la.before_rating AS a_delta,
            lb.after_rating - lb.before_rating AS b_delta, la.repeat_factor
     FROM matches m LEFT JOIN live_tables lt ON lt.match_id=m.id
     LEFT JOIN draw_matches dm ON dm.match_id=m.id
     LEFT JOIN score_state ss ON ss.match_id=m.id
     LEFT JOIN players rp ON rp.id=m.reporter
     JOIN players a ON a.id = m.a JOIN players b ON b.id = m.b
     LEFT JOIN registrations ra ON ra.event_id=m.event_id AND ra.player_id=m.a
     LEFT JOIN registrations rb ON rb.event_id=m.event_id AND rb.player_id=m.b
     LEFT JOIN match_affiliations h ON h.match_id=m.id
     LEFT JOIN clubs ca ON ca.id=IF(h.match_id IS NULL,ra.club_id,h.club_a_id)
     LEFT JOIN clubs cb ON cb.id=IF(h.match_id IS NULL,rb.club_id,h.club_b_id)
     JOIN events e ON e.id=m.event_id LEFT JOIN clubs host ON host.id=e.club_id
     LEFT JOIN event_control ec ON ec.event_id=e.id LEFT JOIN live_sessions live ON live.event_id=e.id
     LEFT JOIN rating_ledger la ON la.match_id=m.id AND la.player_id=m.a AND la.qr_weight>0
     LEFT JOIN rating_ledger lb ON lb.match_id=m.id AND lb.player_id=m.b AND lb.qr_weight>0
     WHERE ${conditions.join(' AND ')||'1'}
     ORDER BY ${view==='records'?'IF(COALESCE(ec.ended_at,live.ended_at)>=NOW(3)-INTERVAL 72 HOUR,1,0) DESC,':''}
       m.starts_at DESC,m.id DESC${page?.sql||''}`,args);
  if(!result.length)return [];
  const contexts=provided||await scoreContexts(pool,[...new Set(result.map(m=>m.event_id))],me,context),visible=[];
  for (const m of result) {
    const c=contexts.get(m.event_id);
    const mine=me && [m.a,m.b].includes(me.id);
    const privileged=mine||c.manager||(!c.ended_at&&!c.cancelled_at&&c.staff.some(o=>o.player_id===me?.id&&
      (o.scope==='event'||(o.scope==='table'?m.table_no===o.target:m.id===o.target))));
    if(privileged && (m.status==='reported'||m.dispute==='manual-exit'))m.reporter_number=numberOf(m.reporter);
    if(!c.manager&&!mine) delete m.manual_exit;
    else if(typeof m.manual_exit==='string') m.manual_exit=JSON.parse(m.manual_exit);
    if (m.event_tier==='T0' && !privileged && (c.ended_at||c.cancelled_at||m.status==='confirmed')) continue;
    m.actions=scoreRights(m,c);
    if(canVoid(m,c)) m.actions.push('void');
    m.actions.push(...manualExitActions(m,c));
    m.canAppeal=Boolean(mine&&m.status==='confirmed'&&c.ended_at&&Date.now()-new Date(c.ended_at).getTime()<=72*3600000);
    if (!privileged) {m.reporter=null;m.dispute=null;m.reporter_name=null;}
    visible.push(maskMatch(m,me?.id,c.manager));
  }
  return visible;
}

async function api(req, res, path, urlObj) {
  const token =
    req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1] ??
    req.headers.cookie?.match(/(?:^|;\s*)club_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  checkGateway(req.headers, path, token, fail);
  // Only the configured private gateway can attest to the active WeChat identity.
  // Account linking verifies the source and destination inside its own transaction.
  const cloudIdentity = process.env.WECHAT_TRUST_CLOUD_IDENTITY==='true'
    ? optionalClean(req.headers['x-wx-openid'],128) : null;
  const verifyOwner = cloudIdentity && path!=='/api/identity/link';
  const me = token
    ? await row(
        pool,
        `SELECT v.policy,v.age_band,v.guardian,v.closed_at,v.published,p.id, p.nickname, p.rating, p.rd, ${rollingPeak} AS peak_rating_12m, p.rating_floor,
                p.gender, p.city, p.club_id, p.club_bound_at, p.last_match_at,
                p.admin, p.role, p.review_status, p.review_reason, p.real_name, p.phone, p.initial_rating,
                c.name AS club_name, c.star_level AS club_star
         FROM sessions s
         JOIN players p ON p.id = s.player_id LEFT JOIN player_privacy v ON v.player_id=p.id
         LEFT JOIN clubs c ON c.id = p.club_id
         WHERE s.token_hash=? AND s.expires_at>NOW(3)
           ${verifyOwner?'AND CAST(p.wechat_openid AS BINARY)=CAST(? AS BINARY)':''}
           AND NOT EXISTS(SELECT 1 FROM identity_links i WHERE i.placeholder_id=p.id)`,
        verifyOwner ? [digest(token),cloudIdentity] : [digest(token)]
      )
    : null;

  const method = req.method;
  // A public GET with an expired session must not silently lose the user's tasks.
  if (token && !me && method==='GET' && path!=='/api/me' && path!=='/api/privacy/version' && req.headers['x-club-client']==='miniprogram')
    fail(401,'登录已过期，请重新登录');
  if (!['GET','POST'].includes(method)) fail(405,'请求方式错误');
  if (process.env.NODE_ENV==='production' && ['/api/login','/api/register'].includes(path)) fail(403,'请使用微信登录');
  const moduleName = path.match(/^\/api\/(team|draw|event|community|official)\//)?.[1];
  const sessionHash=token && digest(token);
  const transaction=requestTransaction(me,sessionHash,method,path);
  const context = {path,method,urlObj,me,pool,row,rows,transaction,sessionHash,fail,integer,clean,canOrganizeEvent,loadClubsWithScores,
    isPlatformAdmin,getPlayerGraduations,seasonForTime,hasTeamLock,clubAuthority,removeDelegate,applyCorrection,refreshDrawResults,checkGames,awardSeasonPoints,digest};
  if(path==='/api/privacy'||path.startsWith('/api/privacy/'))
    return privacy(context,method==='POST'?await body(req):{});
  // Before dispatch or sending any text to moderation, block personalized
  // reads as well as writes. Rights management and logout remain available.
  if(me && !acceptedPolicy(me.policy) && !['/api/auth/wechat','/api/logout'].includes(path)){
    if(!me.policy)fail(403,'请在隐私中心确认协议或退出后继续浏览');
    res.statusCode=428;
    return {...policyStatus(me),code:'POLICY_REQUIRED',error:'请查看信息用途变更并重新确认'};
  }
  const data=method==='POST'?await body(req):{};
  if(method==='POST'&&me&&!['/api/auth/wechat','/api/logout','/api/login','/api/register'].includes(path)){
    if(!active(me))fail(403,'请先在「我的 → 隐私中心」确认协议及监护授权');
    // Writers use only the bytes checked here, including on an approved retry.
    context.publicImage=await moderate({...context,openid:cloudIdentity,active},data);
    // A remote moderation call may outlive a withdrawal or account closure.
    const current=await row(pool,`SELECT v.policy,v.age_band,v.guardian FROM player_privacy v
      JOIN sessions s ON s.player_id=v.player_id WHERE v.player_id=? AND s.token_hash=? AND s.expires_at>NOW(3)`,[me.id,digest(token)]);
    if(!active(current))fail(403,'授权已变更，请刷新隐私中心');
  }
  const awards=path.match(/^\/api\/awards\/(\d+)(?:\/(approve|reject))?$/);
  if(awards){
    if(!me)fail(401,'请先登录');
    const id=integer(awards[1]);
    if(method==='GET'&&!awards[2])return awardSheet(context,id);
    if(method==='POST'&&awards[2])return reviewAwards(context,id,awards[2],data);
    fail(405,'请求方式错误');
  }
  if(method==='GET'&&path==='/api/official/cases'&&me){
    const [scores,places]=await Promise.all([officialApi(context),awardCases(context)]);
    return [...scores,...places].sort((a,b)=>b.id-a.id);
  }
  if (moduleName) {
    if (method==='POST' && !me) fail(401,'请先登录');

    return ({team:teamApi,draw:drawApi,event:eventApi,community:communityApi,official:officialApi})[moduleName]({...context,data});
  }

  if (req.method === 'GET') {
    const penalties = path.match(/^\/api\/clubs\/(\d+)\/penalties$/);
    if (penalties) return penaltyList(pool,integer(penalties[1]),context);
    if (path === '/api/starting-levels') return startingLevels;
    if (path === '/api/rating-guide') return ratingGuide;
    if (path === '/api/divisions') return divisions.map(d => d.name);
    const photo=path.match(/^\/api\/photo\/(avatar|cover)\/(\d+)\/([0-9a-f]{16})$/);
    if(photo){
      const source=photo[1]==='avatar'?`avatar_url AS image FROM player_details d WHERE player_id=? AND ${isPublic('d.player_id')}`:'cover AS image FROM club_details WHERE club_id=?';
      const file=await row(pool,'SELECT '+source,[integer(photo[2])]);
      if(!file?.image?.startsWith('data:image/') || digest(file.image).slice(0,16)!==photo[3]) fail(404,'图片已更新，请刷新');
      const image=cleanPublicImage(file.image);
      if(!image)fail(404,'图片已更新，请刷新');
      return {image};
    }
    if (path === '/api/meta') {
      const season = await seasonForTime(pool);
      return {
        version:policy,
        season,
        startingLevels,
        wechatPhoneConfigured: Boolean(process.env.WECHAT_APPID && process.env.WECHAT_SECRET?.trim()),
        divisions,
        eventTiers: Object.values(eventTiers),
        eventFormats,
        qpPlacements,
        ratingLevels,
        ratingGuide,
      };
    }

    const members = path.match(/^\/api\/clubs\/(\d+)\/members$/);
    if (members) {
      if (!me) fail(401, '请先登录');
      const clubId = integer(members[1]);
      const auth = await clubAuthority(pool,clubId,me);
      if (!auth.manager && !isPlatformAdmin(me)) fail(403, '仅本俱乐部管理员可查看');
      const list = await rows(pool,
        `SELECT p.id,${publicName('p')} nickname,${playerCity('p')},p.id <=> ? AS founder, a.player_id IS NOT NULL AS delegated
         FROM players p LEFT JOIN club_admins a ON a.club_id=? AND a.player_id=p.id
         WHERE (EXISTS(SELECT 1 FROM club_members cm WHERE cm.player_id=p.id AND cm.club_id=?) AND p.review_status='approved') OR p.id=? OR a.player_id IS NOT NULL
         ORDER BY founder DESC,delegated DESC,p.id`,[auth.ownerId,clubId,clubId,auth.ownerId]);
      return { members: list.map(p=>({...p,number:numberOf(p.id)})), canRevoke: auth.canRevoke };
    }

    if (path === '/api/club-requests') {
      if (!me) fail(401, '请先登录');
      const params=urlObj.searchParams;
      const page=listPage(params);
      const clubId=params.has('clubId')?integer(params.get('clubId')):null;
      const view=params.get('view');
      if(page && (view==='profile'||view==='history')){
        const items=await listClubRequests(me,{scope:'history',page});
        if(view==='history')return page.result(items);
        const pending=await listClubRequests(me,{status:'pending'});
        return {...page.result(items),pending};
      }
      const requests=await listClubRequests(me,{status:params.get('status'),clubId,page});
      return page?page.result(requests):requests;
    }

    if (path === '/api/reviews') return reviewPlayers(context);

    if (path === '/api/me') {
      if (!me) return null;
      const card = await computePlayerCard(pool, me.id);
      return {
        ...me,guardian:undefined,closed_at:undefined,privacyReady:active(me),number:numberOf(me.id),played:card?.played||0,
        cardSummary:card && {nickname:card.nickname,played:card.played,wins:card.wins,winRate:card.winRate,inactive:card.inactive},
        unread:(await row(pool,'SELECT COUNT(*) n FROM notices WHERE player_id=? AND seen=0',[me.id])).n,
        ...await row(pool,`SELECT created_at, (review_status='approved' AND EXISTS (
          SELECT 1 FROM city_grants g WHERE g.player_id=p.id AND g.expires_at>NOW(3))) AS hasCityGrant
          FROM players p WHERE id=?`,[me.id]),
        ...await row(pool,'SELECT province,COALESCE(city,?) city,district,moved_at,avatar_url,team_lock_until FROM player_details WHERE player_id=?',[me.city,me.id]),
        clubAdminIds:me.review_status==='approved'?(await rows(pool,'SELECT id FROM clubs WHERE owner_id=? UNION SELECT club_id AS id FROM club_admins WHERE player_id=?',[me.id,me.id])).map(r=>r.id):[],
        memberClubIds:(await rows(pool,'SELECT club_id FROM club_members WHERE player_id=?',[me.id])).map(r=>r.club_id),
        managedClubIds: await managedIds(me),
        ...ratingProgress(me.rating),
        confidence: ratingConfidence(me.rd, me.last_match_at),
        entryRating: effectiveEntryRating(me),
        graduatedDivisions: card?.graduatedDivisions ?? [],
        seasonQp: card?.seasonQp ?? 0,
        streak: card?.streak ?? 0,
        bestStreak: card?.bestStreak ?? 0,
        biggestUpset: card?.biggestUpset ?? null,
        isPlatformAdmin: isPlatformAdmin(me),
        platformAdminSuspended: hasPlatformRole(me) && !isPlatformAdmin(me),
      };
    }

    if (path === '/api/me/card') {
      if (!me) fail(401, '请先登录');
      return computePlayerCard(pool, me.id, me.id, true);
    }

    const playerMatch = path.match(/^\/api\/players\/(\d+)$/);
    if (playerMatch) {
      const card = await computePlayerCard(pool, integer(playerMatch[1]), me?.id??null, true);
      if (!card) fail(404, '未找到选手');
      return card;
    }

    if (path === '/api/clubs') {
      const city = urlObj.searchParams.get('city');
      const orgType = urlObj.searchParams.get('org_type');
      const params=urlObj.searchParams;
      const page=listPage(params);
      const view=params.get('view');
      if(view==='management'){
        if(!me)fail(401,'请先登录');
        return rows(pool,`SELECT id,name FROM clubs WHERE ? OR (? AND
          (owner_id=? OR id IN (SELECT club_id FROM club_admins WHERE player_id=?))) ORDER BY id`,
          [isPlatformAdmin(me),me.review_status==='approved',me.id,me.id]);
      }
      const clubs=await loadClubsWithScores(pool, { city, org_type: orgType });
      // The management page only needs to recognise the current owner.
      for (const club of clubs) if (club.owner_id!==me?.id) delete club.owner_id;
      if(view==='directory'&&page){
        const [members,managers,requests]=me?await Promise.all([
          rows(pool,'SELECT club_id FROM club_members WHERE player_id=?',[me.id]),
          rows(pool,'SELECT id FROM clubs WHERE owner_id=? UNION SELECT club_id AS id FROM club_admins WHERE player_id=?',[me.id,me.id]),
          listClubRequests(me,{status:'pending'}),
        ]):[[],[],[]];
        const viewer=me && {city:me.city,club_id:me.club_id,isPlatformAdmin:isPlatformAdmin(me),
          memberClubIds:members.map(c=>c.club_id),clubAdminIds:me.review_status==='approved'?managers.map(c=>c.id):[]};
        const {items,applications}=clubDirectory(clubs,viewer,requests,params);
        return {...page.slice(items),total:items.length,applications};
      }
      if(params.has('clubId')){
        const clubId=integer(params.get('clubId'));
        return clubs.filter(c=>c.id===clubId);
      }
      return page?page.slice(clubs):clubs;
    }

    if (path === '/api/calibration') {
      const cities = await rows(
        pool,
        `SELECT p.city,
                count(DISTINCT p.id) AS players,
                CAST(ROUND(AVG(p.rating)) AS SIGNED) AS avg_qr,
                CAST(ROUND(AVG(p.rd)) AS SIGNED) AS avg_rd,
                count(DISTINCT m.id) AS confirmed_matches
         FROM players p
         LEFT JOIN rating_ledger l ON l.player_id = p.id AND l.qr_weight>0
         LEFT JOIN matches m ON m.id = l.match_id AND m.status = 'confirmed'
         WHERE p.review_status = 'approved' AND ${regionAllowed('p.id')}
         GROUP BY p.city
         ORDER BY players DESC, avg_qr DESC`
      );
      const bridgeMatches = await rows(
        pool,
        `SELECT m.id, pa.city AS a_city, pb.city AS b_city, m.games, e.best_of,
                la.before_rating AS a_before, lb.before_rating AS b_before
         FROM matches m
         JOIN events e ON e.id = m.event_id
         JOIN players pa ON pa.id = m.a
         JOIN players pb ON pb.id = m.b
         JOIN rating_ledger la ON la.match_id = m.id AND la.player_id = m.a
         JOIN rating_ledger lb ON lb.match_id = m.id AND lb.player_id = m.b
         WHERE m.status = 'confirmed' AND e.tier <> 'T0'
           AND ${regionAllowed('pa.id')} AND ${regionAllowed('pb.id')} AND pa.city <> pb.city`
      );
      const cityBridge = new Map();
      for (const bm of bridgeMatches) {
        const winIdx = winner(bm.games, bm.best_of ?? 3);
        if (winIdx === null) continue;
        const expA = 1 / (1 + 10 ** ((bm.b_before - bm.a_before) / 400));
        const actA = winIdx === 0 ? 1 : 0;
        for (const [city, diff] of [[bm.a_city, actA - expA], [bm.b_city, (1 - actA) - (1 - expA)]]) {
          const cur = cityBridge.get(city) ?? { count: 0, diffSum: 0 };
          cur.count++;
          cur.diffSum += diff;
          cityBridge.set(city, cur);
        }
      }
      return cities.map(c => {
        const b = cityBridge.get(c.city);
        const bridgeCount = b?.count ?? 0;
        const driftScore = bridgeCount ? Math.round((100 * b.diffSum) / bridgeCount) : 0;
        const status =
          bridgeCount < 3 ? '样本积累中' : Math.abs(driftScore) <= 12 ? '校准均衡' : driftScore > 12 ? '分值偏低估' : '存在通胀倾向';
        return { ...c, bridgeCount, driftScore, status };
      });
    }

    if (path === '/api/events') {
      const view=urlObj.searchParams.get('view');
      const compact=['current','history'].includes(view);
      const params=urlObj.searchParams;
      const page=listPage(params,view==='history'?12:30);
      const filters=[],filterArgs=[];
      const filter=params.get('filter');
      const tiers={weekly:"e.tier IN ('T0','T1')",monthly:"e.tier IN ('T2','T3')",regional:"e.tier IN ('T4','T5')"};
      if(Object.hasOwn(tiers,filter))filters.push(tiers[filter]);
      if(filter==='team')filters.push("e.format='team'");
      if(params.has('clubId')) {filters.push('e.club_id=?');filterArgs.push(integer(params.get('clubId')));}
      if(params.get('q')) {
        filters.push("LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',e.title,COALESCE(eh.name,c.name),e.city,e.venue)))>0");
        filterArgs.push(clean(params.get('q'),'搜索词',100));
      }
      const focus=urlObj.searchParams.has('focus')?integer(urlObj.searchParams.get('focus')):0;
      const elapsed=`(ec.cancelled_at IS NOT NULL OR COALESCE(live.ended_at,ec.ended_at,de.ended_at) IS NOT NULL OR
        (live.opened_at IS NULL AND COALESCE(de.phase,'')<>'playing'
        AND e.starts_at<DATE(UTC_TIMESTAMP()+INTERVAL 8 HOUR)-INTERVAL 8 HOUR
        AND NOT EXISTS (SELECT 1 FROM matches am WHERE am.event_id=e.id AND am.status IN ('scheduled','reported','disputed'))))`;
      const gradMap = me ? await getPlayerGraduations(pool, me.id) : new Map();
      const graduated = me ? gradMap.get(me.id) ?? [] : [];
      const events = await rows(
        pool,
        `SELECT e.*, COALESCE(eh.name,c.name) AS club_name, c.star_level AS club_star, c.org_type AS club_type,
                EXISTS(SELECT 1 FROM club_closures cc WHERE cc.club_id=e.club_id) AS host_closed,
                ${compact?`${elapsed} AS elapsed,${teamResultSql} AS team_result,
                  (SELECT COUNT(*) FROM matches m WHERE m.event_id=e.id) AS pairing_count,
                  (SELECT COUNT(*) FROM matches m WHERE m.event_id=e.id AND m.status<>'void') AS nonvoid_count,
                  (SELECT COUNT(*) FROM matches m WHERE m.event_id=e.id AND m.status='void' AND m.dispute='manual-exit') AS exit_count,
                  (SELECT COUNT(*) FROM matches m WHERE m.event_id=e.id AND m.status='confirmed') AS completed_count,`:''}
                s.name AS season_name, live.table_count, live.opened_at,
                COALESCE(live.ended_at,ec.ended_at,de.ended_at) AS ended_at,ec.cancelled_at,
                ec.mode,ec.double_check, de.phase AS draw_phase,de.ended_at AS draw_ended_at,de.config AS draw_config,
                ed.original_start, ed.poster IS NOT NULL AS has_poster, ed.change_reason,ed.changed_at,
                COALESCE(ed.revision,0) AS revision,
                COALESCE(ea.scope,'public') AS scope,
                wr.offer_minutes, ew.offer_until, ew.seq IS NOT NULL AS on_waitlist,
                (SELECT COUNT(*) FROM event_waitlist w WHERE w.event_id=e.id AND w.offer_until>NOW(3)) AS held,
                (SELECT COUNT(*) FROM event_waitlist w WHERE w.event_id=e.id AND w.offer_until IS NULL) AS waiting,
                (SELECT COUNT(*) FROM event_waitlist w WHERE w.event_id=e.id AND w.offer_until IS NULL AND w.seq<=ew.seq) AS wait_position,
                (e.starts_at>NOW(3)-INTERVAL 24 HOUR AND EXISTS(
                  SELECT 1 FROM event_duty edx WHERE edx.event_id=e.id AND edx.player_id=? AND edx.duty='desk')) AS desk,
                CASE WHEN ea.scope='members' THEN EXISTS(SELECT 1 FROM club_members cm WHERE cm.club_id=e.club_id AND cm.player_id=?)
                  WHEN ea.scope='invited' THEN EXISTS(SELECT 1 FROM event_invites ei WHERE ei.event_id=e.id AND ei.player_id=?)
                  ELSE 1 END AS scope_allowed,
                EXISTS(SELECT 1 FROM event_change_exits x WHERE x.event_id=e.id AND x.player_id=?) AS change_exit,
                (SELECT q.confirm_until FROM event_reconfirm q WHERE q.event_id=e.id
                 AND q.player_id=? AND q.confirm_until>NOW(3)) AS confirm_until,
                (SELECT COUNT(*) FROM event_reconfirm q WHERE q.event_id=e.id AND q.confirm_until>NOW(3)) AS wait_confirm,
                (SELECT COUNT(*) FROM live_queue l WHERE l.event_id=e.id) AS ready_count,
                EXISTS (SELECT 1 FROM live_queue l WHERE l.event_id=e.id AND l.player_id=?) AS checked_in,
                EXISTS (SELECT 1 FROM team_settings t WHERE t.event_id=e.id) AS team_mode,
                IF(EXISTS (SELECT 1 FROM team_settings t WHERE t.event_id=e.id),
                   (SELECT COUNT(*) FROM team_squads ts WHERE ts.event_id=e.id AND ts.state IN ('confirmed','filling','offered')
                     AND (ts.until_at IS NULL OR ts.until_at>NOW(3))),
                   (SELECT COUNT(*) FROM registrations r WHERE r.event_id=e.id AND NOT EXISTS(
                    SELECT 1 FROM event_reconfirm q WHERE q.event_id=e.id AND q.player_id=r.player_id AND q.confirm_until<=NOW(3)))) AS enrolled,
                EXISTS (SELECT 1 FROM registrations r WHERE r.event_id=e.id AND r.player_id=?
                  AND (NOT EXISTS(SELECT 1 FROM team_settings t WHERE t.event_id=e.id)
                    OR EXISTS(SELECT 1 FROM team_invitations ti JOIN team_squads ts ON ts.id=ti.squad_id
                      WHERE ts.event_id=e.id AND ti.player_id=r.player_id AND ti.status='accepted'
                      AND (ts.state='confirmed' OR (ts.state='filling' AND ts.until_at>NOW(3)))))
                  AND NOT EXISTS(
                  SELECT 1 FROM event_reconfirm q WHERE q.event_id=e.id AND q.player_id=r.player_id AND q.confirm_until<=NOW(3))) AS joined,
                (SELECT count(*) FROM qp_awards q WHERE q.event_id = e.id) AS qp_awarded_count
         FROM events e LEFT JOIN live_sessions live ON live.event_id=e.id
         LEFT JOIN event_control ec ON ec.event_id=e.id
         LEFT JOIN event_details ed ON ed.event_id=e.id
         LEFT JOIN event_access ea ON ea.event_id=e.id
         LEFT JOIN event_wait_rules wr ON wr.event_id=e.id
         LEFT JOIN event_waitlist ew ON ew.event_id=e.id AND ew.player_id=? AND (ew.offer_until IS NULL OR ew.offer_until>NOW(3))
         LEFT JOIN event_host_history eh ON eh.event_id=e.id
         LEFT JOIN draw_events de ON de.event_id=e.id
         LEFT JOIN clubs c ON c.id = e.club_id
         LEFT JOIN seasons s ON s.id = e.season_id
         WHERE ${compact?(view==='history'?elapsed:'(NOT '+elapsed+' OR e.id=?)'):'1'}
           ${filters.length?' AND '+filters.join(' AND '):''}
         ${filter==='joined'?'HAVING joined OR on_waitlist':''}
         ORDER BY e.starts_at DESC, e.id DESC${page?.sql||''}`,
        [...Array(8).fill(me?.id ?? null),...(view==='current'?[focus]:[]),...filterArgs]
      );
      if(!events.length)return page?page.result([]):[];
      const ids=events.map(e=>e.id);
      const contexts=await scoreContexts(pool,ids,me,context);
      if(compact){
        const active=new Map();
        for(const match of await visibleMatches(me,context,ids,true,contexts)){
          if(!active.has(match.event_id))active.set(match.event_id,[]);
          active.get(match.event_id).push(match);
        }
        for(const event of events){
          event.elapsed=Boolean(event.elapsed);
          event.active_matches=active.get(event.id)||[];
        }
      }
      const faces = new Map();
      const players = await rows(pool,`SELECT f.event_id,f.initial,f.avatar_url FROM (
        SELECT r.event_id,LEFT(${publicName('p')},1) AS initial,
          ${photoRef()} AS avatar_url,
          ROW_NUMBER() OVER (PARTITION BY r.event_id ORDER BY r.created_at,p.id) AS pos
        FROM registrations r JOIN players p ON p.id=r.player_id LEFT JOIN player_details d ON d.player_id=p.id
        WHERE r.event_id IN (${ids.map(()=>'?').join(',')})
        AND NOT EXISTS(SELECT 1 FROM event_reconfirm q WHERE q.player_id=p.id AND q.event_id=r.event_id)
        AND (NOT EXISTS(SELECT 1 FROM team_settings WHERE event_id=r.event_id)
          OR EXISTS(SELECT 1 FROM team_invitations i JOIN team_squads t ON t.id=i.squad_id
            WHERE i.player_id=p.id AND t.event_id=r.event_id AND i.status='accepted' AND t.state='confirmed'))
      ) f WHERE f.pos<=4 ORDER BY f.event_id,f.pos`,ids);
      for (const p of players) {
        if (!faces.has(p.event_id)) faces.set(p.event_id,[]);
        const group=faces.get(p.event_id);
        group.push({index:group.length,char:p.initial,url:p.avatar_url});
      }
      const cards=events.map(event => {
        const tierMeta = eventTiers[event.tier] ?? eventTiers.T1;
        const elig = me ? checkDivisionEligibility(event.division, me, graduated) : { eligible: null, entryRating: null, reason: null };
        return {
          ...event,
          faces:faces.get(event.id) || [],
          myAlias:me && event.joined && !(me.published && me.age_band==='adult' && active(me))
            ? eventAlias(event.id,me.id) : null,
          can_organize:Boolean(contexts.get(event.id)?.manager),
          joined: Boolean(event.joined),
          tierMeta,
          entryRating: elig.entryRating,
          eligible: elig.eligible,
          ineligibleReason: elig.reason,
        };
      });
      return page?page.result(cards):cards;
    }

    if (path === '/api/rankings') {
      const code=urlObj.searchParams.get('season');
      const season=code
        ? await row(pool,`SELECT id,code,name,starts_at,ends_at,best_n,
          (UTC_TIMESTAMP(3) BETWEEN starts_at AND ends_at) AS is_active FROM seasons WHERE code=?`,[code])
        : await seasonForTime(pool);
      if (!season) fail(404,'未找到该赛季');
      return rankings(pool,season,urlObj.searchParams,me);
    }

    if (path === '/api/matches') {
      const params=urlObj.searchParams;
      const view=params.get('view');
      const eventId=params.has('eventId')?integer(params.get('eventId')):null;
      const clubId=params.has('clubId')?integer(params.get('clubId')):null;
      const status=params.get('status');
      const ids=eventId?[eventId]:null;
      if(['profile','records','corrections'].includes(view)) {
        if(!me)fail(401,'请先登录');
        const page=listPage(params,view==='corrections'?40:15);
        if(!page)fail(400,'请提供页码');
        if(view==='corrections') {
          // Select only manageable events before paging, respecting city grants and venue changes.
          const contexts=await scoreContexts(pool,ids,me,context);
          const managed=[...contexts.values()].filter(c=>c.manager&&!c.cancelled_at).map(c=>c.id);
          const term=params.get('q')?clean(params.get('q'),'搜索词',100):'';
          const matches=await visibleMatches(me,context,managed,false,contexts,{view,term,page,clubId});
          return page.result(matches.filter(m=>m.actions.includes('correct')));
        }
        const records=await visibleMatches(me,context,ids,false,null,{view:'records',page,clubId});
        if(view==='records')return page.result(records);
        // All unresolved actions are checked, regardless of how many finished games preceded them.
        const active=await visibleMatches(me,context,ids,true,null,{clubId});
        return {...page.result(records),pending:active.filter(m=>m.actions.length)};
      }
      const matches=await visibleMatches(me,context,ids,false,null,{clubId,status});
      const page=listPage(params);
      return page?page.slice(matches):matches;
    }

    if (path === '/api/team-matches') {
      const params=urlObj.searchParams;
      const page=listPage(params);
      const conditions=[],args=[];
      if(params.has('eventId')) {conditions.push('tm.event_id=?');args.push(integer(params.get('eventId')));}
      if(params.has('clubId')) {conditions.push('? IN (e.club_id,tm.club_a_id,tm.club_b_id)');args.push(integer(params.get('clubId')));}
      if(params.has('status')) {conditions.push('tm.status=?');args.push(params.get('status'));}
      const matches=await rows(
        pool,
        `SELECT tm.*, ca.name AS club_a_name, cb.name AS club_b_name,
                e.title AS event_title, e.tier AS event_tier, e.team_rating_cap
         FROM team_matches tm
         JOIN clubs ca ON ca.id = tm.club_a_id
         JOIN clubs cb ON cb.id = tm.club_b_id
         JOIN events e ON e.id = tm.event_id
         WHERE ${conditions.join(' AND ')||'1'}
         ORDER BY tm.id DESC${page?.sql||''}`,args
      );
      return page?page.result(matches):matches;
    }

    const roster = path.match(/^\/api\/events\/(\d+)\/roster$/);
    if (roster) {
      if (!me) fail(401, '请先登录');
      const eventId = integer(roster[1]);
      const ev = await row(pool, 'SELECT club_id FROM events WHERE id=?', [eventId]);
      if (!ev) fail(404, '赛事不存在');
      if (!(await canOrganizeEvent(pool, me, ev.club_id,eventId))) fail(403, '需要赛事管理员权限');
      const players=await rows(
        pool,
        `SELECT p.id, ${publicName('p')} AS nickname,${isPublic('p.id')} published,
                p.rating, p.rd, p.club_id, c.name AS club_name, r.entry_rating,
                (SELECT COUNT(*) FROM matches m WHERE m.event_id=r.event_id AND (m.status<>'void' OR m.dispute='manual-exit')
                  AND r.player_id IN (m.a,m.b)) AS paired_count
         FROM registrations r
         JOIN players p ON p.id = r.player_id
         LEFT JOIN clubs c ON c.id = p.club_id
         WHERE r.event_id=? AND NOT EXISTS(SELECT 1 FROM event_reconfirm q WHERE q.event_id=r.event_id AND q.player_id=r.player_id)
         ORDER BY p.rating DESC, p.id`,
        [eventId]
      );
      return players.map(p=>eventPlayer(eventId,p,true));
    }

    fail(404, '接口不存在');
  }

  if (req.method !== 'POST') fail(405, '请求方式错误');


  if (path === '/api/auth/wechat' || path === '/api/identity/link') {
    const linking = path === '/api/identity/link';
    if (linking && !me) fail(401,'请先登录本人的微信账号');
    // Only a private CloudBase ingress can vouch for these headers.
    const trustCloudIdentity = process.env.WECHAT_TRUST_CLOUD_IDENTITY === 'true';
    let openid = cloudIdentity;
    let unionid = trustCloudIdentity ? optionalClean(req.headers['x-wx-unionid'], 128) : null;
    if (!openid) {
      const code = typeof data.code === 'string' ? data.code.trim() : '';
      if (process.env.WECHAT_APPID && process.env.WECHAT_SECRET && code) {
        const qs = new URLSearchParams({
          appid: process.env.WECHAT_APPID,
          secret: process.env.WECHAT_SECRET,
          js_code: code,
          grant_type: 'authorization_code',
        });
        const wxRes = await fetch(`https://api.weixin.qq.com/sns/jscode2session?${qs}`);
        const wxData = await wxRes.json();
        if (!wxRes.ok || wxData.errcode || !wxData.openid) {
          fail(401, '微信授权登录失败');
        }
        openid = wxData.openid;
        unionid = unionid || optionalClean(wxData.unionid, 128);
      } else if (process.env.NODE_ENV!=='production' && !linking && !process.env.WECHAT_SECRET && process.env.DEV_WECHAT_LOGIN === 'true'
        && process.env.HOST === '127.0.0.1' && process.env.COOKIE_SECURE !== 'true') {
        openid = optionalClean(data.dev_openid, 128) || (code ? `dev_wx_${digest(code).slice(0, 16)}` : null);
      }
    }
    if (!openid) {
      fail(400, '请通过微信小程序云托管访问，或配置 WECHAT_APPID 与 WECHAT_SECRET');
    }

    if (linking) return linkIdentity({me,tokenHash:digest(token),data,openid,unionid,transaction,row,fail,digest,derive});
    const rights=data.rightsOnly===true;
    if(data.resumePlayer==null&&!rights)validateConsent(data,fail);
    let isNew = false;
    let player = await row(pool, 'SELECT * FROM players WHERE wechat_openid=?', [openid]);
    // Silent renewal must never create a player or switch the account of an open page.
    // The id is only a consistency check. WeChat still authenticates the user above.
    if (data.resumePlayer!=null) {
      const previous=token && await row(pool,'SELECT player_id FROM sessions WHERE token_hash=?',[digest(token)]);
      const expected=previous?.player_id || data.resumePlayer;
      if(!token || !player || player.id!==expected || (data.resumePlayer && data.resumePlayer!==player.id))
        fail(401,'账号已变化，请重新微信登录');
    }
    if(rights&&!player)fail(404,'该微信没有已登记账号');
    // Renewal can restore access to the notice, never grant the new purposes.
    if(data.resumePlayer!=null && !(await row(pool,'SELECT 1 FROM player_privacy WHERE player_id=? AND policy IS NOT NULL AND closed_at IS NULL',[player.id])))fail(401,'请重新确认隐私政策');
    if (!player) {
      isNew = true;
      const fallbackNick = `微信球友${randomBytes(2).toString('hex').toUpperCase()}`;
      try {
        const [inserted] = await pool.execute(
          `INSERT INTO players(email,nickname,password_hash,wechat_openid,wechat_unionid,review_status,rating,initial_rating,peak_rating_12m,rd,gender,city)
           VALUES (NULL,?,NULL,?,?,'incomplete',1100,1100,1100,?,'M','未填写')`,
          [fallbackNick, openid, unionid, RD_INIT]
        );
        player = { id: inserted.insertId, review_status: 'incomplete' };
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        isNew = false;
        player = await row(pool, 'SELECT * FROM players WHERE wechat_openid=?', [openid]);
      }
    } else if (!rights && data.resumePlayer==null && unionid && !player.wechat_unionid) {
      await pool.execute('UPDATE players SET wechat_unionid=? WHERE id=?', [unionid, player.id]);
    }
    if(data.resumePlayer==null&&!rights)await transaction(db=>consent(db,player.id,data,context));
    const sessionRes = await issueSession(req, res, player.id);
    return { ...sessionRes, playerId: player.id, isNew, needsProfile: player.review_status === 'incomplete' };
  }

  if (path === '/api/login') {
    const rawAccount = optionalClean(data.phone ?? data.account ?? data.email, 254);
    const password = data.password;
    if (!rawAccount || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      fail(400, '请输入手机号（或邮箱）及 8 至 128 位的密码');
    }
    const isPhone = /^1[3-9]\d{9}$/.test(rawAccount);
    const candidates = isPhone
      ? await rows(pool, 'SELECT * FROM players WHERE phone=? AND password_hash IS NOT NULL ORDER BY id DESC', [rawAccount])
      : await rows(pool, 'SELECT * FROM players WHERE email=? AND password_hash IS NOT NULL', [rawAccount.toLowerCase()]);
    let matched = null;
    for (const cand of candidates) {
      const [salt, hash] = cand.password_hash.split(':');
      const actual = await derive(password, salt, 64);
      if (timingSafeEqual(actual, Buffer.from(hash, 'hex'))) {
        matched = cand;
        break;
      }
    }
    if (!matched) {
      if (!candidates.length) await derive(password, 'unregistered-user', 64);
      fail(401, '账号或密码错误');
    }
    return issueSession(req, res, matched.id);
  }

  if (path === '/api/register') {
    const rawEmail = optionalClean(data.email, 254);
    const email = rawEmail ? rawEmail.toLowerCase() : null;
    const password = data.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      fail(400, '请输入 8 至 128 位的密码');
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      fail(400, '请输入有效邮箱');
    }
    const nickname = clean(data.nickname, '昵称', 30);
    const details = application(data);
    if (email) {
      if (await row(pool, 'SELECT id FROM players WHERE email=?', [email])) fail(409, '邮箱已注册');
    } else if (await row(pool, 'SELECT id FROM players WHERE phone=? AND password_hash IS NOT NULL', [details.phone])) {
      fail(409, '该手机号已注册');
    }
    let clubId = null;
    if (data.club_id !== undefined && data.club_id !== null && data.club_id !== '') {
      clubId = integer(data.club_id, '俱乐部编号');
      const clubExists = await row(pool, 'SELECT id FROM clubs WHERE id=?', [clubId]);
      if (!clubExists) fail(400, '所选俱乐部不存在');
    }
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(password, salt, 64)).toString('hex');
    const created = await transaction(async db => {
      const [created] = await db.execute(
        `INSERT INTO players(email,nickname,password_hash,real_name,phone,initial_rating,rating,peak_rating_12m,rd,gender,city,review_status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,'approved')`,
        [
          email,
          nickname,
          `${salt}:${hash}`,
          details.name,
          details.phone,
          details.points,
          details.points,
          details.points,
          RD_INIT,
          details.gender,
          details.city,
        ]
      );
      if (clubId) await requestMembership(db, created.insertId, clubId);
      return created;
    });
    return issueSession(req, res, created.insertId);
  }

  if (!me) fail(401, '请先登录');

  if (path === '/api/auth/wechat-phone') {
    const code = clean(data.code, '手机号授权码', 256);
    const {WECHAT_APPID: appid, WECHAT_SECRET: secret} = process.env;
    if (!appid || !secret?.trim()) fail(400, '未配置微信密钥，请直接输入 11 位手机号');

    const access = await stableToken(appid,secret);
    if (!access) fail(502, '获取微信调用凭证失败，请手工输入手机号');

    // The user or guardian may withdraw while either remote request is pending.
    const checkPhoneAccess = async () => {
      const current = await row(pool, `SELECT v.policy,v.age_band,v.guardian FROM player_privacy v
        JOIN sessions s ON s.player_id=v.player_id JOIN players p ON p.id=v.player_id
        WHERE v.player_id=? AND s.token_hash=? AND s.expires_at>NOW(3) AND v.closed_at IS NULL
          AND CAST(p.wechat_openid AS BINARY)=CAST(? AS BINARY)`, [me.id, digest(token), cloudIdentity]);
      if (!active(current)) fail(403, '授权已变更，请刷新隐私中心');
    };
    await checkPhoneAccess();
    const result = await wechatPost('wxa/business/getuserphonenumber?access_token=' + encodeURIComponent(access), {code});
    const info = result?.phone_info;
    const phone = info?.purePhoneNumber ?? info?.phoneNumber;
    if (result?.errcode !== 0 || info?.watermark?.appid !== appid || info.countryCode !== '86' ||
        typeof phone !== 'string' || !/^1[3-9][0-9]{9}$/.test(phone)) {
      fail(400, '未获取到微信手机号，请手工输入');
    }
    await checkPhoneAccess();
    return { phone };
  }

  if (path === '/api/logout') {
    await pool.execute('DELETE FROM sessions WHERE token_hash=?', [digest(token)]);
    res.setHeader('Set-Cookie', `club_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
    return { ok: true };
  }

  if (path === '/api/profile') {
    const nickname = clean(data.nickname, '昵称', 30);
    if([me.real_name,me.phone].includes(nickname)) fail(400,'请使用与登记姓名和手机不同的公开昵称');
    return transaction(async db=>{
      const approval=await nicknameApproval(db,{...context,active,sessionHash:digest(token)},nickname);
      await db.execute('UPDATE players SET nickname=?, nickname_reviewed_hash=? WHERE id=?',[nickname,approval,me.id]);
      return {ok:true};
    });
  }

  const delegate = path.match(/^\/api\/clubs\/(\d+)\/admins\/(\d+)\/(grant|revoke)$/);
  if (delegate) return transaction(db => changeDelegate(db,me,integer(delegate[1]),integer(delegate[2]),delegate[3] === 'grant'));

  // Keep registration details out of the inbox. A withdrawal, decision or
  // revocation must also invalidate a reviewer who still has the old card open.
  const contactRequest=path.match(/^\/api\/club-requests\/(\d+)\/contact$/);
  if (contactRequest) return transaction(async db=>{
    const id=integer(contactRequest[1]);
    if (!isPlatformAdmin(me)) fail(403,'仅限平台审核人员核实申请人');
    const request=await row(db,"SELECT applicant_id,details FROM club_requests WHERE id=? AND kind='create' AND status='pending' FOR SHARE",[id]);
    if (!request || request.applicant_id===me.id || request.details?.shareContact!==true)
      fail(403,'此申请未授权核实或已处理');
    const contact=await row(db,'SELECT real_name,phone FROM players WHERE id=?',[request.applicant_id]);
    await db.execute("INSERT INTO operations(actor,action,target) VALUES(?,'club-request-contact',?)",[me.id,id]);
    return contact;
  });

  const decision = path.match(/^\/api\/club-requests\/(\d+)\/(approve|reject|cancel)$/);
  if (decision) return transaction(db => decideClubRequest(db, me, integer(decision[1]), decision[2], data));

  if (path === '/api/me/club') {
    return transaction(db => requestMembership(db, me.id, integer(data.club_id, '俱乐部编号')));
  }

  if (path === '/api/reapply') {
    const details = application(data);
    const nickname = optionalClean(data.nickname, 30);
    let clubId = null;
    if (data.club_id !== undefined && data.club_id !== null && data.club_id !== '') {
      clubId = integer(data.club_id, '俱乐部编号');
      const clubExists = await row(pool, 'SELECT id FROM clubs WHERE id=?', [clubId]);
      if (!clubExists) fail(400, '所选俱乐部不存在');
    }
    return transaction(async db => {
      const current=await row(db,'SELECT review_status,phone FROM players WHERE id=? FOR UPDATE',[me.id]);
      if(!['incomplete','rejected'].includes(current.review_status)) fail(409,'当前状态无法修改申请，请刷新个人资料');
      const duplicate=await needsPhoneConfirmation(db,context,current,details.phone,data.confirm_separate);
      // Registration may have waited for another writer after the request-level check.
      const privacy=await row(db,'SELECT policy,age_band,guardian,closed_at FROM player_privacy WHERE player_id=? FOR SHARE',[me.id]);
      if(!active(privacy)||privacy.closed_at||!await row(db,
        'SELECT 1 FROM sessions WHERE player_id=? AND token_hash=? AND expires_at>NOW(3) FOR SHARE',[me.id,sessionHash]))
        fail(403,'授权已变更，请刷新隐私中心');
      if(duplicate) return {needsPhoneConfirmation:true};
      const approval=await nicknameApproval(db,{...context,active,sessionHash:digest(token)},nickname);
      const [updated] = await db.execute(
        `UPDATE players
         SET nickname = COALESCE(?, nickname),
             nickname_reviewed_hash=IF(? IS NULL,nickname_reviewed_hash,?),
             real_name=?,
             phone=?,
             gender=?,
             city=?,
             initial_rating=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=? AND qr_weight>0) THEN initial_rating ELSE ? END,
             rating=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=? AND qr_weight>0) THEN rating ELSE ? END,
             peak_rating_12m=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=? AND qr_weight>0) THEN peak_rating_12m ELSE ? END,
             review_reason=IF(review_status='rejected',review_reason,NULL),
             review_status=IF(review_status='rejected','pending','approved')
         WHERE id=? AND review_status IN ('incomplete','rejected')`,
        [
          nickname,nickname,approval,
          details.name,
          details.phone,
          details.gender,
          details.city,
          me.id,
          details.points,
          me.id,
          details.points,
          me.id,
          details.points,
          me.id,
        ]
      );
      if (!updated.affectedRows) fail(409, '当前状态无法修改申请，如需改昵称或城市请在个人资料修改');
      if (clubId && me.review_status === 'incomplete') await requestMembership(db, me.id, clubId);
      return { ok: true, review_status: me.review_status === 'rejected' ? 'pending' : 'approved' };
    });
  }

  if (path === '/api/reviews/search') return reviewPlayers(context,clean(data.query,'完整球员编号或昵称',128));
  if (path === '/api/reviews/flag') return flagReview(context,data);

  const review = path.match(/^\/api\/reviews\/(\d+)\/(approve|reject)$/);
  if (review) {
    if (!isPlatformAdmin(me)) fail(403, '需要平台管理员权限');
    const targetId = integer(review[1]);
    if (targetId === me.id) fail(403, '不可审核自己的申请');
    const approved = review[2] === 'approve';
    const reason = approved ? null : clean(data.reason, '退回原因', 300);
    let overrideRating = null;
    if (approved && data.override_rating !== undefined && data.override_rating !== null && data.override_rating !== '') {
      const ov = Number(data.override_rating);
      if (!Number.isInteger(ov) || ov < QR_MIN || ov > QR_MAX) fail(400, `校准起点分需在 ${QR_MIN}–${QR_MAX} 之间`);
      overrideRating = ov;
    }
    return transaction(async db=>{
      const [updated] = await db.execute(
        `UPDATE players
         SET review_status=?,
             review_reason=?,
             reviewed_by=?,
             reviewed_at=NOW(3),
             rating = COALESCE(?, rating),
             initial_rating = COALESCE(?, initial_rating),
             peak_rating_12m = COALESCE(?, peak_rating_12m)
         WHERE id=? AND review_status='pending' AND admin=0 AND role<>'platform_admin'
           AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=? AND qr_weight>0))`,
        [approved ? 'approved' : 'rejected', reason, me.id, overrideRating, overrideRating, overrideRating, targetId, overrideRating, targetId]
      );
      if (!updated.affectedRows) fail(409, '申请已处理或不存在，已有计分记录时请留空校准分');
      await db.execute('INSERT INTO operations(actor,action,target,detail) VALUES (?,?,?,?)',
        [me.id,'review-'+review[2],targetId,JSON.stringify({overrideRating})]);
      await db.execute('INSERT INTO notices(player_id,title,detail) VALUES (?,?,?)',
        [targetId,approved?'资料复核通过':'登记资料已退回',reason||'可继续报名，仍有效的管理授权已恢复。']);
      return { ok: true };
    });
  }

  if (path === '/api/clubs') {
    const name = clean(data.name, '俱乐部/战队名称', 60);
    const orgType = ['venue','club','association','company','training'].includes(data.org_type) ? data.org_type : 'club';
    const province = optionalClean(data.province, 30) ?? '';
    const city = optionalClean(data.city, 30) ?? me.city;
    const district = optionalClean(data.district, 30) ?? '';
    const address = optionalClean(data.address, 120) ?? '';
    const tableCount = nonNegInt(data.table_count,0);
    if(orgType==='venue' && (!province||!optionalClean(data.city,30)||!address||!district||tableCount<1)) fail(400,'实体球馆请填写省市区、地址及实际球台数');
    const contact=optionalClean(data.contact,40) || '申请人';
    const shareContact=data.share_contact===true;

    return transaction(async db => {
      const creator = await row(db, 'SELECT review_status FROM players WHERE id=? FOR UPDATE', [me.id]);
      if (creator?.review_status !== 'approved') fail(403, '请先在「我的」完成参赛登记或处理复核');
      if (await row(db, "SELECT id FROM club_requests WHERE applicant_id=? AND kind='create' AND status='pending' LIMIT 1 FOR UPDATE",[me.id]))
        fail(409,'已有待审入驻申请，请在俱乐部页查看或撤回');
      if (await row(db, 'SELECT id FROM clubs WHERE name=? AND province=? AND city=? AND district=?', [name,province,city,district])) fail(409, '已有同名俱乐部');
      if (await row(db, "SELECT id FROM club_requests WHERE kind='create' AND name=? AND status='pending' AND details->>'$.province'=? AND details->>'$.city'=? AND details->>'$.district'=? FOR UPDATE", [name,province,city,district])) {
        fail(409, '同地区已有同名入驻申请正在审核');
      }
      const [saved] = await db.execute("INSERT INTO club_requests(applicant_id,kind,name,details) VALUES (?,'create',?,?)",
        [me.id,name,JSON.stringify({orgType,province,city,district,address,tableCount,contact,shareContact})]);
      return { id: saved.insertId, status: 'pending' };
    });
  }

  const penalizeMatch = path.match(/^\/api\/clubs\/(\d+)\/(?:penalize|penalties\/(\d+)\/revoke)$/);
  if (penalizeMatch) {
    return changePenalty({...context,data,nonNegInt,syncClubStars},integer(penalizeMatch[1]),
      penalizeMatch[2] ? integer(penalizeMatch[2]) : null);
  }

  if (path === '/api/events') {
    const starts = date(data.starts_at);
    const deadline = date(data.deadline);
    if (deadline <= new Date() || deadline > starts) fail(400, '报名截止须在当前时间之后且不晚于开赛');
    const capacity = integer(data.capacity);
    if (capacity < 2) fail(400, '人数上限至少为 2');

    const division = data.division ?? divisions[0].name;
    if (!divisions.some(d => d.name === division)) fail(400, '积分组别无效');

    const tierCode = data.tier ?? 'T1';
    const tierMeta = eventTiers[tierCode];
    if (!tierMeta) fail(400, '赛事级别无效');

    const format = data.format === 'team' ? 'team' : 'singles';
    if (format==='team' && data.team_mode!==true) fail(400,'新团体赛请按队报名，请更新小程序并确认队数');
    const bestOf = Number(data.best_of) === 5 ? 5 : 3;
    const feeYuan = eventFee(data.fee_yuan ?? 0, fail);
    const rewardType = ['honor', 'supplies', 'tickets', 'sponsored_cash'].includes(data.reward_type)
      ? data.reward_type
      : 'supplies';
    const sponsorName = optionalClean(data.sponsor_name, 80);
    const cashPoolYuan = nonNegInt(data.cash_pool_yuan, 0);
    const teamRatingCap =
      data.team_rating_cap !== undefined && data.team_rating_cap !== null && data.team_rating_cap !== ''
        ? integer(data.team_rating_cap, '团队总分上限')
        : null;

    if (!data.club_id) fail(400,'请选择承办俱乐部');
    const clubId = integer(data.club_id, '承办俱乐部');

    // Hard-coded compliance gates
    if (rewardType === 'sponsored_cash' || cashPoolYuan > 0) {
      if (!tierMeta.cashAllowed) {
        fail(400, '合规红线：T0–T3 常规赛事禁止设置现金奖金，请改为荣誉/器材/场馆权益或晋级门票');
      }
      if (!sponsorName) {
        fail(400, '合规红线：T4/T5 现金奖金须由商业赞助方提供并填写赞助商名称');
      }
    }

    const season = await seasonForTime(pool, starts);
    const mode = data.mode ?? 'admin';
    if (!['admin','direct','players'].includes(mode)) fail(400, '请选择确认模式');
    if (data.double_check !== undefined && typeof data.double_check !== 'boolean') fail(400, '请确认是否启用双人复核');
    if (mode === 'direct' && data.double_check) fail(400, '直接生效与双人复核不能同时开启');
    const created = await transaction(async db => {
      // Serialize publication with penalties, revocation and change of owner.
      if (!clubId || !await row(db,'SELECT id FROM clubs WHERE id=? FOR UPDATE',[clubId])) fail(404,'承办俱乐部不存在');
      if (!await canOrganizeEvent(db,me,clubId)) fail(403,'需要赛事管理员权限');
      const previous=await publication(db,me.id,data,fail);
      if (previous) return {insertId:previous};
      const club = (await loadClubsWithScores(db)).find(c=>c.id===clubId);
      const city = optionalClean(data.city, 40) ?? club.city;
      if (!city || city==='未填写') fail(400,'请填写比赛城市');
      if(club.closed_at) fail(409,'组织已停业');
      if (club.suspended) fail(403,'本馆处于停赛期，暂无法发布赛事');
      if (tierMeta.minStar>=3 && !club.verified) fail(403,'T3 及以上赛事需要先通过官方认证');
      if (club.starLevel<tierMeta.minStar) fail(403,`需要 ${tierMeta.minStar} 星及以上方可发布 ${tierMeta.code} 赛事（当前 ${club.starLevel} 星）`);
      const [saved] = await db.execute(
      `INSERT INTO events(title, venue, starts_at, deadline, capacity, division, tier, format, best_of,
                          season_id, club_id, city, fee_yuan, insurance_yuan, reward_type, sponsor_name, cash_pool_yuan, team_rating_cap)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        clean(data.title, '赛事名称'),
        clean(data.venue, '地点'),
        starts,
        deadline,
        capacity,
        division,
        tierCode,
        format,
        bestOf,
        season.id,
        clubId,
        city,
        feeYuan,
        0,
        rewardType,
        sponsorName,
        cashPoolYuan,
        teamRatingCap,
      ]
    );
      await db.execute('INSERT INTO event_host_history(event_id,name,province,city,district) VALUES (?,?,?,?,?)',[saved.insertId,club.name,club.province,club.city,club.district]);
      await db.execute('INSERT INTO event_control(event_id,mode,double_check) VALUES(?,?,?)',
        [saved.insertId,mode,Boolean(data.double_check)]);
      if (format === 'team') await createTeamSettings(db, saved.insertId, data, capacity);
      await saveAccess(db,saved.insertId,data,fail);
      await recordPublisher(db,saved.insertId,me.id,data.publish_key);
      if (format==='singles' && ['group','league','knockout'].includes(data.drawMode)) {
        const config=drawSettings({mode:data.drawMode,bye:data.drawMode==='knockout'?'rating':'first'},capacity);
        await db.execute("INSERT INTO draw_events(event_id,phase,config,seed) VALUES(?,'open',?,?)",
          [saved.insertId,JSON.stringify(config),randomBytes(16).toString('hex')]);
      }
      return saved;
    });
    if (clubId) await syncClubStars(pool, [clubId]);
    return { ok: true, id: created.insertId };
  }

  const eventAction = path.match(/^\/api\/events\/(\d+)\/(join|leave|waitlist|accept-seat|drop-seat|pair|auto-pair|award-qp|team-matches|open-live|tables|check-in|pause|end-live|sit-out)$/);
  if (eventAction) {
    const [, rawId, action] = eventAction;
    const id = integer(rawId);
    // Let queue promotion commit before reporting a conflict to a stale caller.
    const unavailable=Symbol('unavailable');
    const response=await transaction(async db => {
      const event = await row(db, 'SELECT * FROM events WHERE id=? FOR UPDATE', [id]);
      if (!event) fail(404, '赛事不存在');
      const tierMeta = eventTiers[event.tier] ?? eventTiers.T1;
      const closed = event.deadline <= new Date();
      const status = await row(db, 'SELECT cancelled_at,ended_at FROM event_control WHERE event_id=?', [id]);
      if (status?.cancelled_at || (status?.ended_at && action !== 'award-qp')) fail(409,'赛事已取消或结束');
      if (['join','waitlist','accept-seat','open-live'].includes(action)) await checkHostOpen(db,event.club_id,row,fail);
      await releaseExpired(db,id);
      const standby=await advanceWaitlist(db,id);
      if(action==='drop-seat') {
        await db.execute('DELETE FROM event_waitlist WHERE event_id=? AND player_id=?',[id,me.id]);
        await advanceWaitlist(db,id);
        return {ok:true};
      }
      if (['waitlist','accept-seat'].includes(action) && !standby.enabled) fail(409,'当前未开放候补或报名已截止');
      if (action==='open-live' && standby.enabled && await row(db,'SELECT 1 FROM event_waitlist WHERE event_id=? LIMIT 1',[id]))
        fail(409,'请在候补处理完毕或报名截止后开启随到随打');
      if (['pair','auto-pair','open-live'].includes(action) && event.starts_at>new Date()
          && await row(db,'SELECT 1 FROM event_change_exits WHERE event_id=? LIMIT 1',[id])) {
        fail(409,'重大变更前报名的球员仍可退出，请开赛后排阵');
      }
      if (['pair','auto-pair','open-live'].includes(action) && await row(db,'SELECT 1 FROM event_reconfirm WHERE event_id=? LIMIT 1',[id])) {
        fail(409,'仍有报名球友待重新确认，请等待确认期限结束');
      }
      if (['join','waitlist','accept-seat'].includes(action)) {
        const revision=await row(db,'SELECT revision FROM event_details WHERE event_id=?',[id]);
        if ((revision?.revision || 0)!==Number(data.revision || 0)) fail(409,'赛事信息已更新，请刷新后核对报名');
      }

      if (['open-live', 'tables', 'end-live', 'sit-out', 'pair', 'auto-pair', 'award-qp', 'team-matches'].includes(action)) {
        if (!(await canOrganizeEvent(db, me, event.club_id,event.id))) fail(403, '需要赛事管理员权限');
      }

      if (event.format === 'team' && await row(db, 'SELECT 1 FROM team_settings WHERE event_id=?', [id])) {
        fail(409, '按队报名的团体赛请进入「团体赛」管理队伍和排阵，不适用个人名次发分');
      }
      const draw = await row(db, 'SELECT phase FROM draw_events WHERE event_id=?', [id]);
      if (draw && (!['join', 'leave','waitlist','accept-seat'].includes(action) || ['playing', 'ended'].includes(draw.phase))) {
        fail(409, '本场已启用固定赛程，请在「赛制与对阵」中操作');
      }
      const live = await row(db,'SELECT * FROM live_sessions WHERE event_id=?',[id]);
      if (['open-live','tables','end-live','check-in','pause','sit-out'].includes(action)) {
        return liveAction(db,event,live,action,data,me);
      }
      if (live && !((action === 'award-qp' && live.ended_at) || (action === 'join' && !live.ended_at))) {
        fail(409,'随到随打由系统排赛，结束后才能颁分，离场请选暂停');
      }
      if (event.format === 'team' && (action === 'pair' || action === 'auto-pair')) {
        fail(409, '团体赛不能按普通单打排赛，请安排团体对抗');
      }
      if (action === 'pair') {
        if (!closed) fail(409, '报名截止后才能安排对阵');
        const a = integer(data.a);
        const b = integer(data.b);
        const roster = await rows(db, 'SELECT player_id FROM registrations WHERE event_id=? AND player_id IN (?,?)', [id, a, b]);
        if (roster.length !== 2) fail(400, '请选择两位不同的已报名选手');
        // The event lock also serializes reverse-order picks and retries of the same rematch.
        const latest = await row(db,
          `SELECT id FROM matches WHERE event_id=? AND (status <> 'void' OR dispute='manual-exit')
           AND ((a=? AND b=?) OR (a=? AND b=?)) ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [id, a, b, b, a]);
        if (latest && data.allow_rematch !== true) fail(409, '这两位选手已有对阵，请刷新后确认是否加赛');
        if (data.allow_rematch === true && (!latest || latest.id !== data.rematch_after))
          fail(409, '对阵已变化，请刷新后重新核对是否加赛');
        const [saved] = await db.execute("INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES (?,?,?,?,?,'scheduled')", [
          id,
          a,
          b,
          event.starts_at,
          event.venue,
        ]);
        return { ok: true, id: saved.insertId };
      }

      if (action === 'auto-pair') {
        if (!closed) fail(409, '报名截止后才能智能排赛');
        const unpaired = await rows(
          db,
          `SELECT r.player_id, p.rating
           FROM registrations r
           JOIN players p ON p.id = r.player_id
           WHERE r.event_id=?
             AND NOT EXISTS (
               SELECT 1 FROM matches m WHERE m.event_id=? AND (m.status <> 'void' OR m.dispute='manual-exit') AND (m.a=r.player_id OR m.b=r.player_id)
             )
           ORDER BY p.rating DESC, r.player_id ASC`,
          [id, id]
        );
        if (unpaired.length < 2) fail(409, '待排赛的已报名选手不足 2 人');
        const half = Math.floor(unpaired.length / 2);
        let createdCount = 0;
        for (let i = 0; i < half; i++) {
          const pA = unpaired[i];
          const pB = unpaired[i + half];
          await db.execute("INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES (?,?,?,?,?,'scheduled')", [
            id,
            pA.player_id,
            pB.player_id,
            event.starts_at,
            event.venue,
          ]);
          createdCount++;
        }
        return { ok: true, createdCount };
      }

      if (action === 'team-matches') {
        if (event.format !== 'team') fail(400, '仅限分/团体联赛支持录入团体对抗');
        if (await row(db,'SELECT 1 FROM team_resumptions WHERE event_id=?',[id])) fail(409,'补赛期间仅可完成原定盘次');
        if (!closed) fail(409, '报名截止后才能安排团体对抗');
        const clubAId = integer(data.club_a_id, '主队俱乐部');
        const clubBId = integer(data.club_b_id, '客队俱乐部');
        if (clubAId === clubBId) fail(400, '请选择两支不同的俱乐部队伍');
        const totalRubbers = Number(data.total_rubbers) === 5 ? 5 : 3;
        if (!Array.isArray(data.pairs) || data.pairs.length !== totalRubbers) {
          fail(400, `团体赛需配置 ${totalRubbers} 盘单打对阵`);
        }
        const clubs = await loadClubsWithScores(db);
        const clubA = clubs.find(c => c.id === clubAId);
        const clubB = clubs.find(c => c.id === clubBId);
        if (!clubA || !clubB) fail(404, '参赛俱乐部不存在');
        if (clubA.suspended || clubB.suspended) fail(403, '停赛处罚中的俱乐部不可参加团体赛');

        const rosterRows = await rows(
          db,
          `SELECT r.player_id, p.rating, p.club_id
           FROM registrations r JOIN players p ON p.id = r.player_id
           WHERE r.event_id = ?`,
          [id]
        );
        const rosterMap = new Map(rosterRows.map(r => [r.player_id, r]));
        const sideAPlayers = new Map();
        const sideBPlayers = new Map();

        for (const pair of data.pairs) {
          const aId = integer(pair.a, '主队选手');
          const bId = integer(pair.b, '客队选手');
          const pA = rosterMap.get(aId);
          const pB = rosterMap.get(bId);
          if (!pA || !pB) fail(400, '团体赛选手必须均已报名本场赛事');
          if (pA.club_id !== clubAId) fail(400, '主队选手未绑定主队为主战俱乐部');
          if (pB.club_id !== clubBId) fail(400, '客队选手未绑定客队为主战俱乐部');
          sideAPlayers.set(aId, pA.rating);
          sideBPlayers.set(bId, pB.rating);
        }

        if (event.team_rating_cap) {
          const sumA = [...sideAPlayers.values()].reduce((s, v) => s + v, 0);
          const sumB = [...sideBPlayers.values()].reduce((s, v) => s + v, 0);
          if (sumA > event.team_rating_cap || sumB > event.team_rating_cap) {
            fail(409, `出战阵容总分超出本场限分上限 ${event.team_rating_cap} 分`);
          }
        }

        const [tm] = await db.execute(
          'INSERT INTO team_matches (event_id, club_a_id, club_b_id, total_rubbers) VALUES (?,?,?,?)',
          [id, clubAId, clubBId, totalRubbers]
        );
        for (let idx = 0; idx < data.pairs.length; idx++) {
          const pair = data.pairs[idx];
          await db.execute(
            `INSERT INTO matches (event_id, team_match_id, rubber_no, a, b, starts_at, venue, status)
             VALUES (?,?,?,?,?,?,?,'scheduled')`,
            [id, tm.insertId, idx + 1, integer(pair.a), integer(pair.b), event.starts_at, event.venue]
          );
        }
        return { ok: true, team_match_id: tm.insertId };
      }

      if (action === 'award-qp') return awardSeasonPoints(db,event,live,data,me.id);

      // join / leave
      if (closed && !live) fail(409, '报名已截止');
      if (data.checkIn && !live) fail(409,'请刷新赛事状态');
      if (action === 'leave') {
        await db.execute('DELETE FROM registrations WHERE event_id=? AND player_id=?', [id, me.id]);
        await advanceWaitlist(db,id);
        return { ok: true };
      }

      const player = await row(db, `SELECT p.*, ${rollingPeak} AS peak_rating_12m FROM players p WHERE p.id=? FOR SHARE`, [me.id]);
      if (player.review_status !== 'approved') fail(403, '请先在「我的」完成参赛登记或处理复核');
      const state = await row(
        db,
        'SELECT count(*) AS total, MAX(player_id=?) AS joined FROM registrations WHERE event_id=?',
        [me.id, id]
      );
      if (state.joined) return data.checkIn ? checkIn(db,event,me.id) : { ok: true };
      await checkAccess(db,event,me.id,row,fail);

      if (action!=='waitlist' && tierMeta.requireWaiver && data.waiver_agreed!==true) {
        fail(400, '请先确认健康安全声明');
      }

      const gradMap = await getPlayerGraduations(db, me.id);
      const elig = checkDivisionEligibility(event.division, player, gradMap.get(me.id) ?? []);
      if (!elig.eligible) fail(409, elig.reason);
      const ticket=standby.enabled ? await row(db,'SELECT seq,offer_until>NOW(3) awarded FROM event_waitlist WHERE event_id=? AND player_id=?',[id,me.id]) : null;
      if(action==='waitlist') {
        if(ticket) return {ok:true};
        if(state.total+standby.held<event.capacity) fail(409,'已有空位，请刷新后直接报名');
        await db.execute('INSERT INTO event_waitlist(event_id,player_id) VALUES(?,?)',[id,me.id]);
        return {ok:true};
      }
      if (action==='accept-seat') {
        if(!ticket?.awarded || state.total>=event.capacity) return unavailable;
        const [removed]=await db.execute('DELETE FROM event_waitlist WHERE seq=? AND offer_until>NOW(3)',[ticket.seq]);
        if (!removed.affectedRows) fail(409,'候补确认已超时');
      } else if(ticket || state.total+standby.held>=event.capacity) return unavailable;

      await db.execute(
        `INSERT INTO registrations (event_id, player_id, club_id, insurance_agreed, waiver_agreed, entry_rating)
         VALUES (?,?,?,?,?,?)`,
        [id, me.id, player.club_id, false, data.waiver_agreed===true, elig.entryRating]
      );
      if (data.checkIn) return checkIn(db,event,me.id);
      return { ok: true };
    });
    if(response===unavailable)fail(409,action==='accept-seat'?'候补名额未到或已失效':'赛事已满员或名额正在候补确认');
    return response;
  }

  const matchAction = path.match(/^\/api\/matches\/(\d+)\/(report|confirm|return-score|correct|void|manual-exit|approve-exit|return-exit)$/);
  if (!matchAction) fail(404, '接口不存在');
  const [, rawId, action] = matchAction;

  return transaction(async db => {
    // The same transactional row serializes confirmations and correction replays across instances.
    if (action !== 'report') await row(db, 'SELECT confirmation_order FROM rating_state WHERE id=1 FOR UPDATE');
    // Lock event before match, in the same order as ending or changing the queue.
    const event = await row(db,'SELECT * FROM events WHERE id=(SELECT event_id FROM matches WHERE id=?) FOR UPDATE',[integer(rawId)]);
    const match = await row(db, 'SELECT * FROM matches WHERE id=? FOR UPDATE', [integer(rawId)]);
    if (!match?.event_id) fail(404, '比赛不存在');

    if(action.endsWith('-exit')) return applyManualExit(db,context,event,match,action,data);
    if(action==='void') {
      const c=await scoreContext(db,event.id,event.club_id,me,context,true);
      if(!canVoid(match,c)||await row(db,'SELECT 1 FROM draw_matches WHERE match_id=? UNION SELECT 1 FROM live_tables WHERE match_id=?',[match.id,match.id])) fail(409,'请在对应的现场赛程中处理');
      const revision=await row(db,'SELECT revision FROM score_state WHERE match_id=?',[match.id]);
      if ((data.expected??0)!==(revision?.revision??0)) fail(409,'对阵已变化，请刷新后再作废');
      await db.execute("UPDATE matches SET status='void' WHERE id=?",[match.id]);
      await db.execute("INSERT INTO operations(actor,action,target,detail) VALUES (?,'void',?,?)",[me.id,match.id,JSON.stringify({reason:clean(data.reason,'作废原因',200)})]);
      return {ok:true};
    }
    const result=await applyScore(db,context,event,match,action,data);
    if (action==='return-score' && match.team_match_id) {
      // A rubber can have been reported before a different rubber clinched
      // the duel. If that report is withdrawn, do not restart a dead rubber.
      await db.execute(`UPDATE matches m JOIN team_duels d ON d.team_match_id=m.team_match_id
        JOIN team_matches tm ON tm.id=d.team_match_id SET m.status='void',m.dispute='team-majority'
        WHERE m.id=? AND m.status='scheduled' AND tm.status='confirmed'`,[match.id]);
    }
    if(!result.settle) return result;
    await db.execute('UPDATE rating_state SET confirmation_order=confirmation_order+1 WHERE id=1');
    await db.execute(
      "UPDATE matches SET status='confirmed', confirmed_order=(SELECT confirmation_order FROM rating_state WHERE id=1), confirmed_at=NOW(3) WHERE id=?",
      [match.id]
    );
    const confirmed = await row(db, 'SELECT * FROM matches WHERE id=?', [match.id]);
    await rememberMatchClubs(db,event,confirmed);
    await settleMatch(db, confirmed);
    await lockTeamAppearance(db, confirmed);
    if (await row(db,'SELECT 1 FROM live_sessions WHERE event_id=? AND ended_at IS NULL',[event.id])) {
      await db.execute('DELETE FROM live_queue WHERE event_id=? AND player_id IN (?,?)',[event.id,match.a,match.b]);
      await db.execute('INSERT INTO live_queue(event_id,player_id) VALUES (?,?),(?,?)',[event.id,match.a,event.id,match.b]);
      await fillTables(db,event);
    }
    if (event?.club_id) await syncClubStars(db, [event.club_id]);
    return { ok:true };
  });
}

function canVoid(m,c) {
  return c.manager && !c.ended_at && !c.cancelled_at && !m.live_id && !m.draw_id && !m.team_match_id && m.status==='scheduled';
}

async function applyCorrection(db,event,match,games,reason,actor,decision) {
  await db.execute('INSERT INTO corrections(match_id,admin_id,old_games,new_games,reason) VALUES (?,?,?,?,?)',
    [match.id,actor,JSON.stringify(match.games),checkGames(games,event.best_of),reason]);
  await db.execute('UPDATE matches SET games=? WHERE id=?',[JSON.stringify(games),match.id]);
  if(event.tier==='T0') await settleTeamRubber(db,{...match,games},event);
  else await recomputeFromOrder(db,match.confirmed_order,match.games);
  if (match.team_match_id) await resumeTeamAfterReview(db,event,match,actor);
  await refreshDrawResults(db,event.id,decision);
  await db.execute('UPDATE score_state SET revision=revision+1 WHERE match_id=?',[match.id]);
  for(const playerId of [match.a,match.b]) await db.execute(
    'INSERT INTO notices(player_id,event_id,title,detail) VALUES (?,?,?,?)',
    [playerId,event.id,'比分更正 · 第 '+match.id+' 场',(JSON.stringify(match.games)+' → '+JSON.stringify(games)+' '+reason).slice(0,500)]);
  return reconcileManualAwards(db,{event,match,games,actor,row,rows});
}

// Only connection acquisition and the first read are safe to replay here.
// Never retry the migration, a transaction or a user action.
async function openForMigration() {
  const started = Date.now();
  const delays = [500, 1500];
  for (let attempt = 0; ; attempt++) {
    let db;
    try {
      db = await pool.getConnection();
      const info = await row(db, 'SELECT VERSION() AS version, DATABASE() AS db_name');
      return {db, info};
    } catch (error) {
      db?.destroy();
      const code = connectionFailure(error);
      if (!code) throw error;
      const elapsed = Date.now() - started;
      console.error('数据库初连失败', code, '第', attempt + 1, '次，累计毫秒', elapsed);
      const delay = delays[attempt];
      if (!delay || elapsed + delay > 12000) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// MySQL DDL commits independently. Idempotent statements plus a per-database lock allow
// a restarted deployment to finish initialization without racing another container.
async function migrate() {
  const schema = (await Promise.all(['schema.sql','features/core.sql','features/team.sql','features/draw.sql','features/event.sql','features/identity.sql','features/privacy.sql']
    .map(file => readFile(new URL(file,import.meta.url),'utf8')))).join('\n');
  const {db:migration, info} = await openForMigration();
  try {
    const { version, db_name } = info;
    console.log('数据库初连成功，启动后毫秒', Date.now() - bootTime);
    const [major, minor, patch] = version.split(/[.-]/).slice(0, 3).map(Number);
    if (/mariadb/i.test(version) || !(major > 8 || (major === 8 && (minor > 0 || patch >= 16)))) {
      throw new Error(`当前数据库版本为 ${version}，请在微信云托管选择 MySQL 8.0.16 或以上版本`);
    }
    const lock = 'qiutai:' + digest(db_name).slice(0, 48);
    const result = await row(migration, 'SELECT GET_LOCK(?, 60) AS acquired', [lock]);
    if (!result.acquired) throw new Error('等待初始化数据库超时');
    try {
      const before = await beginUpgrade(migration, process.env.PINGPANG_VERIFY_UPGRADE === '1').catch(() => {
        throw new Error('升级前核对失败，请核实原业务库和已有核对记录。已停止启动。');
      });
      for (const sql of schema.split(';').map(part => part.trim()).filter(Boolean)) {
        await migration.query(sql);
      }
      // Under the per-database migration lock. Older names start without
      // an approval and can only get one by explicitly resubmitting.
      if(!await row(migration,`SELECT 1 FROM information_schema.columns
        WHERE table_schema=DATABASE() AND table_name='players' AND column_name='nickname_reviewed_hash'`))
        await migration.query('ALTER TABLE players ADD COLUMN nickname_reviewed_hash CHAR(64) AFTER nickname');
      await initializeEventIdentity(migration);
      const clubIndexes=await rows(migration,'SHOW INDEX FROM clubs');
      if(!clubIndexes.some(i=>i.Key_name==='club_area_name')) {
        await migration.query('ALTER TABLE clubs ADD UNIQUE INDEX club_area_name(name,province,city,district)');
      }
      if(clubIndexes.some(i=>i.Key_name==='name' && !i.Non_unique)) await migration.query('ALTER TABLE clubs DROP INDEX name');
      await enableSameClubDuels(migration);
      // Older versions recorded confirmations in operations but removed the
      // pending row. Only restore a right evidenced on the *current* registration.
      await migration.query(`INSERT INTO event_change_exits(event_id,player_id)
        SELECT r.event_id,r.player_id FROM events e
        JOIN registrations r ON r.event_id=e.id
        LEFT JOIN event_control ec ON ec.event_id=e.id
        LEFT JOIN event_change_exits x ON x.event_id=r.event_id AND x.player_id=r.player_id
        WHERE e.format='singles' AND e.starts_at>NOW(3) AND ec.cancelled_at IS NULL
          AND ec.ended_at IS NULL AND x.event_id IS NULL AND EXISTS (
            SELECT 1 FROM operations o WHERE o.action='event-confirm' AND o.target=r.event_id
              AND o.actor=r.player_id AND o.created_at>r.created_at)`);
      // Legacy first submissions have no reviewer. Never reopen flagged or returned profiles.
      // A filled-out form must never activate a suspended platform role on restart.
      const levels = startingLevels.map(level => level.points);
      await migration.execute(
        `UPDATE players SET review_status=CASE
           WHEN CHAR_LENGTH(TRIM(real_name)) BETWEEN 1 AND 40
            AND CHAR_LENGTH(phone)=11 AND phone REGEXP '^1[3-9][0-9]{9}$'
            AND initial_rating IN (${levels.map(() => '?').join(',')})
           THEN 'approved' ELSE 'incomplete' END
         WHERE review_status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL
           AND admin=0 AND role<>'platform_admin'`,
        levels
      );
      if (before) await finishUpgrade(migration, before).catch(() => {
        throw new Error('升级后核对失败，请保留备份并检查核对记录。已停止启动。');
      });
    } finally {
      await migration.execute('SELECT RELEASE_LOCK(?)', [lock]);
    }
  } finally {
    migration.release();
  }
}

async function handleRequest(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  try {
    const urlObj = new URL(req.url, 'http://localhost');
    const path = urlObj.pathname;
    if (req.method === 'GET' && path === '/') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('球台网 · 请在微信小程序内查看赛事与管理俱乐部');
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(await api(req, res, path, urlObj)));
  } catch (error) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const {status, message, code} = publicError(error);
    res.statusCode = status;
    res.end(JSON.stringify({error: message, code}));
  }
}

const timers = [];
let server;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const timer of timers) clearInterval(timer);
  try {
    if (server?.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } catch {
    console.error('服务停止监听失败');
    process.exitCode = 1;
  }
  try {
    await pool?.end();
  } catch {
    console.error('数据库连接池关闭失败');
    process.exitCode = 1;
  }
}

function schedule(interval, task, failure) {
  let running, catchUp=true;
  const run = () => {
    if (!running) running=Promise.resolve().then(()=>task(catchUp))
      .then(()=>{catchUp=false;},error=>{
        catchUp=true;
        const code=connectionFailure(error);
        if(code) console.error(failure,code);
        else console.error(failure);
      })
      .finally(()=>{running=null;});
    return running;
  };
  timers.push(setInterval(run, interval).unref());
  return run;
}

let cleaningEvidence = false;
async function cleanEvidence() {
  if (cleaningEvidence) return;
  cleaningEvidence = true;
  try { await purgeExpiredEvidence(pool); }
  finally { cleaningEvidence = false; }
}

installFatalGuard();
const bootTime = Date.now();
try {
  checkServer(process.env);
  pool = createDatabasePool();
  await migrate();
  console.log('数据库初始化完成，启动后毫秒', Date.now() - bootTime);
  const purgeReviews = schedule(3600000,
    () => pool.execute('DELETE FROM content_checks WHERE created_at<=NOW()-INTERVAL 7 DAY'), '内容审核到期清理失败');
  const purgeEvidence = schedule(3600000, cleanEvidence, '认证及申诉材料到期清理失败');
  await purgeReviews();
  await purgeEvidence();
  const teams=schedule(30000, catchUp => sweepTeamTimers(pool,transaction,catchUp), '团体报名定时检查失败');
  const entries=schedule(60000, catchUp => eventReminders(pool,catchUp), '报名确认时限检查失败');
  // An instance may have slept across a deadline. Process past-due work
  // before the first list read. A failed sweep retries on the next tick.
  await Promise.all([teams(),entries()]);
  server = createServer(handleRequest);
  server.on('error', () => {
    console.error('服务监听异常');
    process.exitCode = 1;
    void shutdown();
  });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log('服务就绪，启动后毫秒', Date.now() - bootTime);
    console.log(`球台网 V2 全国积分竞技系统已启动，端口 ${port}`);
  });
} catch {
  console.error('服务启动失败，请核对配置、数据库连接和迁移状态。');
  process.exitCode = 1;
  await shutdown();
}
