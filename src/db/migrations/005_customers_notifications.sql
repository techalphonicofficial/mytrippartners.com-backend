-- Phase 2 of the Trip Partner plan: customer accounts (OTP login) and the notifications outbox.

-- Customers sign in with a one-time code sent to their mobile number or email; the verified number / email
-- is their identity. Bookings and enquiries are linked by the same mobile number or email.
CREATE TABLE IF NOT EXISTS customers (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  name VARCHAR(80) NOT NULL DEFAULT '',
  phone VARCHAR(20) NOT NULL DEFAULT '',
  phone_digits VARCHAR(10) NULL,
  email VARCHAR(160) NOT NULL DEFAULT '',
  email_lc VARCHAR(160) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  logins INT UNSIGNED NOT NULL DEFAULT 0,
  last_login_at VARCHAR(30) NULL,
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY ux_customers_phone (phone_digits),
  UNIQUE KEY ux_customers_email (email_lc),
  KEY ix_customers_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One-time login codes (only a hash is stored). target = 10-digit mobile number or lower-case email.
CREATE TABLE IF NOT EXISTS customer_otps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  target VARCHAR(160) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  used TINYINT(1) NOT NULL DEFAULT 0,
  ip VARCHAR(45) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  KEY ix_otps_target (target, created_at),
  KEY ix_otps_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_sessions (
  token CHAR(64) NOT NULL PRIMARY KEY,
  customer_id VARCHAR(32) NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL,
  KEY ix_csessions_customer (customer_id),
  KEY ix_csessions_expires (expires_at),
  CONSTRAINT fk_csessions_customer FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every message the system sends (email, WhatsApp, SMS), kept with its delivery status:
--   Queued (waiting / retrying) · Sending · Sent · Failed (gave up after retries)
--   Skipped (channel not set up or turned off) · Test (test mode: captured here, not sent)
-- batch_key groups messages that are sent together as one (e.g. chat messages within a few minutes).
CREATE TABLE IF NOT EXISTS notifications (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  channel VARCHAR(10) NOT NULL DEFAULT 'email',
  to_addr VARCHAR(160) NOT NULL DEFAULT '',
  kind VARCHAR(40) NOT NULL DEFAULT '',
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NULL,
  ref VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'Queued',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_error VARCHAR(300) NOT NULL DEFAULT '',
  next_try_at BIGINT NOT NULL DEFAULT 0,
  sent_at VARCHAR(30) NULL,
  batch_key VARCHAR(120) NULL,
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY ix_notifications_due (status, next_try_at),
  KEY ix_notifications_created (created_at),
  KEY ix_notifications_batch (batch_key),
  KEY ix_notifications_ref (ref)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
