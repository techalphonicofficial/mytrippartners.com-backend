-- Provider keys set from the dashboard (Admin → Payment & email setup): Razorpay, SMTP email, WhatsApp, test mode.
-- One row ('main'). Secret values are stored encrypted (see IntegrationService); never readable through the API.
CREATE TABLE IF NOT EXISTS integrations (
  id VARCHAR(32) NOT NULL PRIMARY KEY,
  data JSON NOT NULL,
  updated_by VARCHAR(120) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
