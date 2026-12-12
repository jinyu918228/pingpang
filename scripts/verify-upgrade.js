import { auditConnection } from './audit-release.js';

const version = '2.0.0';
// Season creation and first-review status changes are intentional in 2.0.0.
// Compare only the aggregates that must survive this particular migration.
const stable = {
  rows: ['players','clubs','club_admins','club_requests','events','registrations','team_matches',
    'matches','rating_ledger','qp_awards','corrections','club_penalties'],
  totals: ['personalRating','clubRating','seasonPoints','ledgerBefore','ledgerAfter','confirmed',
    'primaryClub','mismatchedAwards'],
  history: ['officialConfirmed','t0Confirmed','t0LedgerRows','t0RatingChanges','t0NonzeroWeights','t0AbsoluteChange'],
  accounts: ['oldAdminFlag','platformRole','clubAdminRole','cityPartnerRole','clubRoleWithoutAuthority',
    'withoutWechat','passwordWithoutWechat'],
  qt: ['orderDifferences','sequenceDifferences'],
};

export function differences(before, after) {
  const changed = [];
  for (const [group, fields] of Object.entries(stable)) {
    for (const key of fields) {
      const value = before[group]?.[key];
      if (!Number.isSafeInteger(value) || value !== after[group]?.[key]) changed.push(group + '.' + key);
    }
  }
  for (const key of ['live_sessions','live_queue','live_tables']) {
    // Earlier versions did not have the live play tables.
    if ((before.rows[key] ?? 0) !== after.rows[key]) changed.push('rows.' + key);
  }
  if (after.totals.missingPrimaryMembership !== 0) changed.push('totals.missingPrimaryMembership');
  return changed;
}

// Both calls run under the server's existing per-database migration lock.
// DDL commits independently, so retries must never replace the original snapshot.
export async function beginUpgrade(db, enabled = true) {
  const [[table]] = await db.execute(`SELECT 1 AS present FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='release_audits'`);
  if (table) {
    const [[saved]] = await db.execute(
      'SELECT before_summary, after_summary, passed FROM release_audits WHERE version=?', [version]);
    if (saved?.passed === 1) return null;
    if (saved?.after_summary) throw Error('升级核对未通过，请先复核原始汇总');
    if (saved) return saved.before_summary;
  }
  // A previous attempt with a saved baseline must be checked even if the
  // operator later disabled the flag. Ordinary new installations skip this step.
  if (!enabled) return null;
  const before = await auditConnection(db);
  // An unused 1.3.0 database already contains a default club.
  if (!before.rows.clubs || !before.rows.players || !before.rows.events || before.rows.club_members !== null ||
      Object.entries(stable).some(([group, keys]) => keys.some(key => !Number.isSafeInteger(before[group][key])))) {
    throw Error('原业务库未确认或已升级');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS release_audits (
    version VARCHAR(32) PRIMARY KEY,
    before_summary JSON NOT NULL, after_summary JSON,
    started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), checked_at DATETIME(3),
    passed TINYINT NOT NULL DEFAULT 0
  ) ENGINE=InnoDB`);
  await db.execute('INSERT INTO release_audits(version,before_summary) VALUES (?,?)',
    [version, JSON.stringify(before)]);
  return before;
}

export async function finishUpgrade(db, before) {
  const after = await auditConnection(db);
  const changed = differences(before, after);
  const [result] = await db.execute(`UPDATE release_audits
    SET after_summary=?, checked_at=NOW(3), passed=? WHERE version=? AND after_summary IS NULL`,
    [JSON.stringify(after), changed.length ? 0 : 1, version]);
  if (result.affectedRows !== 1) throw Error('核对记录保存失败');
  if (changed.length) {
    console.error('升级核对差异', changed.join(', '));
    throw Error('升级核对未通过');
  }
  console.log('升级核对通过', version, '球员', after.rows.players, '球馆', after.rows.clubs,
    '赛事', after.rows.events, '报名', after.rows.registrations, '对局', after.rows.matches,
    '积分流水', after.rows.rating_ledger);
}
