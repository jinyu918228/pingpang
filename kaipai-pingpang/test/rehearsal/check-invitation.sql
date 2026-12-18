-- 仅供上海联测库。全库汇总，含已取消场次。逐场结果另看 check-event-scope.sql。
SELECT
  (SELECT COUNT(*) FROM qt_acceptance.players WHERE admin OR role='platform_admin') AS admins,
  (SELECT COUNT(DISTINCT g.player_id) FROM qt_acceptance.city_grants g
    JOIN qt_acceptance.players p ON p.id=g.player_id
    JOIN qt_acceptance.clubs c ON c.province=g.province AND c.city=g.city
    WHERE g.expires_at>UTC_TIMESTAMP(3) AND c.verified=1 AND p.admin=0 AND p.role<>'platform_admin') AS hosts,
  (SELECT COUNT(*) FROM qt_acceptance.content_checks WHERE scope='/api/events' AND decision='pending') AS pending,
  (SELECT COUNT(*) FROM qt_acceptance.content_checks
    WHERE scope='/api/events' AND decision='allow' AND reviewer<>player_id AND sample IS NULL) AS reviewed,
  (SELECT COUNT(*) FROM qt_acceptance.events) AS events_total,
  (SELECT COUNT(*) FROM qt_acceptance.events e JOIN qt_acceptance.event_access a ON a.event_id=e.id
    JOIN qt_acceptance.draw_events d ON d.event_id=e.id JOIN qt_acceptance.event_control ec ON ec.event_id=e.id
    WHERE e.format='singles' AND e.tier='T1' AND e.capacity=2 AND e.fee_yuan=0 AND a.scope='invited'
    AND d.config->>'$.mode'='league' AND ec.cancelled_at IS NULL AND ec.ended_at IS NULL) AS paired,
  (SELECT COUNT(*) FROM qt_acceptance.event_invites) AS invites,
  (SELECT COUNT(*) FROM qt_acceptance.registrations) AS enrolled,
  (SELECT COUNT(*) FROM qt_acceptance.matches) AS matches_total
FROM DUAL WHERE DATABASE()='qt_acceptance';
