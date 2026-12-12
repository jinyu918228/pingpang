import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { createDatabasePool } from './database.js';
import {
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
  clubTeamEloDelta,
  startingLevels,
  ratingLevels,
  ratingProgress,
  ratingGuide,
} from './rules.js';

const pool = createDatabasePool();
const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const sessionAge = 7 * 86400;
const secure = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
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
  const city = optionalClean(data.city, 40) ?? '徐州市';
  return { name, phone, points, gender, city };
}

async function transaction(run) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await run(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '请使用 JSON');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 32768) fail(413, '请求过大');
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

const isPlatformAdmin = me => Boolean(me && (me.admin || me.role === 'platform_admin'));

// Founders are kept in clubs.owner_id and cannot be revoked through delegation.
async function clubAuthority(db, clubId, me, lock = false) {
  const suffix = lock ? ' FOR SHARE' : '';
  const club = await row(db, 'SELECT owner_id FROM clubs WHERE id=?' + suffix, [clubId]);
  if (!club) fail(404, '俱乐部不存在');
  const delegates = await rows(db, 'SELECT player_id FROM club_admins WHERE club_id=?' + suffix, [clubId]);
  return {
    manager: club.owner_id === me.id || delegates.some(d => d.player_id === me.id),
    canRevoke: club.owner_id === me.id || isPlatformAdmin(me),
    vacant: club.owner_id == null && !delegates.length,
    ownerId: club.owner_id,
  };
}

async function canOrganizeEvent(db, me, clubId) {
  if (!me) return false;
  if (isPlatformAdmin(me) || me.role === 'city_partner') return true;
  return Boolean(clubId && (await clubAuthority(db,clubId,me,true)).manager);
}

async function managedIds(me) {
  const clubs = await rows(pool,
    'SELECT id FROM clubs WHERE owner_id=? UNION SELECT club_id AS id FROM club_admins WHERE player_id=?',
    [me.id, me.id]);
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
  const target = await row(db, 'SELECT id,club_id,review_status FROM players WHERE id=? FOR UPDATE', [playerId]);
  if (!target) fail(404, '球友不存在');
  await row(db, 'SELECT id FROM clubs WHERE id=? FOR UPDATE', [clubId]);
  const auth = await clubAuthority(db,clubId,me,true);
  if (!(grant ? auth.manager || isPlatformAdmin(me) : auth.canRevoke)) fail(403, '没有此俱乐部的管理权限');
  if (playerId === auth.ownerId) fail(409, '创建人始终保留管理员权限');
  if (grant) {
    if (target.club_id !== clubId || target.review_status !== 'approved') fail(409, '只能指定本俱乐部已登记的成员');
    if (await row(db, 'SELECT 1 FROM club_admins WHERE club_id=? AND player_id=? FOR UPDATE',[clubId,playerId])) fail(409, '该成员已是管理员');
    await db.execute('INSERT INTO club_admins(club_id,player_id,granted_by) VALUES (?,?,?)', [clubId,playerId,me.id]);
    await db.execute("UPDATE players SET role='club_admin' WHERE id=? AND role='player' AND admin=0", [playerId]);
  } else if (!await removeDelegate(db,clubId,playerId)) fail(409, '该成员未被指定为管理员');
  return { ok: true };
}

function checkTransfer(player, clubId) {
  if (player.club_id === clubId) fail(409, '已经是当前主战俱乐部');
  if (!player.club_id || !player.club_bound_at) return;
  const days = (Date.now() - new Date(player.club_bound_at).getTime()) / 86400000;
  if (days < TRANSFER_COOLDOWN_DAYS) {
    fail(409, '主战俱乐部绑定满 90 天后方可变更（还剩 ' + Math.ceil(TRANSFER_COOLDOWN_DAYS - days) + ' 天）');
  }
}

async function requestMembership(db, applicantId, clubId) {
  const player = await row(db, 'SELECT * FROM players WHERE id=? FOR UPDATE', [applicantId]);
  if (player.review_status !== 'approved') fail(403, '请先完成参赛登记或处理复核');
  const club = await row(db, 'SELECT id,name FROM clubs WHERE id=?', [clubId]);
  if (!club) fail(404, '俱乐部不存在');
  checkTransfer(player, clubId);
  if (await row(db, "SELECT id FROM club_requests WHERE applicant_id=? AND kind='join' AND status='pending' FOR UPDATE", [applicantId])) {
    fail(409, '已有入会申请，请在「我的」查看或撤回');
  }
  const [saved] = await db.execute("INSERT INTO club_requests(applicant_id,kind,club_id,name) VALUES (?,'join',?,?)",
    [applicantId, clubId, club.name]);
  return { id: saved.insertId, status: 'pending' };
}

async function listClubRequests(me) {
  const requests = await rows(pool,
    `SELECT r.id,r.kind,r.name,r.status,r.applicant_id,r.club_id,r.reason,r.details,r.created_at,
            p.nickname,p.city,
            (r.status='pending' AND (CASE
              WHEN r.kind='create' THEN ?
              WHEN c.owner_id IS NULL AND NOT EXISTS (SELECT 1 FROM club_admins WHERE club_id=r.club_id) THEN ?
              ELSE c.owner_id <=> ? OR EXISTS (SELECT 1 FROM club_admins WHERE club_id=r.club_id AND player_id=?)
            END)) AS canReview
     FROM club_requests r JOIN players p ON r.applicant_id=p.id LEFT JOIN clubs c ON c.id=r.club_id
     WHERE r.applicant_id=? OR r.status='pending'
     HAVING r.applicant_id=? OR canReview=1 ORDER BY r.id DESC`,
    [isPlatformAdmin(me),isPlatformAdmin(me),me.id,me.id,me.id,me.id]);
  return requests.map(r => ({ ...r, mine: r.applicant_id === me.id, canReview: Boolean(r.canReview) }));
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
    allowed = auth.manager || (auth.vacant && isPlatformAdmin(me));
  }
  if (action === 'cancel' ? player.id !== me.id : !allowed) fail(403, '没有权限处理此申请');
  const status = { approve: 'approved', reject: 'rejected', cancel: 'cancelled' }[action];
  const reason = action === 'reject' ? clean(data.reason, '退回原因', 300) : null;
  let clubId = r.club_id;
  if (action === 'approve') {
    if (player.review_status !== 'approved') fail(409, '请先完成申请人的参赛资料复核');
    if (r.kind === 'create') {
      const d = r.details;
      if (await row(db, 'SELECT id FROM clubs WHERE name=? FOR UPDATE', [r.name])) fail(409, '已有同名俱乐部，请退回改名');
      const [created] = await db.execute(
        `INSERT INTO clubs (name,org_type,province,city,district,address,table_count,owner_id) VALUES (?,?,?,?,?,?,?,?)`,
        [r.name,d.orgType,d.province,d.city,d.district,d.address,d.tableCount,player.id]);
      clubId = created.insertId;
      if (player.role === 'player' && !player.admin) {
        await db.execute("UPDATE players SET role='club_admin' WHERE id=?", [player.id]);
      }
      // Preserve the founder's existing team or a pending choice of another team.
      if (!player.club_id && !await row(db, "SELECT id FROM club_requests WHERE applicant_id=? AND kind='join' AND status='pending' FOR UPDATE", [player.id])) {
        await db.execute('UPDATE players SET club_id=?,club_bound_at=NOW(3) WHERE id=?', [clubId,player.id]);
      }
    } else {
      checkTransfer(player,clubId);
      if (player.club_id) await removeDelegate(db,player.club_id,player.id);
      await db.execute('UPDATE players SET club_id=?,club_bound_at=NOW(3) WHERE id=?', [clubId,player.id]);
    }
  }
  await db.execute('UPDATE club_requests SET status=?,reason=?,club_id=?,reviewer_id=?,decided_at=NOW(3) WHERE id=?',
    [status,reason,clubId,me.id,id]);
  return { status, club_id: clubId };
}

