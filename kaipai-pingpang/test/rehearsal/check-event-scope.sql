-- 在上海联测库逐场核对。按创建编号升序，已取消场次仍保留。无个人资料或文案。
SELECT e.id AS event_no, COALESCE(a.scope,'public') AS signup_scope,
  e.tier, e.format, COALESCE(d.config->>'$.mode','manual') AS draw_mode,
  e.capacity, e.fee_yuan, ec.cancelled_at IS NOT NULL AS cancelled, ec.ended_at IS NOT NULL AS ended,
  (SELECT COUNT(*) FROM qt_acceptance.event_invites WHERE event_id=e.id) AS invited,
  (SELECT COUNT(*) FROM qt_acceptance.registrations WHERE event_id=e.id) AS enrolled,
  (SELECT COUNT(DISTINCT r.player_id) FROM qt_acceptance.registrations r
    JOIN qt_acceptance.event_invites i ON i.event_id=r.event_id AND i.player_id=r.player_id
    WHERE r.event_id=e.id) AS invited_enrolled,
  (SELECT COUNT(*) FROM qt_acceptance.matches WHERE event_id=e.id) AS matches_total,
  (SELECT IF(COUNT(*)=2,TIMESTAMPDIFF(MICROSECOND,MIN(created_at),MAX(created_at)) DIV 1000,NULL)
    FROM qt_acceptance.registrations WHERE event_id=e.id) AS gap_ms,
  (SELECT COUNT(*) FROM qt_acceptance.event_waitlist WHERE event_id=e.id) AS waiting
FROM qt_acceptance.events e
JOIN qt_acceptance.event_control ec ON ec.event_id=e.id
LEFT JOIN qt_acceptance.event_access a ON a.event_id=e.id
LEFT JOIN qt_acceptance.draw_events d ON d.event_id=e.id
WHERE DATABASE()='qt_acceptance' ORDER BY e.id;
