/* Bookable departures (Phase 1 of the Trip Partner plan).
   A departure becomes a trip a customer books: start + end date, per-person price for each sharing type,
   a booking cut-off and a Trip Partner switch. Seats taken are counted from linked bookings, so `booked`
   now means seats sold outside the website (phone, walk-in, agents).

   Named 002_z so a fresh install runs it before 003/004: those seed data through the current
   content/collection definitions, which already use these columns. Existing databases run it once on the next start.
   Idempotent (adds only what is missing): a development database already received these columns from an
   earlier copy of this migration saved under another name. */
module.exports = async conn => {
  const [[{ db }]] = await conn.query('SELECT DATABASE() AS db');
  const hasCol = async (t, c) => (await conn.query('SELECT 1 FROM information_schema.columns WHERE table_schema=? AND table_name=? AND column_name=?', [db, t, c]))[0].length > 0;
  const hasKey = async (t, k) => (await conn.query('SELECT 1 FROM information_schema.statistics WHERE table_schema=? AND table_name=? AND index_name=?', [db, t, k]))[0].length > 0;
  const addCols = async (t, cols) => {
    const missing = []; for (const [c, def] of cols) if (!(await hasCol(t, c))) missing.push(`ADD COLUMN \`${c}\` ${def}`);
    if (missing.length) await conn.query(`ALTER TABLE \`${t}\` ${missing.join(', ')}`);
  };

  await addCols('departures', [
    ['end_date', 'DATE NULL AFTER departure_date'],
    ['price_double', 'INT UNSIGNED NULL'], ['price_solo', 'INT UNSIGNED NULL'], ['price_triple', 'INT UNSIGNED NULL'], ['price_quad', 'INT UNSIGNED NULL'],
    ['booking_cutoff', 'DATE NULL'],
    ['partner_mode', "VARCHAR(8) NOT NULL DEFAULT 'inherit'"],
  ]);
  /* end date = start + the package's nights */
  await conn.query(`UPDATE departures d JOIN packages p ON p.id = d.package_id
    SET d.end_date = DATE_ADD(d.departure_date, INTERVAL p.nights DAY) WHERE d.departure_date IS NOT NULL AND d.end_date IS NULL`);
  /* status is now set by staff only (Open / Closed / Cancelled); Filling fast and Sold out are worked out from the seats */
  await conn.query("UPDATE departures SET status = 'Open' WHERE status = 'Filling fast'");
  await conn.query("UPDATE departures SET status = 'Closed' WHERE status = 'Sold out'");

  await addCols('packages', [['partner_allowed', 'TINYINT(1) NOT NULL DEFAULT 0']]);

  await addCols('bookings', [
    ['departure_id', "VARCHAR(32) NOT NULL DEFAULT '' AFTER package_title"],
    ['sharing', "VARCHAR(10) NOT NULL DEFAULT '' AFTER hotel"],
    ['hold_until', 'BIGINT NULL'],
  ]);
  if (!(await hasKey('bookings', 'ix_bookings_departure'))) await conn.query('ALTER TABLE bookings ADD KEY ix_bookings_departure (departure_id)');
};
