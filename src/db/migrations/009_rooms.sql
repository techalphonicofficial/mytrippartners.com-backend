-- Trip operations: room allotment per departure (OpsService).
-- A room holds travellers ("seats"): members = [{ b: booking id, i: traveller index in that booking }].
-- status: Approved (in the allotment) / Proposed (a captain's proposal waiting for the admin) / Rejected.
-- Check-in, traveller details and the group's room split live on the booking (its `extra` JSON).
CREATE TABLE IF NOT EXISTS rooms (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  departure_id VARCHAR(32) NOT NULL,
  room_type VARCHAR(8) NOT NULL DEFAULT 'double',
  label VARCHAR(60) NOT NULL DEFAULT '',
  members JSON NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'Approved',
  proposed_by VARCHAR(120) NOT NULL DEFAULT '',
  note VARCHAR(300) NOT NULL DEFAULT '',
  extra JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY ix_rooms_departure (departure_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
