-- MySQL 8.0.16+ schema for a fresh database. Application connections use UTC.
-- All statements can be retried after a partial or completed initialization.
CREATE TABLE IF NOT EXISTS seasons (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  starts_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NOT NULL,
  best_n INT NOT NULL DEFAULT 8,
  is_active BOOLEAN NOT NULL DEFAULT FALSE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS clubs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  org_type VARCHAR(16) NOT NULL DEFAULT 'club' CHECK (org_type IN ('venue','club','partner')),
  province VARCHAR(64) NOT NULL DEFAULT '江苏省',
  city VARCHAR(64) NOT NULL DEFAULT '徐州市',
  district VARCHAR(64) NOT NULL DEFAULT '睢宁县',
  address TEXT,
  table_count INT NOT NULL DEFAULT 0,
  team_elo INT NOT NULL DEFAULT 1500,
  base_star INT NOT NULL DEFAULT 1 CHECK (base_star BETWEEN 1 AND 5),
  star_level INT NOT NULL DEFAULT 1 CHECK (star_level BETWEEN 1 AND 5),
  penalty_points INT NOT NULL DEFAULT 0,
  star_deduction INT NOT NULL DEFAULT 0,
  suspended_until DATETIME(3),
  verified BOOLEAN NOT NULL DEFAULT TRUE,
  owner_id INT,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY club_area_name(name,province,city,district),
  INDEX clubs_owner_idx (owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS players (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(254) UNIQUE,
  nickname VARCHAR(128) NOT NULL,
  nickname_reviewed_hash CHAR(64),
  password_hash VARCHAR(255),
  wechat_openid VARCHAR(128) UNIQUE,
  wechat_unionid VARCHAR(128),
  admin BOOLEAN NOT NULL DEFAULT FALSE,
  role VARCHAR(24) NOT NULL DEFAULT 'player' CHECK (role IN ('player','club_admin','city_partner','platform_admin')),
  rating INT NOT NULL DEFAULT 1100,
  rd INT NOT NULL DEFAULT 220,
  peak_rating_12m INT NOT NULL DEFAULT 1100,
  rating_floor INT NOT NULL DEFAULT 400,
  gender CHAR(1) NOT NULL DEFAULT 'M' CHECK (gender IN ('M','F')),
  city VARCHAR(64) NOT NULL DEFAULT '徐州市',
  club_id INT,
  club_bound_at DATETIME(3),
  last_match_at DATETIME(3),
  review_status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (review_status IN ('incomplete','pending','approved','rejected')),
  real_name VARCHAR(128),
  phone VARCHAR(32),
  initial_rating INT NOT NULL DEFAULT 1100,
  review_reason TEXT,
  reviewed_by INT,
  reviewed_at DATETIME(3),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (club_id) REFERENCES clubs(id),
  FOREIGN KEY (reviewed_by) REFERENCES players(id),
  INDEX players_phone_idx (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  player_id INT NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS events (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  venue VARCHAR(255) NOT NULL,
  starts_at DATETIME(3) NOT NULL,
  deadline DATETIME(3) NOT NULL,
  capacity INT NOT NULL CHECK (capacity >= 2),
  division VARCHAR(128) NOT NULL DEFAULT '精英公开组 Open',
  tier CHAR(2) NOT NULL DEFAULT 'T1' CHECK (tier IN ('T0','T1','T2','T3','T4','T5')),
  format VARCHAR(16) NOT NULL DEFAULT 'singles' CHECK (format IN ('singles','team')),
  best_of INT NOT NULL DEFAULT 3 CHECK (best_of IN (3,5)),
  season_id INT,
  club_id INT,
  city VARCHAR(64) NOT NULL DEFAULT '徐州市',
  fee_yuan INT NOT NULL DEFAULT 0 CHECK (fee_yuan >= 0),
  insurance_yuan INT NOT NULL DEFAULT 0 CHECK (insurance_yuan >= 0),
  reward_type VARCHAR(24) NOT NULL DEFAULT 'supplies' CHECK (reward_type IN ('honor','supplies','tickets','sponsored_cash')),
  sponsor_name VARCHAR(255),
  cash_pool_yuan INT NOT NULL DEFAULT 0 CHECK (cash_pool_yuan >= 0),
  team_rating_cap INT,
  FOREIGN KEY (season_id) REFERENCES seasons(id),
  FOREIGN KEY (club_id) REFERENCES clubs(id),
  CHECK (deadline <= starts_at),
  INDEX events_starts_idx (starts_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS registrations (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  club_id INT,
  insurance_agreed BOOLEAN NOT NULL DEFAULT FALSE,
  waiver_agreed BOOLEAN NOT NULL DEFAULT FALSE,
  entry_rating INT NOT NULL DEFAULT 1100,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id, player_id),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
  FOREIGN KEY (club_id) REFERENCES clubs(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS team_matches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  event_id INT NOT NULL,
  club_a_id INT NOT NULL,
  club_b_id INT NOT NULL,
  total_rubbers INT NOT NULL DEFAULT 3 CHECK (total_rubbers IN (3,5)),
  club_a_wins INT NOT NULL DEFAULT 0,
  club_b_wins INT NOT NULL DEFAULT 0,
  winner_club_id INT,
  club_a_elo_before INT,
  club_a_elo_after INT,
  club_b_elo_before INT,
  club_b_elo_after INT,
  status VARCHAR(16) NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','confirmed')),
  confirmed_at DATETIME(3),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (club_a_id) REFERENCES clubs(id),
  FOREIGN KEY (club_b_id) REFERENCES clubs(id),
  FOREIGN KEY (winner_club_id) REFERENCES clubs(id),
  CHECK (club_a_id <> club_b_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS matches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  event_id INT,
  team_match_id INT,
  rubber_no INT,
  a INT NOT NULL,
  b INT NOT NULL,
  starts_at DATETIME(3) NOT NULL,
  venue VARCHAR(255) NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('invited','scheduled','reported','disputed','confirmed','void')),
  games JSON,
  reporter INT,
  dispute TEXT,
  confirmed_order BIGINT UNIQUE,
  confirmed_at DATETIME(3),
  FOREIGN KEY (event_id) REFERENCES events(id),
  FOREIGN KEY (team_match_id) REFERENCES team_matches(id) ON DELETE SET NULL,
  FOREIGN KEY (a) REFERENCES players(id),
  FOREIGN KEY (b) REFERENCES players(id),
  FOREIGN KEY (reporter) REFERENCES players(id),
  CHECK (a <> b),
  CHECK ((confirmed_order IS NOT NULL) = (status = 'confirmed')),
  INDEX matches_opponents_idx (a, b, confirmed_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Confirmations and corrections lock this singleton for the entire scoring transaction.
CREATE TABLE IF NOT EXISTS rating_state (
  id TINYINT PRIMARY KEY,
  confirmation_order BIGINT NOT NULL DEFAULT 0,
  CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS rating_ledger (
  match_id INT NOT NULL,
  player_id INT NOT NULL,
  before_rating INT NOT NULL,
  after_rating INT NOT NULL,
  before_rd INT NOT NULL DEFAULT 220,
  after_rd INT NOT NULL DEFAULT 200,
  qr_weight DECIMAL(5,2) NOT NULL DEFAULT 1.00,
  repeat_factor DECIMAL(5,2) NOT NULL DEFAULT 1.00,
  PRIMARY KEY (match_id, player_id),
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS qp_awards (
  id INT AUTO_INCREMENT PRIMARY KEY,
  season_id INT NOT NULL,
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  track VARCHAR(128) NOT NULL,
  placement VARCHAR(24) NOT NULL CHECK (placement IN ('champion','runner_up','semifinal','quarterfinal','top16','participant')),
  points INT NOT NULL CHECK (points >= 0),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE (event_id, player_id),
  FOREIGN KEY (season_id) REFERENCES seasons(id) ON DELETE CASCADE,
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS corrections (
  id INT AUTO_INCREMENT PRIMARY KEY,
  match_id INT NOT NULL,
  admin_id INT NOT NULL,
  old_games JSON NOT NULL,
  new_games JSON NOT NULL,
  reason TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (match_id) REFERENCES matches(id),
  FOREIGN KEY (admin_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS club_penalties (
  id INT AUTO_INCREMENT PRIMARY KEY,
  club_id INT NOT NULL,
  admin_id INT NOT NULL,
  reason TEXT NOT NULL,
  penalty_points INT NOT NULL DEFAULT 50,
  star_deduction INT NOT NULL DEFAULT 1,
  suspend_days INT NOT NULL DEFAULT 30,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (club_id) REFERENCES clubs(id) ON DELETE CASCADE,
  FOREIGN KEY (admin_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

INSERT INTO rating_state (id, confirmation_order)
SELECT 1, COALESCE(MAX(confirmed_order), 0) FROM matches
ON DUPLICATE KEY UPDATE confirmation_order = rating_state.confirmation_order;

-- Season boundaries are China Standard Time, stored in UTC like event times.
-- Correct only the original seed. Never move historical awards between seasons.
UPDATE seasons SET starts_at='2025-12-31 16:00:00', ends_at='2026-12-31 15:59:59.999', name='2026 全国赛季'
WHERE code='2026-S1' AND name='2026 春夏全国赛季'
  AND starts_at='2026-01-01 00:00:00' AND ends_at='2026-12-31 23:59:59';

INSERT INTO seasons (code, name, starts_at, ends_at, best_n, is_active)
SELECT '2026-S1', '2026 全国赛季', '2025-12-31 16:00:00', '2026-12-31 15:59:59.999', 8, TRUE
FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM seasons WHERE code = '2026-S1');

INSERT INTO seasons (code, name, starts_at, ends_at, best_n, is_active)
SELECT '2027-S1', '2027 全国赛季', '2026-12-31 16:00:00', '2027-12-31 15:59:59.999', 8, FALSE
FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM seasons WHERE code = '2027-S1');

INSERT INTO clubs (name, org_type, province, city, district, address, table_count, team_elo, base_star, star_level, verified)
SELECT '广盛家具城 · 卡派球台旗舰馆', 'venue', '江苏省', '徐州市', '睢宁县', '广盛家具城乒乓球中心', 12, 1500, 3, 3, TRUE
FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM clubs);

CREATE TABLE IF NOT EXISTS club_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  applicant_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL CHECK (kind IN ('create','join')),
  club_id INT,
  name VARCHAR(255) NOT NULL,
  details JSON,
  status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  reason VARCHAR(300),
  reviewer_id INT,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_at DATETIME(3),
  FOREIGN KEY (applicant_id) REFERENCES players(id),
  FOREIGN KEY (club_id) REFERENCES clubs(id),
  FOREIGN KEY (reviewer_id) REFERENCES players(id),
  INDEX requests_applicant (applicant_id, status, kind),
  INDEX requests_queue (status, club_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS club_admins (
  club_id INT NOT NULL,
  player_id INT NOT NULL,
  granted_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (club_id,player_id),
  FOREIGN KEY (club_id) REFERENCES clubs(id),
  FOREIGN KEY (player_id) REFERENCES players(id),
  FOREIGN KEY (granted_by) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS live_sessions (
  event_id INT PRIMARY KEY,
  table_count INT NOT NULL DEFAULT 1 CHECK (table_count > 0),
  opened_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME(3),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS live_queue (
  ticket INT AUTO_INCREMENT PRIMARY KEY,
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  UNIQUE KEY live_player (event_id, player_id),
  FOREIGN KEY (event_id, player_id) REFERENCES registrations(event_id, player_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS live_tables (
  match_id INT PRIMARY KEY,
  table_no INT NOT NULL,
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE
) ENGINE=InnoDB;
