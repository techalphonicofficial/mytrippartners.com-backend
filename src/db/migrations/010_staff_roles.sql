-- New staff roles (PRD 2): Trip Manager (packages assigned to them) and Trip Captain (their own trips only).
ALTER TABLE staff MODIFY role ENUM('admin','sales','ops','manager','captain') NOT NULL DEFAULT 'sales';
