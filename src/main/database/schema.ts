import type Database from 'better-sqlite3'

export function initializeDatabase(db: Database.Database): void {
  db.exec(`
    -- Ethiopian calendar business days
    CREATE TABLE IF NOT EXISTS business_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ethiopian_year INTEGER NOT NULL,
      ethiopian_month INTEGER NOT NULL
        CHECK (ethiopian_month BETWEEN 1 AND 13),
      ethiopian_day INTEGER NOT NULL,
      gregorian_date TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CHECK (
        (ethiopian_month BETWEEN 1 AND 12
          AND ethiopian_day BETWEEN 1 AND 30)
        OR
        (ethiopian_month = 13
          AND ethiopian_day BETWEEN 1 AND 6)
      ),

      UNIQUE (ethiopian_year, ethiopian_month, ethiopian_day)
    );

    -- Movie center income entries
    CREATE TABLE IF NOT EXISTS daily_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_day_id INTEGER NOT NULL,
      entry_order INTEGER NOT NULL,
      category TEXT NOT NULL CHECK (
        category IN (
          'series_movies',
          'amharic_movie',
          'hind_eng_movies',
          'copy',
          'print',
          'scan_music',
          'repair',
          'ps'
        )
      ),
      unit REAL NOT NULL DEFAULT 0,
      price REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (business_day_id)
        REFERENCES business_days(id)
        ON DELETE RESTRICT,

      UNIQUE (business_day_id, entry_order, category)
    );

    -- Daily expenses
    CREATE TABLE IF NOT EXISTS daily_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_day_id INTEGER NOT NULL,
      entry_order INTEGER NOT NULL,
      used_for TEXT NOT NULL,
      cost REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (business_day_id)
        REFERENCES business_days(id)
        ON DELETE RESTRICT
    );

    -- Business profile information
  CREATE TABLE IF NOT EXISTS business_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    business_name TEXT NOT NULL DEFAULT 'Brother Hood Movie Center',
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    registration_number TEXT NOT NULL DEFAULT '',
    logo_path TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

INSERT OR IGNORE INTO business_profile (id)
VALUES (1);

    -- General application settings
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    INSERT OR IGNORE INTO app_settings (setting_key, setting_value)
VALUES
  ('confirm_delete', 'true'),
  ('auto_backup', 'false'),
  ('startup_page', 'Dashboard'),
  ('calendar_system', 'Ethiopian'),
  ('currency', 'ETB'),
  ('time_zone', 'Africa/Addis_Ababa'),
  ('date_format', 'DD/MM/YYYY');

    -- Application users
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    -- Record important application actions
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      action TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id INTEGER,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_day
      ON daily_transactions(business_day_id);

    CREATE INDEX IF NOT EXISTS idx_expenses_day
      ON daily_expenses(business_day_id);

    CREATE INDEX IF NOT EXISTS idx_audit_user
      ON audit_logs(user_id);
  `)
}
