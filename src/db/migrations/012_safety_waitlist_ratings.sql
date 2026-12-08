-- Trip Partner safety, sold-out waitlist and partner ratings.
--   partner_reports : a traveller reports another (optionally blocking them); staff resolve it, may end the match.
--   partner_blocks  : who blocked whom — the two never see each other in a pool and cannot send requests.
--   waitlist        : people waiting for a seat on a sold-out departure; told by email / WhatsApp when one frees up.
--   partner_ratings : after the trip, each partner rates the other (1–5); the average shows on the profile.
CREATE TABLE IF NOT EXISTS partner_reports (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL DEFAULT '',
  match_id VARCHAR(32) NOT NULL DEFAULT '',
  from_customer VARCHAR(32) NOT NULL,
  about_customer VARCHAR(32) NOT NULL,
  reason VARCHAR(40) NOT NULL DEFAULT '',
  note VARCHAR(600) NOT NULL DEFAULT '',
  blocked TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'Open',
  resolution VARCHAR(600) NOT NULL DEFAULT '',
  resolved_by VARCHAR(120) NOT NULL DEFAULT '',
  resolved_at DATETIME(3) NULL,
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY ix_preports_status (status),
  KEY ix_preports_about (about_customer)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS partner_blocks (
  customer_id VARCHAR(32) NOT NULL,
  blocked_id VARCHAR(32) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (customer_id, blocked_id),
  KEY ix_pblocks_blocked (blocked_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS waitlist (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  phone VARCHAR(20) NOT NULL DEFAULT '',
  email VARCHAR(160) NOT NULL DEFAULT '',
  seats TINYINT UNSIGNED NOT NULL DEFAULT 1,
  customer_id VARCHAR(32) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'Waiting',
  notified_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  KEY ix_waitlist_dep (departure_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS partner_ratings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  match_id VARCHAR(32) NOT NULL,
  departure_id VARCHAR(32) NOT NULL DEFAULT '',
  from_customer VARCHAR(32) NOT NULL,
  to_customer VARCHAR(32) NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  note VARCHAR(400) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_pratings (match_id, from_customer),
  KEY ix_pratings_to (to_customer)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
