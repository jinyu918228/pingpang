CREATE TABLE IF NOT EXISTS event_control (
 event_id INT PRIMARY KEY, cancelled_at DATETIME(3), ended_at DATETIME(3),
 mode VARCHAR(16) NOT NULL DEFAULT 'admin', double_check BOOLEAN NOT NULL DEFAULT 0,
 FOREIGN KEY (event_id) REFERENCES events(id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS notices (
 id INT AUTO_INCREMENT PRIMARY KEY, player_id INT NOT NULL, event_id INT,
 title VARCHAR(100) NOT NULL, detail VARCHAR(500) NOT NULL, created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
 seen TINYINT DEFAULT 0, INDEX (player_id,seen,id), FOREIGN KEY (player_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS club_members (
 club_id INT NOT NULL, player_id INT NOT NULL, joined_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY(club_id,player_id), FOREIGN KEY (club_id) REFERENCES clubs(id), FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;
INSERT IGNORE INTO club_members(club_id,player_id) SELECT club_id,id FROM players WHERE club_id IS NOT NULL;
INSERT IGNORE INTO club_members(club_id,player_id) SELECT id,owner_id FROM clubs WHERE owner_id IS NOT NULL;
INSERT IGNORE INTO club_members(club_id,player_id) SELECT club_id,player_id FROM club_admins;
CREATE TABLE IF NOT EXISTS player_details (
 player_id INT PRIMARY KEY, team_lock_until DATETIME(3), province VARCHAR(64), city VARCHAR(64), district VARCHAR(64),
 moved_at DATETIME(3), avatar_url MEDIUMTEXT, FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS club_details (
 club_id INT PRIMARY KEY, kind VARCHAR(24) NOT NULL, certified TINYINT DEFAULT 0,
 intro VARCHAR(240), cover MEDIUMTEXT, FOREIGN KEY(club_id) REFERENCES clubs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO club_details(club_id,kind) SELECT id,IF(org_type='partner','association',org_type) FROM clubs;
-- The first release seeded only clubs.verified. Revocation and moves clear it.
UPDATE club_details d JOIN clubs c ON c.id=d.club_id
SET d.certified=1
WHERE c.verified=1 AND d.certified=0 AND c.owner_id IS NULL
  AND c.org_type='venue' AND d.kind='venue' AND c.name='广盛家具城 · 卡派球台旗舰馆'
  AND c.province='江苏省' AND c.city='徐州市' AND c.district='睢宁县'
  AND c.address='广盛家具城乒乓球中心' AND c.table_count=12;
CREATE TABLE IF NOT EXISTS city_grants (
 player_id INT NOT NULL, province VARCHAR(64) NOT NULL, city VARCHAR(64) NOT NULL, expires_at DATETIME(3) NOT NULL,
 PRIMARY KEY(player_id,province,city), FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS officials (
 id INT AUTO_INCREMENT PRIMARY KEY, event_id INT NOT NULL, player_id INT NOT NULL,
 duty VARCHAR(16) NOT NULL, scope VARCHAR(12) NOT NULL, target INT NOT NULL DEFAULT 0,
 granted_by INT NOT NULL, UNIQUE(event_id,player_id,duty,scope,target), FOREIGN KEY(event_id) REFERENCES events(id),
 FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS score_state (
 match_id INT PRIMARY KEY, revision INT NOT NULL DEFAULT 0, a_ok TINYINT DEFAULT 0, b_ok TINYINT DEFAULT 0, confirmed_by INT,
 FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS casework (
 id INT AUTO_INCREMENT PRIMARY KEY, author INT NOT NULL, kind VARCHAR(24) NOT NULL, object_id INT NOT NULL,
 detail VARCHAR(500) NOT NULL, payload JSON, status VARCHAR(16) NOT NULL DEFAULT 'pending', reply VARCHAR(500),
 handler INT, created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3), handled_at DATETIME(3), INDEX(kind,status,object_id), INDEX(author),
 FOREIGN KEY (author) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS operations (
 id INT AUTO_INCREMENT PRIMARY KEY, actor INT NOT NULL, action VARCHAR(50) NOT NULL, target INT NOT NULL, detail JSON,
 created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3), INDEX(action,target)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS match_affiliations (
 match_id INT PRIMARY KEY, club_a_id INT, club_b_id INT,
 FOREIGN KEY(match_id) REFERENCES matches(id) ON DELETE CASCADE
) ENGINE=InnoDB;
INSERT IGNORE INTO match_affiliations(match_id,club_a_id,club_b_id)
 SELECT m.id, COALESCE(tm.club_a_id,ra.club_id), COALESCE(tm.club_b_id,rb.club_id)
 FROM matches m JOIN events e ON e.id=m.event_id
 LEFT JOIN team_matches tm ON tm.id=m.team_match_id
 LEFT JOIN registrations ra ON ra.event_id=m.event_id AND ra.player_id=m.a
 LEFT JOIN registrations rb ON rb.event_id=m.event_id AND rb.player_id=m.b
 WHERE m.status='confirmed' AND e.tier<>'T0';
CREATE TABLE IF NOT EXISTS founders(
 club_id INT PRIMARY KEY, player_id INT NOT NULL,
 FOREIGN KEY(club_id) REFERENCES clubs(id), FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;
INSERT IGNORE INTO founders(club_id,player_id) SELECT id,owner_id FROM clubs WHERE owner_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS club_penalty_review (
 penalty_id INT PRIMARY KEY,
 club_id INT NOT NULL,
 request_id VARCHAR(96) NULL,
 revoked_at DATETIME(3),
 revoked_by INT,
 revoke_reason VARCHAR(300),
 UNIQUE (club_id, request_id),
 FOREIGN KEY(penalty_id) REFERENCES club_penalties(id) ON DELETE CASCADE,
 FOREIGN KEY(club_id) REFERENCES clubs(id) ON DELETE CASCADE,
 FOREIGN KEY(revoked_by) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS event_host_history (
 event_id INT PRIMARY KEY, name VARCHAR(255) NOT NULL, province VARCHAR(64) NOT NULL, city VARCHAR(64) NOT NULL, district VARCHAR(64) NOT NULL,
 FOREIGN KEY(event_id) REFERENCES events(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
INSERT IGNORE INTO event_host_history (event_id,name,province,city,district)
 SELECT e.id,c.name,c.province,c.city,c.district FROM events e JOIN clubs c ON c.id=e.club_id;
CREATE TABLE IF NOT EXISTS club_closures (
 club_id INT PRIMARY KEY, closed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), reason VARCHAR(300) NOT NULL,
 FOREIGN KEY(club_id) REFERENCES clubs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
