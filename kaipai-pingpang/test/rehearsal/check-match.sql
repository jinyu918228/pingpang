-- 上海联测第 4 场，先核实实例、赛事编号和邀请范围。只输出比赛状态、比分和汇总数字。
SELECT e.id AS event_no, c.mode, c.double_check, e.best_of, d.phase,
  e.deadline<=UTC_TIMESTAMP(3) AS closed, e.starts_at<=UTC_TIMESTAMP(3) AS started,
  (SELECT COUNT(*) FROM qt_acceptance.registrations WHERE event_id=e.id) AS enrolled,
  (SELECT COUNT(*) FROM qt_acceptance.draw_checkins x JOIN qt_acceptance.registrations r
    USING(event_id,player_id) WHERE x.event_id=e.id AND x.checked_by=x.player_id) AS self_checkins,
  (SELECT COUNT(*) FROM qt_acceptance.matches WHERE event_id=e.id) AS pairings,
  m.status, m.games, COALESCE(s.a_ok,0)+COALESCE(s.b_ok,0) AS confirmations,
  (SELECT COUNT(*) FROM qt_acceptance.rating_ledger WHERE match_id=m.id) AS rating_rows,
  (SELECT COUNT(*) FROM qt_acceptance.qp_awards WHERE event_id=e.id) AS season_rows,
  c.ended_at IS NOT NULL AS ended
FROM qt_acceptance.events e
JOIN qt_acceptance.event_control c ON c.event_id=e.id AND c.cancelled_at IS NULL
JOIN qt_acceptance.event_access a ON a.event_id=e.id AND a.scope='invited'
JOIN qt_acceptance.draw_events d ON d.event_id=e.id AND d.config->>'$.mode'='league'
  AND e.id=4 AND e.tier='T1' AND e.format='singles' AND e.capacity=2 AND e.fee_yuan=0
LEFT JOIN qt_acceptance.matches m ON m.event_id=e.id
LEFT JOIN qt_acceptance.score_state s ON s.match_id=m.id
WHERE DATABASE()='qt_acceptance';
