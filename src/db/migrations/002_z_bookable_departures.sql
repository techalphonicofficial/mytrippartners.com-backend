-- Named 002_z so a fresh install runs it before 003/004: those seed data through the current
-- content/collection definitions, which already use these columns. Existing databases run it once on the next start.
-- Bookable departures (Phase 1 of the Trip Partner plan).
-- A departure becomes a trip a customer books: start + end date, per-person price for each sharing type,
-- a booking cut-off and a Trip Partner switch. Seats taken are counted from linked bookings, so `booked`
-- now means seats sold outside the website (phone, walk-in, agents).

ALTER TABLE departures
  ADD COLUMN end_date DATE NULL AFTER departure_date,
  ADD COLUMN price_double INT UNSIGNED NULL,
  ADD COLUMN price_solo INT UNSIGNED NULL,
  ADD COLUMN price_triple INT UNSIGNED NULL,
  ADD COLUMN price_quad INT UNSIGNED NULL,
  ADD COLUMN booking_cutoff DATE NULL,
  ADD COLUMN partner_mode VARCHAR(8) NOT NULL DEFAULT 'inherit';

-- end date = start + the package's nights
UPDATE departures d JOIN packages p ON p.id = d.package_id
  SET d.end_date = DATE_ADD(d.departure_date, INTERVAL p.nights DAY)
  WHERE d.departure_date IS NOT NULL AND d.end_date IS NULL;

-- status is now set by staff only (Open / Closed / Cancelled); "Filling fast" and "Sold out" are worked out from the seats
UPDATE departures SET status = 'Open' WHERE status = 'Filling fast';
UPDATE departures SET status = 'Closed' WHERE status = 'Sold out';

ALTER TABLE packages
  ADD COLUMN partner_allowed TINYINT(1) NOT NULL DEFAULT 0;

ALTER TABLE bookings
  ADD COLUMN departure_id VARCHAR(32) NOT NULL DEFAULT '' AFTER package_title,
  ADD COLUMN sharing VARCHAR(10) NOT NULL DEFAULT '' AFTER hotel,
  ADD COLUMN hold_until BIGINT NULL,
  ADD KEY ix_bookings_departure (departure_id);