async function getActiveSeason(db) {
  return (
    (await row(db, 'SELECT * FROM seasons WHERE is_active=true ORDER BY id DESC LIMIT 1')) ??
    (await row(db, 'SELECT * FROM seasons ORDER BY id DESC LIMIT 1'))
  );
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
  const clubRows = await rows(db, 'SELECT * FROM clubs ORDER BY id');
  const memberRows = await rows(
    db,
    `SELECT p.id, p.club_id, p.rating, p.rd, p.gender,
            EXISTS(SELECT 1 FROM rating_ledger l WHERE l.player_id=p.id) AS has_played
     FROM players p
     WHERE p.club_id IS NOT NULL AND p.review_status = 'approved'`
  );
  const eventStats = await rows(
    db,
    `SELECT e.club_id,
            count(DISTINCT CASE WHEN e.tier <> 'T0' THEN e.id END) AS hosted_events,
            count(CASE WHEN e.tier <> 'T0' THEN r.player_id END) AS completed_entries
     FROM events e
     LEFT JOIN registrations r ON r.event_id = e.id
     WHERE e.club_id IS NOT NULL
     GROUP BY e.club_id`
  );
  const crossRows = await rows(
    db,
    `SELECT pa.club_id AS ca, pb.club_id AS cb, count(*) AS total
     FROM matches m
     JOIN players pa ON pa.id = m.a
     JOIN players pb ON pb.id = m.b
     WHERE m.status = 'confirmed' AND pa.club_id IS NOT NULL AND pb.club_id IS NOT NULL AND pa.club_id <> pb.club_id
     GROUP BY pa.club_id, pb.club_id`
  );

  const membersByClub = new Map();
  for (const m of memberRows) {
    if (!membersByClub.has(m.club_id)) membersByClub.set(m.club_id, []);
    membersByClub.get(m.club_id).push(m);
  }
  const eventByClub = new Map(eventStats.map(s => [s.club_id, s]));
  const crossByClub = new Map();
  for (const cr of crossRows) {
    crossByClub.set(cr.ca, (crossByClub.get(cr.ca) ?? 0) + cr.total);
    crossByClub.set(cr.cb, (crossByClub.get(cr.cb) ?? 0) + cr.total);
  }

  const now = Date.now();
  const computed = clubRows
    .filter(c => {
      if (filters.city && filters.city !== 'all' && c.city !== filters.city) return false;
      if (filters.org_type && filters.org_type !== 'all' && c.org_type !== filters.org_type) return false;
      return true;
    })
    .map(c => {
      const members = membersByClub.get(c.id) ?? [];
      const ev = eventByClub.get(c.id);
      const crossClubMatches = crossByClub.get(c.id) ?? 0;
      const calibratedNewPlayers = members.filter(m => m.has_played).length;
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
        memberCount: members.length,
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
     WHERE status='confirmed'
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
    `UPDATE players
     SET rating = CASE WHEN id=? THEN ? ELSE ? END,
         rd = CASE WHEN id=? THEN ? ELSE ? END,
         peak_rating_12m = GREATEST(peak_rating_12m, CASE WHEN id=? THEN ? ELSE ? END),
         last_match_at = ?
     WHERE id IN (?,?)`,
    [
      winningId,
      settled.winnerAfter,
      settled.loserAfter,
      winningId,
      settled.winnerRdAfter,
      settled.loserRdAfter,
      winningId,
      settled.winnerAfter,
      settled.loserAfter,
      refTime,
      winningId,
      losingId,
    ]
  );

  // Dual-ledger coupling ("一赛双算"): if part of a team match, update team wins & team_elo
  if (match.team_match_id) {
    const tm = await row(db, 'SELECT * FROM team_matches WHERE id=? FOR UPDATE', [match.team_match_id]);
    if (tm) {
      const rubbers = await rows(
        db,
        `SELECT m.id, m.games FROM matches m WHERE m.team_match_id=? AND m.status='confirmed' AND m.confirmed_order <= ? ORDER BY m.rubber_no, m.id`,
        [tm.id, match.confirmed_order]
      );
      let aWins = 0;
      let bWins = 0;
      for (const r of rubbers) {
        const w = winner(r.games, bestOf);
        if (w === 0) aWins++;
        else if (w === 1) bWins++;
      }
      const majority = Math.ceil(tm.total_rubbers / 2);
      if (tm.status === 'scheduled' && (aWins >= majority || bWins >= majority)) {
        const clubRows = await rows(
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

async function recomputeFromOrder(db, fromOrder) {
  // Revert any team_matches confirmed at or after the earliest affected team match
  const affectedTm = await row(
    db,
    `SELECT min(tm.confirmed_at) AS min_at
     FROM matches m
     JOIN team_matches tm ON tm.id = m.team_match_id
     WHERE m.confirmed_order >= ? AND tm.status = 'confirmed'`,
    [fromOrder]
  );
  if (affectedTm?.min_at) {
    const tmsToRevert = await rows(
      db,
      `SELECT * FROM team_matches WHERE status='confirmed' AND confirmed_at >= ? ORDER BY confirmed_at DESC, id DESC FOR UPDATE`,
      [affectedTm.min_at]
    );
    for (const tm of tmsToRevert) {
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
  }

  // Restore rating & RD from earliest affected ledger entry
  await db.execute(
    `UPDATE players p
     JOIN (
       SELECT l.player_id, l.before_rating, l.before_rd,
              ROW_NUMBER() OVER (PARTITION BY l.player_id ORDER BY m.confirmed_order) AS position_no
       FROM rating_ledger l
       JOIN matches m ON m.id = l.match_id
       WHERE m.confirmed_order >= ?
     ) x ON x.player_id = p.id AND x.position_no = 1
     SET p.rating = x.before_rating, p.rd = x.before_rd`,
    [fromOrder]
  );

  await db.execute('DELETE l FROM rating_ledger l JOIN matches m ON l.match_id=m.id WHERE m.confirmed_order >= ?', [fromOrder]);

  // Reset peak_rating_12m to max historical remaining rating before replay
  await db.execute(
    `UPDATE players p
     SET peak_rating_12m = GREATEST(p.rating, COALESCE((
       SELECT max(GREATEST(l.before_rating, l.after_rating)) FROM rating_ledger l WHERE l.player_id = p.id
     ), p.rating))`
  );

  const replayMatches = await rows(
    db,
    'SELECT * FROM matches WHERE confirmed_order >= ? ORDER BY confirmed_order',
    [fromOrder]
  );
  for (const next of replayMatches) {
    await settleMatch(db, next);
  }
}

async function computePlayerCard(db, playerId) {
  const player = await row(
    db,
    `SELECT p.id, p.nickname, p.rating, p.rd, p.peak_rating_12m, p.rating_floor, p.gender, p.city,
            p.club_id, p.club_bound_at, p.last_match_at, p.review_status, p.admin, p.role,
            c.name AS club_name, c.star_level AS club_star
     FROM players p
     LEFT JOIN clubs c ON c.id = p.club_id
     WHERE p.id=?`,
    [playerId]
  );
  if (!player) return null;

  const season = await getActiveSeason(db);
  const gradMap = await getPlayerGraduations(db, playerId);
  const ledgerMatches = await rows(
    db,
    `SELECT m.id, m.a, m.b, m.games, m.confirmed_order,
            e.best_of,
            la.before_rating AS a_before, la.after_rating AS a_after,
            lb.before_rating AS b_before, lb.after_rating AS b_after,
            pa.nickname AS a_name, pb.nickname AS b_name
     FROM matches m
     JOIN events e ON e.id = m.event_id
     JOIN rating_ledger la ON la.match_id = m.id AND la.player_id = m.a
     JOIN rating_ledger lb ON lb.match_id = m.id AND lb.player_id = m.b
     JOIN players pa ON pa.id = m.a
     JOIN players pb ON pb.id = m.b
     WHERE m.status = 'confirmed' AND (m.a = ? OR m.b = ?)
     ORDER BY m.confirmed_order ASC`,
    [playerId, playerId]
  );

  let wins = 0;
  let streak = 0;
  let bestStreak = 0;
  let biggestUpset = null;
  for (const m of ledgerMatches) {
    const winIdx = winner(m.games, m.best_of ?? 3);
    const won = (m.a === playerId && winIdx === 0) || (m.b === playerId && winIdx === 1);
    if (won) {
      wins++;
      streak++;
      if (streak > bestStreak) bestStreak = streak;
      const selfBefore = m.a === playerId ? m.a_before : m.b_before;
      const oppBefore = m.a === playerId ? m.b_before : m.a_before;
      const oppName = m.a === playerId ? m.b_name : m.a_name;
      const diff = oppBefore - selfBefore;
      if (diff > 0 && (!biggestUpset || diff > biggestUpset.diff)) {
        biggestUpset = { opponent: oppName, oppRating: oppBefore, selfRating: selfBefore, diff };
      }
    } else {
      streak = 0;
    }
  }

  const awards = season
    ? await rows(
        db,
        `SELECT q.*, e.title AS event_title, e.tier
         FROM qp_awards q
         JOIN events e ON e.id = q.event_id
         WHERE q.player_id=? AND q.season_id=?
         ORDER BY q.points DESC`,
        [playerId, season.id]
      )
    : [];
  const seasonQp = seasonQpTotal(awards, season?.best_n ?? BEST_N_EVENTS);
  const played = ledgerMatches.length;

  return {
    ...player,
    ...ratingProgress(player.rating),
    confidence: ratingConfidence(player.rd, player.last_match_at),
    entryRating: effectiveEntryRating(player),
    graduatedDivisions: gradMap.get(player.id) ?? [],
    played,
    wins,
    winRate: played ? Math.round((100 * wins) / played) : 0,
    streak,
    bestStreak,
    biggestUpset,
    seasonQp,
    qpAwards: awards,
  };
}

async function api(req, res, path, urlObj) {
  const token =
    req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1] ??
    req.headers.cookie?.match(/(?:^|;\s*)club_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  const me = token
    ? await row(
        pool,
        `SELECT p.id, p.nickname, p.rating, p.rd, p.peak_rating_12m, p.rating_floor,
                p.gender, p.city, p.club_id, p.club_bound_at, p.last_match_at,
                p.admin, p.role, p.review_status, p.review_reason, p.real_name, p.phone, p.initial_rating,
                c.name AS club_name, c.star_level AS club_star
         FROM sessions s
         JOIN players p ON p.id = s.player_id
         LEFT JOIN clubs c ON c.id = p.club_id
         WHERE s.token_hash=? AND s.expires_at>NOW(3)`,
        [digest(token)]
      )
    : null;

  if (req.method === 'GET') {
    if (path === '/api/starting-levels') return startingLevels;
    if (path === '/api/rating-guide') return ratingGuide;
    if (path === '/api/divisions') return divisions.map(d => d.name);
    if (path === '/api/meta') {
      const season = await getActiveSeason(pool);
      return {
        season,
        startingLevels,
        wechatPhoneConfigured: Boolean(process.env.WECHAT_APPID && process.env.WECHAT_SECRET),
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
        `SELECT p.id,p.nickname,p.city,p.id <=> ? AS founder, a.player_id IS NOT NULL AS delegated
         FROM players p LEFT JOIN club_admins a ON a.club_id=? AND a.player_id=p.id
         WHERE (p.club_id=? AND p.review_status='approved') OR p.id=? OR a.player_id IS NOT NULL
         ORDER BY founder DESC,delegated DESC,p.id`,[auth.ownerId,clubId,clubId,auth.ownerId]);
      return { members: list, canRevoke: auth.canRevoke };
    }

    if (path === '/api/club-requests') {
      if (!me) fail(401, '请先登录');
      return listClubRequests(me);
    }

    if (path === '/api/reviews') {
      if (!isPlatformAdmin(me)) fail(403, '需要平台管理员权限');
      return rows(
        pool,
        `SELECT p.id, p.nickname, p.real_name, p.phone, p.initial_rating, p.gender, p.city, p.club_id, c.name AS club_name
         FROM players p LEFT JOIN clubs c ON c.id = p.club_id
         WHERE p.review_status='pending' ORDER BY p.id`
      );
    }

    if (path === '/api/me') {
      if (!me) return null;
      const card = await computePlayerCard(pool, me.id);
      return {
        ...me,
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
      };
    }

    if (path === '/api/me/card') {
      if (!me) fail(401, '请先登录');
      return computePlayerCard(pool, me.id);
    }

    const playerMatch = path.match(/^\/api\/players\/(\d+)$/);
    if (playerMatch) {
      const card = await computePlayerCard(pool, integer(playerMatch[1]));
      if (!card) fail(404, '未找到选手');
      return card;
    }

    if (path === '/api/clubs') {
      const city = urlObj.searchParams.get('city');
      const orgType = urlObj.searchParams.get('org_type');
      return loadClubsWithScores(pool, { city, org_type: orgType });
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
         LEFT JOIN rating_ledger l ON l.player_id = p.id
         LEFT JOIN matches m ON m.id = l.match_id AND m.status = 'confirmed'
         WHERE p.review_status = 'approved'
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
         WHERE m.status = 'confirmed' AND pa.city <> pb.city`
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
      const gradMap = me ? await getPlayerGraduations(pool, me.id) : new Map();
      const graduated = me ? gradMap.get(me.id) ?? [] : [];
      const events = await rows(
        pool,
        `SELECT e.*, c.name AS club_name, c.star_level AS club_star, c.org_type AS club_type,
                s.name AS season_name,
                (SELECT COUNT(*) FROM registrations r WHERE r.event_id=e.id) AS enrolled,
                EXISTS (SELECT 1 FROM registrations r WHERE r.event_id=e.id AND r.player_id=?) AS joined,
                (SELECT count(*) FROM qp_awards q WHERE q.event_id = e.id) AS qp_awarded_count
         FROM events e
         LEFT JOIN clubs c ON c.id = e.club_id
         LEFT JOIN seasons s ON s.id = e.season_id
         ORDER BY e.starts_at DESC, e.id DESC`,
        [me?.id ?? null]
      );
      return events.map(event => {
        const tierMeta = eventTiers[event.tier] ?? eventTiers.T1;
        const elig = me ? checkDivisionEligibility(event.division, me, graduated) : { eligible: null, entryRating: null, reason: null };
        return {
          ...event,
          joined: Boolean(event.joined),
          tierMeta,
          entryRating: elig.entryRating,
          eligible: elig.eligible,
          ineligibleReason: elig.reason,
        };
      });
    }

    if (path === '/api/rankings') {
      const trackParam = urlObj.searchParams.get('track');
      const cityParam = urlObj.searchParams.get('city');
      const includeDormant = urlObj.searchParams.get('include_dormant') === 'true';
      const season = await getActiveSeason(pool);

      const standings = await rows(
        pool,
        `SELECT p.id, p.nickname, p.rating, p.rd, p.peak_rating_12m, p.rating_floor,
                p.city, p.gender, p.last_match_at, p.club_id, c.name AS club_name,
                count(*) AS played,
                greatest(max(l.before_rating), max(l.after_rating)) AS peak,
                COUNT(CASE WHEN (m.a=p.id AND results.a_wins >= CEIL(e.best_of / 2))
                             OR (m.b=p.id AND results.a_wins < CEIL(e.best_of / 2)) THEN 1 END) AS wins
         FROM players p
         JOIN rating_ledger l ON l.player_id = p.id
         JOIN matches m ON m.id = l.match_id
         JOIN events e ON e.id = m.event_id
         LEFT JOIN clubs c ON c.id = p.club_id
         JOIN (
           SELECT played_match.id, COUNT(CASE WHEN game.a_score > game.b_score THEN 1 END) AS a_wins
           FROM matches played_match
           JOIN JSON_TABLE(played_match.games, '$[*]' COLUMNS (
             a_score INT PATH '$[0]', b_score INT PATH '$[1]'
           )) AS game ON TRUE
           WHERE played_match.status = 'confirmed'
           GROUP BY played_match.id
         ) results ON results.id = m.id
         WHERE m.status = 'confirmed'
         GROUP BY p.id, c.name
         ORDER BY p.rating DESC, p.id`
      );

      const now = new Date();
      const targetDiv = trackParam && trackParam !== 'all' ? findDivision(trackParam) : null;
      const qrFiltered = standings
        .map(p => ({
          ...p,
          ...ratingProgress(p.rating),
          confidence: ratingConfidence(p.rd, p.last_match_at, now),
          entryRating: effectiveEntryRating(p),
          winRate: Math.round((100 * p.wins) / p.played),
        }))
        .filter(p => {
          if (!includeDormant && p.confidence.code === 'dormant') return false;
          if (cityParam && cityParam !== 'all' && p.city !== cityParam) return false;
          if (targetDiv && targetDiv.restricted) {
            if (targetDiv.min !== null && p.rating < targetDiv.min) return false;
            if (targetDiv.max !== null && p.rating > targetDiv.max) return false;
          }
          return true;
        });

      // Compute competition ranking (ties share rank)
      let prevScore = null;
      let curRank = 0;
      const qr = qrFiltered.map((p, idx) => {
        if (p.rating !== prevScore) {
          curRank = idx + 1;
          prevScore = p.rating;
        }
        return { ...p, rank: curRank };
      });

      // Season QP leaderboard
      const qpRows = season
        ? await rows(
            pool,
            `SELECT q.player_id, q.track, q.placement, q.points,
                    p.nickname, p.rating, p.city, c.name AS club_name
             FROM qp_awards q
             JOIN players p ON p.id = q.player_id
             LEFT JOIN clubs c ON c.id = p.club_id
             WHERE q.season_id = ?`,
            [season.id]
          )
        : [];
      const qpGroups = new Map();
      for (const r of qpRows) {
        if (cityParam && cityParam !== 'all' && r.city !== cityParam) continue;
        if (targetDiv && r.track !== targetDiv.name) continue;
        const key = `${r.player_id}::${targetDiv ? r.track : 'ALL'}`;
        if (!qpGroups.has(key)) {
          qpGroups.set(key, {
            id: r.player_id,
            nickname: r.nickname,
            rating: r.rating,
            city: r.city,
            club_name: r.club_name,
            track: targetDiv ? r.track : '全赛道汇总',
            awards: [],
            champions: 0,
          });
        }
        const g = qpGroups.get(key);
        g.awards.push(r.points);
        if (r.placement === 'champion') g.champions++;
      }

      const bestN = season?.best_n ?? BEST_N_EVENTS;
      const qpUnsorted = [...qpGroups.values()]
        .map(g => ({
          ...g,
          seasonQp: seasonQpTotal(g.awards, bestN),
          eventsCounted: Math.min(g.awards.length, bestN),
          totalEvents: g.awards.length,
        }))
        .sort((a, b) => b.seasonQp - a.seasonQp || b.rating - a.rating || a.id - b.id);

      let prevQp = null;
      let curQpRank = 0;
      const qp = qpUnsorted.map((item, idx) => {
        if (item.seasonQp !== prevQp) {
          curQpRank = idx + 1;
          prevQp = item.seasonQp;
        }
        return { ...item, rank: curQpRank };
      });

      const cityList = [...new Set(standings.map(s => s.city).filter(Boolean))];
      return { season, qr, qp, tracks: divisions.map(d => d.name), cities: cityList };
    }

    if (path === '/api/matches') {
      const canSeePrivate = isPlatformAdmin(me);
      return rows(
        pool,
        `SELECT m.id, m.event_id, m.team_match_id, m.rubber_no, m.a, m.b, m.starts_at, m.venue, m.status, m.games,
                CASE WHEN ? OR ? IN (m.a, m.b) THEN m.reporter END AS reporter,
                CASE WHEN ? OR ? IN (m.a, m.b) THEN m.dispute END AS dispute,
                a.nickname AS a_name, b.nickname AS b_name,
                ca.name AS a_club, cb.name AS b_club,
                e.title AS event_title, e.tier AS event_tier, e.best_of AS best_of, e.club_id AS event_club_id,
                la.after_rating - la.before_rating AS a_delta,
                lb.after_rating - lb.before_rating AS b_delta,
                la.repeat_factor
         FROM matches m
         JOIN players a ON a.id = m.a
         JOIN players b ON b.id = m.b
         LEFT JOIN clubs ca ON ca.id = a.club_id
         LEFT JOIN clubs cb ON cb.id = b.club_id
         LEFT JOIN events e ON e.id = m.event_id
         LEFT JOIN rating_ledger la ON la.match_id = m.id AND la.player_id = m.a
         LEFT JOIN rating_ledger lb ON lb.match_id = m.id AND lb.player_id = m.b
         WHERE m.status = 'confirmed' OR m.event_id IS NOT NULL
         ORDER BY m.starts_at DESC, m.id DESC`,
        [canSeePrivate, me?.id ?? null, canSeePrivate, me?.id ?? null]
      );
    }

    if (path === '/api/team-matches') {
      return rows(
        pool,
        `SELECT tm.*, ca.name AS club_a_name, cb.name AS club_b_name,
                e.title AS event_title, e.tier AS event_tier, e.team_rating_cap
         FROM team_matches tm
         JOIN clubs ca ON ca.id = tm.club_a_id
         JOIN clubs cb ON cb.id = tm.club_b_id
         JOIN events e ON e.id = tm.event_id
         ORDER BY tm.id DESC`
      );
    }

    const roster = path.match(/^\/api\/events\/(\d+)\/roster$/);
    if (roster) {
      if (!me) fail(401, '请先登录');
      const eventId = integer(roster[1]);
      const ev = await row(pool, 'SELECT club_id FROM events WHERE id=?', [eventId]);
      if (!ev) fail(404, '赛事不存在');
      if (!(await canOrganizeEvent(pool, me, ev.club_id))) fail(403, '需要赛事管理员权限');
      return rows(
        pool,
        `SELECT p.id, p.nickname, p.rating, p.rd, p.club_id, c.name AS club_name, r.entry_rating
         FROM registrations r
         JOIN players p ON p.id = r.player_id
         LEFT JOIN clubs c ON c.id = p.club_id
         WHERE r.event_id=?
         ORDER BY p.rating DESC, p.id`,
        [eventId]
      );
    }

    fail(404, '接口不存在');
  }

  if (req.method !== 'POST') fail(405, '请求方式错误');
  const data = await body(req);

  if (path === '/api/auth/wechat') {
    // Only a private CloudBase ingress can vouch for these headers.
    const trustCloudIdentity = process.env.WECHAT_TRUST_CLOUD_IDENTITY === 'true';
    let openid = trustCloudIdentity ? optionalClean(req.headers['x-wx-openid'], 128) : null;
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
          fail(401, wxData?.errmsg ? `微信登录失败：${wxData.errmsg}` : '微信授权登录失败');
        }
        openid = wxData.openid;
        unionid = unionid || optionalClean(wxData.unionid, 128);
      } else if (!process.env.WECHAT_SECRET && process.env.DEV_WECHAT_LOGIN === 'true'
        && process.env.HOST === '127.0.0.1' && process.env.COOKIE_SECURE !== 'true') {
        openid = optionalClean(data.dev_openid, 128) || (code ? `dev_wx_${digest(code).slice(0, 16)}` : null);
      }
    }
    if (!openid) {
      fail(400, '请通过微信小程序云托管访问，或配置 WECHAT_APPID 与 WECHAT_SECRET');
    }

    let isNew = false;
    let player = await row(pool, 'SELECT * FROM players WHERE wechat_openid=?', [openid]);
    if (!player) {
      isNew = true;
      const fallbackNick = optionalClean(data.nickname, 30) || `微信球友${randomBytes(2).toString('hex').toUpperCase()}`;
      try {
        const [inserted] = await pool.execute(
          `INSERT INTO players(email,nickname,password_hash,wechat_openid,wechat_unionid,review_status,rating,initial_rating,peak_rating_12m,rd,gender,city)
           VALUES (NULL,?,NULL,?,?,'incomplete',1100,1100,1100,?,'M','徐州市')`,
          [fallbackNick, openid, unionid, RD_INIT]
        );
        player = { id: inserted.insertId, review_status: 'incomplete' };
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        isNew = false;
        player = await row(pool, 'SELECT * FROM players WHERE wechat_openid=?', [openid]);
      }
    } else if (unionid && !player.wechat_unionid) {
      await pool.execute('UPDATE players SET wechat_unionid=? WHERE id=?', [unionid, player.id]);
    }
    const sessionRes = await issueSession(req, res, player.id);
    return { ...sessionRes, isNew, needsProfile: player.review_status === 'incomplete' };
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
    if (!process.env.WECHAT_APPID || !process.env.WECHAT_SECRET) {
      fail(400, '未配置微信密钥，请直接输入 11 位手机号');
    }
    const tokenQs = new URLSearchParams({
      grant_type: 'client_credential',
      appid: process.env.WECHAT_APPID,
      secret: process.env.WECHAT_SECRET,
    });
    const tokenRes = await fetch(`https://api.weixin.qq.com/cgi-bin/token?${tokenQs}`);
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      fail(502, '获取微信调用凭证失败，请手工输入手机号');
    }
    const phoneRes = await fetch(`https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(tokenData.access_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const phoneData = await phoneRes.json();
    const phone = phoneData?.phone_info?.purePhoneNumber || phoneData?.phone_info?.phoneNumber;
    if (!phoneRes.ok || phoneData.errcode || !phone) {
      fail(400, '未获取到微信手机号，请手工输入');
    }
    return { phone };
  }

  if (path === '/api/logout') {
    await pool.execute('DELETE FROM sessions WHERE token_hash=?', [digest(token)]);
    res.setHeader('Set-Cookie', `club_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
    return { ok: true };
  }

  if (path === '/api/profile') {
    const nickname = clean(data.nickname, '昵称', 30);
    const city = optionalClean(data.city, 40) ?? me.city;
    await pool.execute('UPDATE players SET nickname=?, city=? WHERE id=?', [nickname, city, me.id]);
    return { ok: true };
  }

  const delegate = path.match(/^\/api\/clubs\/(\d+)\/admins\/(\d+)\/(grant|revoke)$/);
  if (delegate) return transaction(db => changeDelegate(db,me,integer(delegate[1]),integer(delegate[2]),delegate[3] === 'grant'));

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
      const [updated] = await db.execute(
        `UPDATE players
         SET nickname = COALESCE(?, nickname),
             real_name=?,
             phone=?,
             gender=?,
             city=?,
             initial_rating=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=?) THEN initial_rating ELSE ? END,
             rating=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=?) THEN rating ELSE ? END,
             peak_rating_12m=CASE WHEN EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=?) THEN peak_rating_12m ELSE ? END,
             review_status=IF(review_status='rejected','pending','approved'),
             review_reason=NULL
         WHERE id=? AND review_status IN ('incomplete','rejected')`,
        [
          nickname,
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

  if (path === '/api/reviews/flag') {
    if (!isPlatformAdmin(me)) fail(403, '需要平台管理员权限');
    const nickname = clean(data.nickname, '球场昵称', 30);
    const phone = clean(data.phone, '手机号', 11);
    if (!/^1[3-9][0-9]{9}$/.test(phone)) fail(400, '请输入 11 位手机号');
    return transaction(async db => {
      const people = await rows(db, 'SELECT id,admin,role,review_status FROM players WHERE nickname=? AND phone=? LIMIT 2 FOR UPDATE', [nickname, phone]);
      if (people.length !== 1) fail(409, '无法唯一匹配球友，请核对昵称和手机号');
      const target = people[0];
      if (target.admin || target.role !== 'player' || target.id === me.id) fail(403, '仅可复核普通球友');
      if (target.review_status !== 'approved') fail(409, '请先查看球友当前的登记状态');
      await db.execute("UPDATE players SET review_status='pending',reviewed_by=?,reviewed_at=NOW(3) WHERE id=?", [me.id, target.id]);
      return { ok: true };
    });
  }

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
    const [updated] = await pool.execute(
      `UPDATE players
       SET review_status=?,
           review_reason=?,
           reviewed_by=?,
           reviewed_at=NOW(3),
           rating = COALESCE(?, rating),
           initial_rating = COALESCE(?, initial_rating),
           peak_rating_12m = COALESCE(?, peak_rating_12m)
       WHERE id=? AND review_status='pending'
         AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM rating_ledger WHERE player_id=?))`,
      [approved ? 'approved' : 'rejected', reason, me.id, overrideRating, overrideRating, overrideRating, targetId, overrideRating, targetId]
    );
    if (!updated.affectedRows) fail(409, '申请已处理或不存在，已有计分记录时请留空校准分');
    return { ok: true };
  }

  if (path === '/api/clubs') {
    const name = clean(data.name, '俱乐部/战队名称', 60);
    const orgType = ['venue', 'club', 'partner'].includes(data.org_type) ? data.org_type : 'club';
    const province = optionalClean(data.province, 30) ?? '江苏省';
    const city = optionalClean(data.city, 30) ?? me.city ?? '徐州市';
    const district = optionalClean(data.district, 30) ?? '';
    const address = optionalClean(data.address, 120) ?? '';
    const tableCount = nonNegInt(data.table_count, orgType === 'venue' ? 4 : 0);

    return transaction(async db => {
      const creator = await row(db, 'SELECT role,admin,review_status FROM players WHERE id=? FOR UPDATE', [me.id]);
      if (creator.review_status !== 'approved' && !isPlatformAdmin(creator)) fail(403, '请先在「我的」完成参赛登记或处理复核');
      if (await row(db, 'SELECT id FROM clubs WHERE name=?', [name])) fail(409, '已有同名俱乐部');
      if (await row(db, "SELECT id FROM club_requests WHERE applicant_id=? AND kind='create' AND name=? AND status='pending' FOR UPDATE", [me.id,name])) {
        fail(409, '已提交同名申请，请在「我的」查看');
      }
      const [saved] = await db.execute("INSERT INTO club_requests(applicant_id,kind,name,details) VALUES (?,'create',?,?)",
        [me.id,name,JSON.stringify({orgType,province,city,district,address,tableCount})]);
      return { id: saved.insertId, status: 'pending' };
    });
  }

  const penalizeMatch = path.match(/^\/api\/clubs\/(\d+)\/penalize$/);
  if (penalizeMatch) {
    if (!isPlatformAdmin(me)) fail(403, '需要平台管理员权限');
    const clubId = integer(penalizeMatch[1]);
    const reason = clean(data.reason, '处罚原因', 300);
    const penaltyPoints = nonNegInt(data.penalty_points, 50);
    const starDeduction = nonNegInt(data.star_deduction, 1);
    const suspendDays = nonNegInt(data.suspend_days, 30);

    return transaction(async db => {
      const club = await row(db, 'SELECT * FROM clubs WHERE id=? FOR UPDATE', [clubId]);
      if (!club) fail(404, '俱乐部不存在');
      await db.execute(
        'INSERT INTO club_penalties (club_id, admin_id, reason, penalty_points, star_deduction, suspend_days) VALUES (?,?,?,?,?,?)',
        [clubId, me.id, reason, penaltyPoints, starDeduction, suspendDays]
      );
      await db.execute(
        `UPDATE clubs
         SET penalty_points = penalty_points + ?,
             star_deduction = star_deduction + ?,
             suspended_until = CASE WHEN ? > 0 THEN DATE_ADD(GREATEST(COALESCE(suspended_until, NOW(3)), NOW(3)), INTERVAL ? DAY) ELSE suspended_until END
         WHERE id=?`,
        [penaltyPoints, starDeduction, suspendDays, suspendDays, clubId]
      );
      await syncClubStars(db, [clubId]);
      return { ok: true };
    });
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
    const bestOf = Number(data.best_of) === 5 ? 5 : 3;
    const feeYuan = nonNegInt(data.fee_yuan, 0);
    const rewardType = ['honor', 'supplies', 'tickets', 'sponsored_cash'].includes(data.reward_type)
      ? data.reward_type
      : 'supplies';
    const sponsorName = optionalClean(data.sponsor_name, 80);
    const cashPoolYuan = nonNegInt(data.cash_pool_yuan, 0);
    const teamRatingCap =
      data.team_rating_cap !== undefined && data.team_rating_cap !== null && data.team_rating_cap !== ''
        ? integer(data.team_rating_cap, '团队总分上限')
        : null;

    let clubId = data.club_id ? integer(data.club_id, '承办俱乐部') : me.club_id;
    if (!clubId) {
      const fallbackClub = await row(pool, 'SELECT id FROM clubs ORDER BY id LIMIT 1');
      clubId = fallbackClub?.id ?? null;
    }

    if (!(await canOrganizeEvent(pool, me, clubId))) fail(403, '需要赛事管理员或认证俱乐部权限');

    if (clubId) {
      const clubs = await loadClubsWithScores(pool);
      const club = clubs.find(c => c.id === clubId);
      if (!club) fail(404, '承办俱乐部不存在');
      if (club.suspended) fail(403, '俱乐部当前处于信用停赛处罚期，暂无法发布认证赛事');
      if (!isPlatformAdmin(me) && club.starLevel < tierMeta.minStar) {
        fail(403, `需要 ${tierMeta.minStar} 星及以上认证俱乐部方可发布 ${tierMeta.code} 赛事（当前 ${club.starLevel} 星）`);
      }
    }

    // Hard-coded compliance gates
    if (rewardType === 'sponsored_cash' || cashPoolYuan > 0) {
      if (!tierMeta.cashAllowed) {
        fail(400, '合规红线：T0–T3 常规赛事禁止设置现金奖金，请改为荣誉/器材/场馆权益或晋级门票');
      }
      if (!sponsorName) {
        fail(400, '合规红线：T4/T5 现金奖金须由商业赞助方提供并填写赞助商名称');
      }
    }

    const season = await getActiveSeason(pool);
    const city = optionalClean(data.city, 40) ?? me.city ?? '徐州市';
    const [created] = await pool.execute(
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
        season?.id ?? null,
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
    if (clubId) await syncClubStars(pool, [clubId]);
    return { ok: true, id: created.insertId };
  }

  const eventAction = path.match(/^\/api\/events\/(\d+)\/(join|leave|pair|auto-pair|award-qp|team-matches)$/);
  if (eventAction) {
    const [, rawId, action] = eventAction;
    const id = integer(rawId);

    return transaction(async db => {
      const event = await row(db, 'SELECT * FROM events WHERE id=? FOR UPDATE', [id]);
      if (!event) fail(404, '赛事不存在');
      const tierMeta = eventTiers[event.tier] ?? eventTiers.T1;
      const closed = event.deadline <= new Date();

      if (['pair', 'auto-pair', 'award-qp', 'team-matches'].includes(action)) {
        if (!(await canOrganizeEvent(db, me, event.club_id))) fail(403, '需要赛事管理员权限');
      }

      if (action === 'pair') {
        if (!closed) fail(409, '报名截止后才能安排对阵');
        const a = integer(data.a);
        const b = integer(data.b);
        const roster = await rows(db, 'SELECT player_id FROM registrations WHERE event_id=? AND player_id IN (?,?)', [id, a, b]);
        if (roster.length !== 2) fail(400, '请选择两位不同的已报名选手');
        if (data.allow_rematch === false) {
          const existing = await row(
            db,
            `SELECT id FROM matches WHERE event_id=? AND status <> 'void'
             AND ((a=? AND b=?) OR (a=? AND b=?)) LIMIT 1`,
            [id, a, b, b, a]
          );
          if (existing) fail(409, '这两位选手已有对阵，请返回刷新后确认是否再安排');
        }
        await db.execute("INSERT INTO matches(event_id,a,b,starts_at,venue,status) VALUES (?,?,?,?,?,'scheduled')", [
          id,
          a,
          b,
          event.starts_at,
          event.venue,
        ]);
        return { ok: true };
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
               SELECT 1 FROM matches m WHERE m.event_id=? AND m.status <> 'void' AND (m.a=r.player_id OR m.b=r.player_id)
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

      if (action === 'award-qp') {
        if (!tierMeta.qp) fail(400, 'T0 馆内练球不发放赛季 QP');
        const seasonId = event.season_id ?? (await getActiveSeason(db))?.id;
        if (!seasonId) fail(500, '未配置当前赛季');
        const list = Array.isArray(data.awards) ? data.awards : [{ player_id: data.player_id, placement: data.placement }];
        if (!list.length) fail(400, '请提供获奖选手列表');

        for (const item of list) {
          const playerId = integer(item.player_id, '选手编号');
          const placement = item.placement;
          if (!qpPlacements.some(p => p.code === placement)) fail(400, '名次档位无效');
          const reg = await row(db, 'SELECT 1 FROM registrations WHERE event_id=? AND player_id=?', [id, playerId]);
          if (!reg) fail(400, '仅可为本场已报名选手颁发赛季 QP');
          const pts = qpForPlacement(event.tier, placement);
          await db.execute(
            `INSERT INTO qp_awards (season_id, event_id, player_id, track, placement, points)
             VALUES (?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE placement=?, points=?, track=?`,
            [seasonId, id, playerId, event.division, placement, pts, placement, pts, event.division]
          );
        }
        return { ok: true };
      }

      // join / leave
      if (closed) fail(409, '报名已截止');
      if (action === 'leave') {
        await db.execute('DELETE FROM registrations WHERE event_id=? AND player_id=?', [id, me.id]);
        return { ok: true };
      }

      const player = await row(db, 'SELECT * FROM players WHERE id=? FOR SHARE', [me.id]);
      if (player.review_status !== 'approved') fail(403, '请先在「我的」完成参赛登记或处理复核');
      const state = await row(
        db,
        'SELECT count(*) AS total, MAX(player_id=?) AS joined FROM registrations WHERE event_id=?',
        [me.id, id]
      );
      if (state.joined) return { ok: true };

      if (tierMeta.requireWaiver && !data.waiver_agreed) {
        fail(400, '请先确认健康安全声明');
      }

      const gradMap = await getPlayerGraduations(db, me.id);
      const elig = checkDivisionEligibility(event.division, player, gradMap.get(me.id) ?? []);
      if (!elig.eligible) fail(409, elig.reason);
      if (state.total >= event.capacity) fail(409, '赛事已满员');

      await db.execute(
        `INSERT INTO registrations (event_id, player_id, club_id, insurance_agreed, waiver_agreed, entry_rating)
         VALUES (?,?,?,?,?,?)`,
        [id, me.id, player.club_id, false, Boolean(data.waiver_agreed), elig.entryRating]
      );
      return { ok: true };
    });
  }

  const matchAction = path.match(/^\/api\/matches\/(\d+)\/(report|confirm|correct)$/);
  if (!matchAction) fail(404, '接口不存在');
  const [, rawId, action] = matchAction;

  return transaction(async db => {
    // The same transactional row serializes confirmations and correction replays across instances.
    if (action !== 'report') await row(db, 'SELECT confirmation_order FROM rating_state WHERE id=1 FOR UPDATE');
    const match = await row(db, 'SELECT * FROM matches WHERE id=? FOR UPDATE', [integer(rawId)]);
    if (!match?.event_id) fail(404, '比赛不存在');
    const event = await row(db, 'SELECT club_id, best_of FROM events WHERE id=?', [match.event_id]);
    const allowed = await canOrganizeEvent(db, me, event?.club_id);
    const bestOf = event?.best_of ?? 3;

    const verify = status => {
      if (!allowed) fail(403, '没有操作这场比赛的权限');
      if (match.status !== status) fail(409, '比赛状态已变化，请刷新');
    };

    switch (action) {
      case 'report':
        verify('scheduled');
        await db.execute("UPDATE matches SET status='reported', games=?, reporter=? WHERE id=?", [checkGames(data.games, bestOf), me.id, match.id]);
        break;
      case 'confirm': {
        verify('reported');
        await db.execute('UPDATE rating_state SET confirmation_order=confirmation_order+1 WHERE id=1');
        await db.execute(
          "UPDATE matches SET status='confirmed', confirmed_order=(SELECT confirmation_order FROM rating_state WHERE id=1), confirmed_at=NOW(3) WHERE id=?",
          [match.id]
        );
        const confirmed = await row(db, 'SELECT * FROM matches WHERE id=?', [match.id]);
        await settleMatch(db, confirmed);
        if (event?.club_id) await syncClubStars(db, [event.club_id]);
        break;
      }
      case 'correct':
        verify('confirmed');
        await db.execute('INSERT INTO corrections(match_id,admin_id,old_games,new_games,reason) VALUES (?,?,?,?,?)', [
          match.id,
          me.id,
          JSON.stringify(match.games),
          checkGames(data.games, bestOf),
          clean(data.reason, '更正原因', 500),
        ]);
        await db.execute('UPDATE matches SET games=? WHERE id=?', [JSON.stringify(data.games), match.id]);
        await recomputeFromOrder(db, match.confirmed_order);
        break;
    }
    return { ok: true };
  });
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

// MySQL DDL commits independently. Idempotent statements plus a per-database lock allow
// a restarted deployment to finish initialization without racing another container.
const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
const migration = await pool.getConnection();
try {
  const { version, db_name } = await row(migration, 'SELECT VERSION() AS version, DATABASE() AS db_name');
  const [major, minor, patch] = version.split(/[.-]/).slice(0, 3).map(Number);
  if (/mariadb/i.test(version) || !(major > 8 || (major === 8 && (minor > 0 || patch >= 16)))) {
    throw new Error(`当前数据库版本为 ${version}，请在微信云托管选择 MySQL 8.0.16 或以上版本`);
  }
  const lock = 'qiutai:' + digest(db_name).slice(0, 48);
  const result = await row(migration, 'SELECT GET_LOCK(?, 60) AS acquired', [lock]);
  if (!result.acquired) throw new Error('等待初始化数据库超时');
  try {
    for (const sql of schema.split(';').map(part => part.trim()).filter(Boolean)) {
      await migration.query(sql);
    }
    // Legacy first submissions have no reviewer. Never reopen flagged or returned profiles.
    const levels = startingLevels.map(level => level.points);
    await migration.execute(
      `UPDATE players SET review_status=CASE
         WHEN CHAR_LENGTH(TRIM(real_name)) BETWEEN 1 AND 40
          AND CHAR_LENGTH(phone)=11 AND phone REGEXP '^1[3-9][0-9]{9}$'
          AND initial_rating IN (${levels.map(() => '?').join(',')})
         THEN 'approved' ELSE 'incomplete' END
       WHERE review_status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL`,
      levels
    );
  } finally {
    await migration.execute('SELECT RELEASE_LOCK(?)', [lock]);
  }
} finally {
  migration.release();
}

createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  try {
    const urlObj = new URL(req.url, 'http://localhost');
    const path = urlObj.pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, mime] = assets.get(path);
      res.setHeader('Content-Type', `${mime}; charset=utf-8`);
      res.end(await readFile(new URL(`./public/${file}`, import.meta.url)));
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(await api(req, res, path, urlObj)));
  } catch (error) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = error.status ?? (error.code === 'ER_DUP_ENTRY' ? 409 : 500);
    if (res.statusCode === 500) console.error(error);
    res.end(
      JSON.stringify({
        error: error.status ? error.message : res.statusCode === 409 ? '记录已存在或重复操作' : '服务器暂时无法处理请求',
      })
    );
  }
}).listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => {
  console.log(`球台 V2 全国积分竞技系统已启动，端口 ${process.env.PORT || 3000}`);
});
