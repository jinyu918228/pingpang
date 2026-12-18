-- 上海联测 2.0.4，只读。先核对实例并选中 qt_acceptance。
-- 默认只看计数。核对获授权的对象时，在查询窗口用完整 QT 编号替换占位符。
SELECT DATABASE() AS 当前库,
       (SELECT COUNT(DISTINCT NULLIF(wechat_openid,'')) FROM qt_acceptance.players) AS 微信账号,
       (SELECT COUNT(*) FROM qt_acceptance.players WHERE review_status='approved') AS 已登记,
       (SELECT COUNT(DISTINCT player_id) FROM qt_acceptance.sessions WHERE expires_at>UTC_TIMESTAMP(3)) AS 有效登录人数,
       (SELECT COUNT(*) FROM qt_acceptance.players WHERE admin OR role='platform_admin') AS 平台角色数,
       (SELECT COUNT(*) FROM qt_acceptance.events) AS 赛事数,
       IF(p.id IS NULL,0,1) AS 编号匹配,
       IF(p.review_status='approved' AND p.wechat_openid<>'' AND v.closed_at IS NULL
          AND v.age_band='adult' AND v.policy='2.0.4',1,0) AS 具备资格,
       IF(p.admin OR p.role='platform_admin',1,0) AS 已有角色
FROM (SELECT 'QT-待填' AS 编号) t
LEFT JOIN qt_acceptance.players p
  ON CAST(CONCAT('QT-',LPAD(p.id,GREATEST(8,CHAR_LENGTH(p.id)),'0')) AS BINARY)=CAST(t.编号 AS BINARY)
LEFT JOIN qt_acceptance.player_privacy v ON v.player_id=p.id
WHERE DATABASE()='qt_acceptance';
