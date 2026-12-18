CREATE TABLE IF NOT EXISTS draw_events (
  event_id INT PRIMARY KEY,
  phase VARCHAR(12) NOT NULL,
  config JSON NOT NULL,
  seed CHAR(32) NOT NULL,
  sheet JSON,
  standings JSON,
  started_at DATETIME(3),
  ended_at DATETIME(3),
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS draw_checkins (
  event_id INT NOT NULL,
  player_id INT NOT NULL,
  checked_by INT NOT NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id, player_id),
  FOREIGN KEY (event_id, player_id) REFERENCES registrations(event_id, player_id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS draw_matches (
  match_id INT PRIMARY KEY,
  event_id INT NOT NULL,
  wave_no INT NOT NULL,
  table_no INT NOT NULL,
  stage VARCHAR(16) NOT NULL,
  withdrawn_player INT,
  reason VARCHAR(150),
  judged_by INT,
  partial JSON,
  UNIQUE (event_id, wave_no, table_no),
  FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
