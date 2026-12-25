import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, column: string): boolean {
  const columns = db.prepare('PRAGMA table_info(users)').all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const userRolesMigration: Migration = {
  version: 3,
  name: 'user_roles_and_authentication',
  up(db): void {
    if (!hasColumn(db, 'app_role')) {
      db.exec(`
        ALTER TABLE users
        ADD COLUMN app_role TEXT NOT NULL DEFAULT 'cashier'
        CHECK (app_role IN ('admin', 'manager', 'cashier'))
      `)
    }

    // Preserve every existing account and map legacy roles conservatively.
    db.exec(`
      UPDATE users
      SET app_role = CASE WHEN role = 'admin' THEN 'admin' ELSE 'cashier' END;

      CREATE INDEX IF NOT EXISTS idx_users_app_role_active
        ON users(app_role, is_active);
    `)
  }
}
