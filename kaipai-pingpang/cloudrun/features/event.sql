CREATE TABLE IF NOT EXISTS event_details (
  event_id INT PRIMARY KEY,
  original_start DATETIME(3) NOT NULL,
  poster TEXT,
  change_reason VARCHAR(160),
  changed_at DATETIME(3),
  revision INT NOT NULL DEFAULT 0,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS event_reconfirm (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  confirm_until DATETIME(3) NOT NULL,
  reminded BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(event_id,player_id),
  INDEX due(confirm_until),
  FOREIGN KEY(event_id,player_id) REFERENCES registrations(event_id,player_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_change_exits (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  PRIMARY KEY(event_id,player_id),
  FOREIGN KEY(event_id,player_id) REFERENCES registrations(event_id,player_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_payments (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  status VARCHAR(16) NOT NULL,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY(event_id,player_id),
  FOREIGN KEY(event_id) REFERENCES events(id),
  FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_access (
  event_id INT PRIMARY KEY,
  scope VARCHAR(12) NOT NULL,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_invites (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  PRIMARY KEY(event_id,player_id),
  FOREIGN KEY(event_id) REFERENCES event_access(event_id) ON DELETE CASCADE,
  FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  due_yuan INT NOT NULL,
  amount_yuan INT NOT NULL,
  status VARCHAR(16) NOT NULL,
  actor INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX (event_id,player_id,id),
  FOREIGN KEY(event_id) REFERENCES events(id),
  FOREIGN KEY(player_id) REFERENCES players(id),
  FOREIGN KEY(actor) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_publications (
  actor INT NOT NULL,
  request_key VARCHAR(72) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fingerprint CHAR(64) CHARACTER SET ascii NOT NULL,
  event_id INT,
  PRIMARY KEY(actor,request_key),
  FOREIGN KEY(event_id) REFERENCES events(id),
  FOREIGN KEY(actor) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_duty (
  event_id INT NOT NULL,
  duty VARCHAR(12) NOT NULL,
  player_id INT NOT NULL,
  PRIMARY KEY(event_id,duty),
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_roll (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  clerk INT NOT NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY(event_id,player_id),
  FOREIGN KEY(event_id,player_id) REFERENCES registrations(event_id,player_id) ON DELETE CASCADE,
  FOREIGN KEY(clerk) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_wait_rules (
  event_id INT PRIMARY KEY,
  offer_minutes INT NOT NULL,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS event_waitlist (
  seq BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  offer_until DATETIME(3),
  UNIQUE(event_id,player_id),
  INDEX wait_deadline(offer_until),
  INDEX wait_order(event_id,seq),
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB;
