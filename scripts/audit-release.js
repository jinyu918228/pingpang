import { pathToFileURL } from 'node:url';
import { createDatabasePool } from '../database.js';

// Only literal identifiers from this list are used in queries or output.
// A missing table or column means "not measured", never zero.
const counted = [
  'players', 'clubs', 'club_admins', 'club_requests', 'seasons', 'events', 'registrations',
  'team_matches', 'matches', 'rating_ledger', 'qp_awards', 'corrections', 'club_penalties',
  'club_members', 'club_details', 'founders', 'player_details', 'city_grants', 'match_affiliations',
  'identity_links', 'event_control', 'event_host_history', 'team_squads', 'draw_events', 'live_sessions',
  'live_queue', 'live_tables',
];

function integer(value) {
  if (value == null || !Number.isSafeInteger(Number(value))) throw Error('无法核对统计值');
  return Number(value);
}

export async function auditRelease(pool) {
  const db = await pool.getConnection();
  try { return await auditConnection(db); }
  finally { db.release(); }
}

// The startup caller already holds the schema lock on this connection.
export async function auditConnection(db) {
  try {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const [columns] = await db.execute(`SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col
      FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
      ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME
      WHERE c.TABLE_SCHEMA=DATABASE() AND t.TABLE_TYPE='BASE TABLE'`);
    const tables = new Set(columns.map(c => c.tbl));
    const fields = new Set(columns.map(c => c.tbl + '.' + c.col));
    const has = (table, ...names) => tables.has(table) && names.every(n => fields.has(table + '.' + n));
    const report = { tableCount: tables.size, rows: {} };
    // Keep all labels local to this file. No row data, SQL, tokens or database names go to the console.
    const metric = async (available, sql) => {
      if (!available) return null;
      const [[row]] = await db.execute(sql);
      return integer(row.n);
    };
    for (const table of counted) {
      report.rows[table] = await metric(has(table), 'SELECT COUNT(*) n FROM ' + table);
    }
    if (!has('players', 'id') || !has('clubs', 'id') || !has('matches', 'id')) throw Error('未找到业务表');
    const playerCount = (available, filter) => metric(available, 'SELECT COUNT(*) n FROM players p WHERE ' + filter);
    const sum = (table, field) => metric(has(table, field), 'SELECT COALESCE(SUM(' + field + '),0) n FROM ' + table);
    report.totals = {
      personalRating: await sum('players', 'rating'),
      clubRating: await sum('clubs', 'team_elo'),
      seasonPoints: await sum('qp_awards', 'points'),
      ledgerBefore: await sum('rating_ledger', 'before_rating'),
      ledgerAfter: await sum('rating_ledger', 'after_rating'),
      confirmed: await metric(has('matches','status'), "SELECT COUNT(*) n FROM matches WHERE status='confirmed'"),
      primaryClub: await playerCount(has('players','club_id'), 'p.club_id IS NOT NULL'),
      missingPrimaryMembership: await playerCount(has('players','club_id') && has('club_members','club_id','player_id'),
        'p.club_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM club_members cm WHERE cm.player_id=p.id AND cm.club_id=p.club_id)'),
      outOfSeasonEvents: await metric(has('events','season_id','starts_at') && has('seasons','id','starts_at','ends_at'),
        'SELECT COUNT(*) n FROM events e JOIN seasons s ON s.id=e.season_id WHERE e.starts_at NOT BETWEEN s.starts_at AND s.ends_at'),
      mismatchedAwards: await metric(has('events','season_id','id') && has('qp_awards','season_id','event_id'),
        'SELECT COUNT(*) n FROM qp_awards q JOIN events e ON e.id=q.event_id WHERE NOT (q.season_id <=> e.season_id)'),
    };
    const events = has('matches','event_id','status') && has('events','id','tier');
    const ledger = events && has('rating_ledger','match_id','before_rating','after_rating');
    const source = ' FROM matches m JOIN events e ON e.id=m.event_id ';
    const t0 = source + "JOIN rating_ledger l ON l.match_id=m.id WHERE e.tier='T0'";
    report.history = {
      officialConfirmed: await metric(events, "SELECT COUNT(*) n" + source + "WHERE m.status='confirmed' AND e.tier<>'T0'"),
      t0Confirmed: await metric(events, "SELECT COUNT(*) n" + source + "WHERE m.status='confirmed' AND e.tier='T0'"),
      t0LedgerRows: await metric(ledger, 'SELECT COUNT(*) n' + t0),
      t0RatingChanges: await metric(ledger, 'SELECT COUNT(*) n' + t0 + ' AND l.before_rating<>l.after_rating'),
      t0NonzeroWeights: await metric(ledger && has('rating_ledger','qr_weight'), 'SELECT COUNT(*) n' + t0 + ' AND l.qr_weight<>0'),
      t0AbsoluteChange: await metric(ledger, 'SELECT COALESCE(SUM(ABS(l.after_rating-l.before_rating)),0) n' + t0),
    };
    const role = has('players','role');
    report.accounts = {
      oldAdminFlag: await playerCount(has('players','admin'), 'p.admin=1'),
      platformRole: await playerCount(role, "p.role='platform_admin'"),
      clubAdminRole: await playerCount(role, "p.role='club_admin'"),
      cityPartnerRole: await playerCount(role, "p.role='city_partner'"),
      clubRoleWithoutAuthority: await playerCount(role && has('clubs','owner_id') && has('club_admins','player_id'),
        `p.role='club_admin' AND NOT EXISTS (SELECT 1 FROM clubs c WHERE c.owner_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM club_admins a WHERE a.player_id=p.id)`),
      withoutWechat: await playerCount(has('players','wechat_openid'), "COALESCE(p.wechat_openid,'')=''"),
      passwordWithoutWechat: await playerCount(has('players','wechat_openid','password_hash'),
        "COALESCE(p.wechat_openid,'')='' AND COALESCE(p.password_hash,'')<>''"),
      pending: await playerCount(has('players','review_status'), "p.review_status='pending'"),
      incomplete: await playerCount(has('players','review_status'), "p.review_status='incomplete'"),
    };
    report.qt = { orderDifferences: null, sequenceDifferences: null };
    if (has('players','created_at')) {
      const [[row]] = await db.execute(`WITH numbering AS (
        SELECT id,ROW_NUMBER() OVER (ORDER BY id) AS by_id,
          ROW_NUMBER() OVER (ORDER BY created_at,id) AS by_registration FROM players)
        SELECT COUNT(CASE WHEN by_id<>by_registration THEN 1 END) AS order_diff,
          COUNT(CASE WHEN id<>by_registration THEN 1 END) AS sequence_diff FROM numbering`);
      report.qt.orderDifferences = integer(row.order_diff);
      report.qt.sequenceDifferences = integer(row.sequence_diff);
    }
    return report;
  } finally {
    await db.rollback();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pool;
  try {
    pool = createDatabasePool();
    process.stdout.write(JSON.stringify(await auditRelease(pool), null, 2) + '\n');
  } catch {
    console.error('只读核对失败，请检查数据库配置、只读权限及业务表版本。');
    process.exitCode = 1;
  } finally {
    if (pool) await pool.end().catch(() => { process.exitCode = 1; });
  }
}
