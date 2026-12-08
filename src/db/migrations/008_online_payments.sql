-- Online payments (Razorpay, or the built-in test gateway) and the balance timeline.

-- balance timeline marks on a booking (ISO times): pay link sent, last reminder, why it was cancelled by the system
ALTER TABLE bookings ADD COLUMN balance_link_at VARCHAR(30) NULL;
ALTER TABLE bookings ADD COLUMN reminder_at VARCHAR(30) NULL;
ALTER TABLE bookings ADD COLUMN cancel_reason VARCHAR(200) NULL;

-- pay-for-both: when the partner was told to pay their own balance (fallback day)
ALTER TABLE trip_partner_matches ADD COLUMN fallback_at VARCHAR(30) NULL;

-- One checkout. An order can cover two bookings ("I will pay for both"): `covers` = [{ booking, amount }].
CREATE TABLE IF NOT EXISTS payment_orders (
  id VARCHAR(40) NOT NULL PRIMARY KEY,
  booking_id VARCHAR(16) NOT NULL,
  purpose VARCHAR(12) NOT NULL,
  amount INT UNSIGNED NOT NULL,
  covers JSON NOT NULL,
  customer_id VARCHAR(32) NOT NULL DEFAULT '',
  gateway VARCHAR(12) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'Created',
  payment_id VARCHAR(40) NOT NULL DEFAULT '',
  method VARCHAR(30) NOT NULL DEFAULT '',
  error VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY ix_orders_booking (booking_id, created_at),
  KEY ix_orders_status (status, created_at),
  KEY ix_orders_payment (payment_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- refunds recorded against a booking (sent through Razorpay, or recorded by staff for money returned another way)
CREATE TABLE IF NOT EXISTS booking_refunds (
  booking_id VARCHAR(16) NOT NULL,
  position SMALLINT NOT NULL,
  refunded_at VARCHAR(30) NOT NULL DEFAULT '',
  amount INT UNSIGNED NOT NULL DEFAULT 0,
  mode VARCHAR(30) NOT NULL DEFAULT '',
  reference VARCHAR(80) NOT NULL DEFAULT '',
  payment_ref VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT '',
  reason VARCHAR(300) NOT NULL DEFAULT '',
  by_name VARCHAR(120) NOT NULL DEFAULT '',
  extra JSON NULL,
  PRIMARY KEY (booking_id, position),
  CONSTRAINT fk_booking_refunds FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
