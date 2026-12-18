-- 仅在上海联测实例的 qt_acceptance 执行。A、B 按对阵顺序，不输出球员身份。
-- 对账时保留缺失的流水；后续有新比赛时，当前水平分可能不同于本场赛后分。
SELECT e.id AS event_no, m.id AS match_no, IF(p.id=m.a,'A','B') AS player_side,
  d.phase, c.ended_at IS NOT NULL AS ended, m.status, m.games,
  COALESCE(s.a_ok,0)+COALESCE(s.b_ok,0) AS confirmations,
  (SELECT COUNT(*) FROM qt_acceptance.matches x WHERE x.event_id=e.id) AS pairings,
  (SELECT COUNT(*) FROM qt_acceptance.rating_ledger x WHERE x.match_id=m.id) AS rating_rows,
  (SELECT COUNT(*) FROM qt_acceptance.qp_awards x WHERE x.event_id=e.id) AS season_rows,
  (SELECT COUNT(*) FROM qt_acceptance.rating_ledger x WHERE x.player_id=p.id AND x.qr_weight>0) AS rated_games,
  p.initial_rating, l.before_rating, l.after_rating, l.after_rating-l.before_rating AS delta,
  p.rating AS current_rating, l.before_rd, l.after_rd, l.qr_weight, l.repeat_factor,
  q.placement, q.points, q.season_id=e.season_id AS same_season, q.track=e.division AS same_track,
  (SELECT COUNT(*) FROM qt_acceptance.qp_awards x
   WHERE x.player_id=p.id AND x.season_id=e.season_id) AS player_season_rows
FROM qt_acceptance.events e
JOIN qt_acceptance.event_control c ON c.event_id=e.id AND c.cancelled_at IS NULL
JOIN qt_acceptance.event_access a ON a.event_id=e.id AND a.scope='invited'
JOIN qt_acceptance.draw_events d ON d.event_id=e.id AND d.config->>'$.mode'='league'
JOIN qt_acceptance.matches m ON m.event_id=e.id
JOIN qt_acceptance.players p ON p.id IN (m.a,m.b)
LEFT JOIN qt_acceptance.score_state s ON s.match_id=m.id
LEFT JOIN qt_acceptance.rating_ledger l ON l.match_id=m.id AND l.player_id=p.id
LEFT JOIN qt_acceptance.qp_awards q ON q.event_id=e.id AND q.player_id=p.id
WHERE DATABASE()='qt_acceptance' AND e.id=4 AND e.tier='T1' AND e.format='singles'
  AND e.capacity=2 AND e.fee_yuan=0 AND e.best_of=3
ORDER BY m.id,player_side;
