-- Phase 3 of the Trip Partner plan: partner profiles, the per-departure pool, requests, matches and the predefined chat.
-- (The older "Travel Partner" community keeps its own tables: partners, partner_requests, proposals.)

-- A booking made "looking for a travel partner" (solo traveller, double sharing).
ALTER TABLE bookings ADD COLUMN partner_wanted TINYINT(1) NOT NULL DEFAULT 0;

-- One partner profile per customer, reused on every trip.
-- Shown to other pool members: first name, age, gender, city, photo, bio, languages, food / smoking / drinking,
-- travel styles, preferred partner. Seen by staff only: ID document, emergency contact (full name + mobile / email come from the customer).
CREATE TABLE IF NOT EXISTS partner_profiles (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  customer_id VARCHAR(32) NOT NULL,
  first_name VARCHAR(40) NOT NULL DEFAULT '',
  full_name VARCHAR(80) NOT NULL DEFAULT '',
  age TINYINT UNSIGNED NOT NULL DEFAULT 18,
  gender VARCHAR(8) NOT NULL DEFAULT '',
  city VARCHAR(60) NOT NULL DEFAULT '',
  bio VARCHAR(400) NOT NULL DEFAULT '',
  languages JSON NULL,
  food VARCHAR(12) NOT NULL DEFAULT '',
  smoking VARCHAR(12) NOT NULL DEFAULT '',
  drinking VARCHAR(12) NOT NULL DEFAULT '',
  styles JSON NULL,
  pref_gender VARCHAR(8) NOT NULL DEFAULT 'any',
  pref_age_min TINYINT UNSIGNED NOT NULL DEFAULT 18,
  pref_age_max TINYINT UNSIGNED NOT NULL DEFAULT 99,
  photo VARCHAR(40) NOT NULL DEFAULT '',
  id_type VARCHAR(12) NOT NULL DEFAULT '',
  id_last4 VARCHAR(4) NOT NULL DEFAULT '',
  id_file VARCHAR(40) NOT NULL DEFAULT '',
  emergency_name VARCHAR(80) NOT NULL DEFAULT '',
  emergency_phone VARCHAR(20) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'Pending',
  reject_reason VARCHAR(200) NOT NULL DEFAULT '',
  consent_at VARCHAR(30) NOT NULL DEFAULT '',
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_pprofiles_customer (customer_id),
  KEY ix_pprofiles_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A booking in the partner pool of its departure. Open → Matched (final) · Left (traveller left) · Removed (staff / booking cancelled).
CREATE TABLE IF NOT EXISTS partner_pool (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  booking_id VARCHAR(32) NOT NULL,
  departure_id VARCHAR(32) NOT NULL,
  customer_id VARCHAR(32) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'Open',
  note VARCHAR(300) NOT NULL DEFAULT '',
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_pool_booking (booking_id),
  KEY ix_pool_departure (departure_id, status),
  KEY ix_pool_customer (customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Partner requests between two pool entries of the same departure.
-- Pending → Accepted · Declined · Withdrawn · Expired (other request accepted, cut-off passed, left the pool, date changed).
-- pay_mode: each = each pays their own balance; both = the sender offers to pay the receiver's balance too.
CREATE TABLE IF NOT EXISTS trip_partner_requests (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL,
  from_pool VARCHAR(32) NOT NULL,
  to_pool VARCHAR(32) NOT NULL,
  from_customer VARCHAR(32) NOT NULL,
  to_customer VARCHAR(32) NOT NULL,
  pay_mode VARCHAR(6) NOT NULL DEFAULT 'each',
  status VARCHAR(10) NOT NULL DEFAULT 'Pending',
  reason VARCHAR(200) NOT NULL DEFAULT '',
  decided_at VARCHAR(30) NULL,
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY ix_tpr_from (from_pool, status),
  KEY ix_tpr_to (to_pool, status),
  KEY ix_tpr_departure (departure_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A final pair on a departure. payer = customer who offered to pay both balances ('' = each pays their own).
CREATE TABLE IF NOT EXISTS trip_partner_matches (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL,
  pool_a VARCHAR(32) NOT NULL,
  pool_b VARCHAR(32) NOT NULL,
  customer_a VARCHAR(32) NOT NULL,
  customer_b VARCHAR(32) NOT NULL,
  request_id VARCHAR(32) NOT NULL DEFAULT '',
  pay_mode VARCHAR(6) NOT NULL DEFAULT 'each',
  payer VARCHAR(32) NOT NULL DEFAULT '',
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_match_a (pool_a),
  UNIQUE KEY ux_match_b (pool_b),
  KEY ix_match_departure (departure_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Predefined chat: travellers pick a message from the list in settings; the text is copied here as sent.
CREATE TABLE IF NOT EXISTS partner_chat (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  match_id VARCHAR(32) NOT NULL,
  from_customer VARCHAR(32) NOT NULL,
  msg_key VARCHAR(20) NOT NULL DEFAULT '',
  text VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  KEY ix_chat_match (match_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- "Notify me" on a departure nobody is open for yet: a message when the first traveller joins its pool.
CREATE TABLE IF NOT EXISTS partner_watch (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL,
  customer_id VARCHAR(32) NOT NULL,
  notified_at VARCHAR(30) NULL,
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_watch (departure_id, customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
