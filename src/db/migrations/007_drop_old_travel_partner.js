/* The old Travel Partner feature (browse profiles, partner requests, joint-booking proposals, sample profiles and
   its FAQs) was replaced by Trip Partner (006_trip_partner.sql). Its uploaded photos / ID documents and its tables
   are removed here. Trip Partner keeps its own tables and its files (folders named after partner_profiles ids). */
const fs = require('fs');
const path = require('path');
const config = require('../../config');

const exists = async (conn, t) => {
  const [[r]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]);
  return r.n > 0;
};

module.exports = async conn => {
  /* uploaded files of old profiles: DATA_DIR/uploads/partners/<old partner id>/ */
  if (await exists(conn, 'partners')) {
    const [old] = await conn.query('SELECT id FROM partners');
    const [now] = await conn.query('SELECT id FROM partner_profiles');
    const keep = new Set(now.map(r => r.id)), root = path.join(config.dataDir, 'uploads', 'partners');
    for (const { id } of old) {
      if (keep.has(id) || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
      fs.rmSync(path.join(root, id), { recursive: true, force: true });
    }
  }
  /* children first (foreign keys to partners) */
  for (const t of ['partner_styles', 'partner_documents', 'partners', 'partner_requests', 'proposals', 'sample_partners', 'faqs']) {
    await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
  }
};
