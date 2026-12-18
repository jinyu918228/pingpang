CREATE TABLE IF NOT EXISTS player_privacy (
 player_id INT PRIMARY KEY, policy VARCHAR(16), age_band ENUM('adult','teen'),
 guardian INT, challenge CHAR(64) UNIQUE, expires_at DATETIME(3),
 published BOOLEAN NOT NULL DEFAULT FALSE, closed_at DATETIME(3),
 FOREIGN KEY(player_id) REFERENCES players(id), INDEX(guardian)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS content_checks (
 id INT AUTO_INCREMENT PRIMARY KEY, player_id INT NOT NULL, fingerprint CHAR(64) NOT NULL,
 scope VARCHAR(120) NOT NULL, sample MEDIUMTEXT, decision ENUM('pending','allow','deny') NOT NULL DEFAULT 'pending',
 reviewer INT, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE(player_id,fingerprint), INDEX(decision,id), INDEX(created_at),
 FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS event_identity_key (
  id TINYINT PRIMARY KEY CHECK (id=1),
  secret BINARY(32) NOT NULL
) ENGINE=InnoDB;
