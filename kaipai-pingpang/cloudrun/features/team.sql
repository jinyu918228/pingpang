CREATE TABLE IF NOT EXISTS team_settings (
  event_id INT PRIMARY KEY,
  minimum_players INT NOT NULL,
  per_club INT NOT NULL,
  fill_hours INT NOT NULL,
  offer_minutes INT NOT NULL,
  next_position INT NOT NULL DEFAULT 0,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_squads (
  id INT AUTO_INCREMENT PRIMARY KEY,
  event_id INT NOT NULL,
  club_id INT NOT NULL,
  leader_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'forming',
  queue_no INT,
  until_at DATETIME(3),
  UNIQUE(event_id,club_id,name),
  INDEX squad_timer (until_at),
  FOREIGN KEY(event_id) REFERENCES team_settings(event_id) ON DELETE CASCADE,
  FOREIGN KEY(club_id) REFERENCES clubs(id),
  FOREIGN KEY(leader_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_invitations (
  squad_id INT NOT NULL,
  player_id INT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  entry_rating INT,
  PRIMARY KEY(squad_id,player_id),
  FOREIGN KEY(squad_id) REFERENCES team_squads(id) ON DELETE CASCADE,
  FOREIGN KEY(player_id) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_duels (
  team_match_id INT PRIMARY KEY,
  squad_a_id INT NOT NULL,
  squad_b_id INT NOT NULL,
  CHECK (squad_a_id <> squad_b_id),
  FOREIGN KEY(team_match_id) REFERENCES team_matches(id) ON DELETE CASCADE,
  FOREIGN KEY(squad_a_id) REFERENCES team_squads(id),
  FOREIGN KEY(squad_b_id) REFERENCES team_squads(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_resumptions (
  event_id INT PRIMARY KEY,
  original_end DATETIME(3) NOT NULL,
  reopened_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  approved_by INT NOT NULL,
  FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE,
  FOREIGN KEY(approved_by) REFERENCES players(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A ruling advances a team only. No individual match result or rating ledger is created.
CREATE TABLE IF NOT EXISTS team_rulings (
  match_id INT PRIMARY KEY,
  kind VARCHAR(12) NOT NULL CHECK (kind IN ('absent','retired')),
  winner_side TINYINT NOT NULL CHECK (winner_side IN (0,1)),
  partial JSON NOT NULL,
  reason VARCHAR(150) NOT NULL,
  submitted_by INT NOT NULL,
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  judged_by INT,
  judged_at DATETIME(3),
  ruling_order BIGINT UNIQUE,
  FOREIGN KEY(match_id) REFERENCES matches(id),
  FOREIGN KEY(submitted_by) REFERENCES players(id),
  FOREIGN KEY(judged_by) REFERENCES players(id),
  CHECK ((ruling_order IS NULL) = (judged_at IS NULL)),
  CHECK ((ruling_order IS NULL) = (judged_by IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
