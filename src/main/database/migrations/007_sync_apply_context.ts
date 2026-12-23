import type Database from 'better-sqlite3'
import type { Migration } from './index'

const contextGuard = \`NOT EXISTS (
  SELECT 1 FROM sync_apply_context
  WHERE id = 1 AND active = 1
)\`

/**
 * Installs a transaction-scoped guard on every sync capture/tombstone trigger.
 * The trigger bodies remain unchanged; remote apply suppresses the entire
 * trigger so source UUIDs, versions, and origin metadata are preserved.
 */
function guardExistingSyncTriggers(db: Database.Database): void {
  const triggers = db.prepare(\`
    SELECT name, sql
    FROM sqlite_master
    WHERE type = 'trigger'
      AND name LIKE 'trg_sync_%'
      AND sql IS NOT NULL
    ORDER BY name
  \`).all() as Array<{ name: string; sql: string }>

  for (const trigger of triggers) {
    let guardedSql = trigger.sql
    const whenMatch = guardedSql.match(/\\n(\\s*)WHEN ([\\s\\S]*?)\\n(\\s*)BEGIN/i)

    if (whenMatch) {
      guardedSql = guardedSql.replace(
        whenMatch[0],
        \`\\n\${whenMatch[1]}WHEN (\${whenMatch[2]}) AND \${contextGuard}\\n\${whenMatch[3]}BEGIN\`
      )
    } else {
      const beginMatch = guardedSql.match(/\\n(\\s*)BEGIN/i)
      if (!beginMatch) {
        throw new Error(\`Cannot add sync apply guard to trigger: \${trigger.name}\`)
      }
      guardedSql = guardedSql.replace(
        beginMatch[0],
        \`\\n\${beginMatch[1]}WHEN \${contextGuard}\\n\${beginMatch[1]}BEGIN\`
      )
    }

    db.exec(\`DROP TRIGGER "\${trigger.name}"\`)
    db.exec(guardedSql)
  }
}

export const syncApplyContextMigration: Migration = {
  version: 7,
  name: 'transactional_sync_apply_context',
  up(db: Database.Database): void {
    db.exec(\`
      CREATE TABLE IF NOT EXISTS sync_apply_context (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      INSERT OR IGNORE INTO sync_apply_context(id, active)
      VALUES (1, 0);
    \`)

    guardExistingSyncTriggers(db)
  }
}
