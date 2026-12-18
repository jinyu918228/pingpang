-- 2.0.4 资格预检。仅将下方占位符替换为本人复制的完整编号。角色总数包括暂停者。
SELECT DATABASE() AS 当前库,
       (SELECT COUNT(*) FROM kaipai_pingpang.players
         WHERE admin OR role = 'platform_admin') AS 管理员人数,
       IF(p.review_status = 'approved' AND p.wechat_openid <> '', 1, 0) AS 目标微信已登记,
       IF(p.review_status = 'approved' AND p.wechat_openid <> '' AND v.closed_at IS NULL
          AND v.age_band = 'adult' AND v.policy = '2.0.4', 1, 0) AS 符合新版资格
FROM (SELECT 'QT-待填' AS 编号) t
LEFT JOIN kaipai_pingpang.players p
  ON BINARY CONCAT('QT-', LPAD(p.id, GREATEST(8, CHAR_LENGTH(p.id)), '0')) = BINARY t.编号
LEFT JOIN kaipai_pingpang.player_privacy v ON v.player_id = p.id
WHERE DATABASE() = 'kaipai_pingpang';
