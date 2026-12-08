/* Central configuration — every environment variable is read here and nowhere else. */
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const env = process.env;
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

const config = Object.freeze({
  env: env.NODE_ENV || 'development',
  port: +env.PORT || 8080,
  trustProxy: env.TRUST_PROXY || 'loopback',
  rootDir: ROOT,
  dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
  backupDir: path.resolve(ROOT, env.BACKUP_DIR || 'backups'),
  /* photos the content editor can pick from (the website's public images) */
  imagesDir: path.resolve(ROOT, env.IMAGES_DIR || '../client/public/img'),
  adminDir: path.join(ROOT, 'admin'),
  origins: list(env.SITE_ORIGIN || 'https://www.trippartner.com,https://trippartner.com,http://localhost:8765'),
  admin: { email: (env.ADMIN_EMAIL || 'admin@trippartner.com').toLowerCase(), password: env.ADMIN_PASSWORD || '' },
  session: { ttlMs: 12 * 3600e3, cookie: 'tp_admin' },
  db: {
    host: env.MYSQL_HOST || '127.0.0.1',
    port: +env.MYSQL_PORT || 3306,
    user: env.MYSQL_USER || 'root',
    password: env.MYSQL_PASSWORD || '',
    database: env.MYSQL_DATABASE || 'trippartner',
    connectionLimit: +env.MYSQL_POOL || 10,
  },
  render: { cacheMax: +env.RENDER_CACHE_MAX || 2000 },
  /* PAYMENT_MODE=test: nothing leaves the server — emails, WhatsApp messages and login codes are kept in the
     dashboard's Notifications outbox (and the login code is shown on screen) so the whole flow can be tried
     before the providers are connected. Only ever set from the server environment, never from the dashboard. */
  testMode: String(env.PAYMENT_MODE || '').toLowerCase() === 'test',
  /* public website address, used in links inside emails / messages */
  siteUrl: (env.SITE_URL || env.NEXT_URL || 'https://www.trippartner.com').replace(/\/$/, ''),
  /* website customers (OTP login) */
  customer: { ttlMs: 30 * 864e5, cookie: 'tp_user' },
  /* email: sent through SMTP when SMTP_HOST is set (needs `npm i nodemailer`); otherwise every email is "Skipped" */
  smtp: {
    host: env.SMTP_HOST || '', port: +env.SMTP_PORT || 587, secure: env.SMTP_SECURE === '1' || +env.SMTP_PORT === 465,
    user: env.SMTP_USER || '', pass: env.SMTP_PASS || '', from: env.SMTP_FROM || env.SMTP_USER || '',
  },
  /* WhatsApp Cloud API (Meta): needs both values, and WhatsApp turned on in the dashboard settings */
  whatsapp: { token: env.WHATSAPP_TOKEN || '', phoneId: env.WHATSAPP_PHONE_ID || '', api: (env.WHATSAPP_API || 'https://graph.facebook.com/v21.0').replace(/\/$/, '') },
  /* Razorpay: used when both keys are set and PAYMENT_MODE is not "test". Otherwise payments run in test mode:
     the website shows "Test payment — Success / Fail" instead of the Razorpay checkout and no money moves. */
  razorpay: { keyId: env.RAZORPAY_KEY_ID || '', keySecret: env.RAZORPAY_KEY_SECRET || '', webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '', api: (env.RAZORPAY_API || 'https://api.razorpay.com/v1').replace(/\/$/, '') },
  /* Next.js website (client/): told to refresh its cached content whenever content changes */
  next: { url: (env.NEXT_URL || '').replace(/\/$/, ''), revalidateSecret: env.REVALIDATE_SECRET || '' },
});

module.exports = config;
