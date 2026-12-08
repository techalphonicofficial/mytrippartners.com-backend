/* =====================================================================
   TripPartner backend — website (server-rendered from MySQL) + dashboard + API
   Node.js 22.13+ · Express 4 · MySQL / MariaDB (mysql2)

   src/
     config/        environment configuration
     db/            connection pool, transactions, versioned migrations, seed data
     repositories/  data access (relational tables ↔ records / DTOs)
     content/       website content model: type registry, validation, website mapping
     services/      business rules (bookings, payments, partners, content, SEO, rendering, auth)
     controllers/   HTTP handlers (thin)
     routes/        URL table
     middleware/    security headers, CORS, rate limits, auth, errors
     render/        server-side rendering of the website's own page code

   Run:  npm install && npm start      (http://localhost:8080 · dashboard /admin)
   ===================================================================== */
const config = require('./src/config');
const db = require('./src/db/pool');
const { migrate } = require('./src/db/migrator');
const BootstrapService = require('./src/services/BootstrapService');
const { createApp } = require('./src/app');
const logger = require('./src/utils/logger');
const NotifyService = require('./src/services/NotifyService');
const CustomerService = require('./src/services/CustomerService');

/* connect → migrate → first-run setup; resolves when the app can serve requests */
async function init() {
  await db.connect();
  await migrate();
  await BootstrapService.run();
  await require('./src/services/IntegrationService').load(); /* Razorpay / SMTP / WhatsApp keys set in the dashboard */
}

const app = createApp();
const ready = init();
const close = () => db.close();

if (require.main === module) {
  ready.then(async () => {
    /* outbox delivery + clean-up of expired customer sessions and old login codes */
    NotifyService.startWorker();
    setInterval(() => CustomerService.purgeExpired().catch(e => logger.warn('purge failed', { error: e.message })), 3600e3).unref();
    /* Trip Partner: pending requests expire after the request cut-off */
    const TripPartner = require('./src/services/TripPartnerService');
    setInterval(() => TripPartner.expireDue().catch(e => logger.warn('partner expiry failed', { error: e.message })), 3600e3).unref();
    /* balance timeline: pay links, reminders, pay-for-both fallback, auto-cancel after the due day */
    const Payments = require('./src/services/PaymentService');
    setTimeout(() => Payments.runTimeline().catch(e => logger.warn('balance timeline failed', { error: e.message })), 60e3).unref();
    setInterval(() => Payments.runTimeline().catch(e => logger.warn('balance timeline failed', { error: e.message })), 3600e3).unref();
    if (require('./src/services/IntegrationService').testMode()) logger.warn('TEST MODE: emails, WhatsApp and login codes are kept in the outbox, nothing is sent (Admin → Payment & email setup)');
    const server = app.listen(config.port, () => logger.info(`TripPartner on http://localhost:${config.port}  (dashboard: /admin)  MySQL: ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`));
    const shutdown = () => { logger.info('shutting down'); server.close(() => close().finally(() => process.exit(0))); setTimeout(() => process.exit(1), 10e3).unref(); };
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  }).catch(e => { logger.error('startup failed: ' + e.message); process.exit(1); });
}

module.exports = { app, ready, close };
