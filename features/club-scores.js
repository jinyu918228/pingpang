// Use a fixed SQL alias for all player reads. Manual initial ratings without a
// ledger are trusted only during the first year after registration.
export const rollingPeak = `GREATEST(p.rating,COALESCE((
  SELECT MAX(GREATEST(l.before_rating,l.after_rating)) FROM rating_ledger l
  JOIN matches m ON m.id=l.match_id JOIN events e ON e.id=m.event_id
  WHERE l.player_id=p.id AND l.qr_weight>0 AND e.tier<>'T0' AND m.status='confirmed'
  AND m.confirmed_at BETWEEN DATE_SUB(NOW(3),INTERVAL 12 MONTH) AND NOW(3)
),IF(p.created_at>=DATE_SUB(NOW(3),INTERVAL 12 MONTH)
  AND NOT EXISTS(SELECT 1 FROM rating_ledger init WHERE init.player_id=p.id AND init.qr_weight>0),
  p.peak_rating_12m,p.rating)))`;

export async function rememberMatchClubs(db, event, match) {
  if (event.tier==='T0') return;
  await db.execute(`INSERT INTO match_affiliations(match_id,club_a_id,club_b_id)
    SELECT m.id,COALESCE(tm.club_a_id,a.club_id),COALESCE(tm.club_b_id,b.club_id)
    FROM matches m JOIN players a ON a.id=m.a JOIN players b ON b.id=m.b
    LEFT JOIN team_matches tm ON tm.id=m.team_match_id WHERE m.id=?`,[match.id]);
}

export const hostedActivity = `WITH finished AS (
  SELECT e.id,e.tier,e.club_id,IF(ec.ended_at IS NOT NULL AND tr.original_end IS NOT NULL,
    tr.original_end,COALESCE(ec.ended_at,ls.ended_at,d.ended_at)) AS completed
  FROM events e LEFT JOIN event_control ec ON ec.event_id=e.id
  LEFT JOIN team_resumptions tr ON tr.event_id=e.id
  LEFT JOIN live_sessions ls ON ls.event_id=e.id LEFT JOIN draw_events d ON d.event_id=e.id
  WHERE e.club_id IS NOT NULL AND e.tier<>'T0' AND ec.cancelled_at IS NULL
), played AS (
  SELECT m.event_id,m.a AS player_id FROM matches m WHERE m.status='confirmed'
  UNION SELECT m.event_id,m.b FROM matches m WHERE m.status='confirmed'
)
SELECT f.club_id,f.tier,f.id,COUNT(*) AS entries FROM finished f JOIN played p ON p.event_id=f.id
WHERE f.completed BETWEEN DATE_SUB(NOW(3),INTERVAL 12 MONTH) AND NOW(3)
GROUP BY f.club_id,f.tier,f.id`;

// Rank a player's first official appearance before applying the rolling time
// window. A free agent's first appearance is never reassigned to a later club.
export const playerActivity = `WITH games AS (
  SELECT m.a,m.b,m.confirmed_at,m.confirmed_order,h.club_a_id,h.club_b_id
  FROM matches m JOIN events e ON e.id=m.event_id LEFT JOIN event_control ec ON ec.event_id=e.id
  LEFT JOIN match_affiliations h ON h.match_id=m.id
  WHERE m.status='confirmed' AND e.tier<>'T0' AND ec.cancelled_at IS NULL
), sides AS (
  SELECT a AS player_id,club_a_id AS home,club_b_id AS away,confirmed_at,confirmed_order FROM games
  UNION ALL SELECT b,club_b_id,club_a_id,confirmed_at,confirmed_order FROM games
), appearances AS (
  SELECT *,ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY confirmed_order) AS appearance FROM sides
)
SELECT home AS club_id,COUNT(CASE WHEN home<>away THEN 1 END) AS cross_total,
  COUNT(CASE WHEN appearance=1 THEN 1 END) AS newcomers FROM appearances
WHERE home IS NOT NULL AND confirmed_at BETWEEN DATE_SUB(NOW(3),INTERVAL 12 MONTH) AND NOW(3)
GROUP BY home`;

export const minimumPlayers = {T1:4,T2:8,T3:16,T4:32,T5:64};
export function clubEventTotals(events) {
  const byClub = new Map();
  for (const e of events) {
    if (!(e.entries>=minimumPlayers[e.tier])) continue;
    const stats = byClub.get(e.club_id) || {hosted_events:0,completed_entries:0};
    stats.hosted_events++;
    stats.completed_entries+=Number(e.entries);
    byClub.set(e.club_id,stats);
  }
  return byClub;
}
