CREATE TABLE IF NOT EXISTS identity_links (
  placeholder_id INT PRIMARY KEY,
  player_id INT NOT NULL UNIQUE,
  linked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (placeholder_id) REFERENCES players(id),
  FOREIGN KEY (player_id) REFERENCES players(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS identity_rate (
  key_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  since_at DATETIME(3) NOT NULL,
  attempts INT UNSIGNED NOT NULL,
  INDEX(since_at)
) ENGINE=InnoDB;
