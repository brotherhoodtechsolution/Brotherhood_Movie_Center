import Database from 'better-sqlite3'
import { app } from 'electron'
import { join } from 'path'
import { mkdirSync } from 'fs'

let db: Database.Database | null = null

export function getDatabase(): Database.Database {
  if (db) {
    return db
  }

  const databaseDirectory = join(
    app.getPath('appData'),
    app.isPackaged ? 'BrotherHoodMovieCenter' : 'BrotherHoodMovieCenter-Development',
    'database'
  )

  mkdirSync(databaseDirectory, { recursive: true })

  const databasePath = join(databaseDirectory, 'brotherhood.db')

  db = new Database(databasePath)

  // Enable reliable local database settings.
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')

  console.log('Brother Hood database connected:', databasePath)

  return db
}

export function closeDatabase(): void {
  if (db) {
    db.close()
    db = null
  }
}

export function getDatabasePath(): string {
  return join(
    app.getPath('appData'),
    app.isPackaged ? 'BrotherHoodMovieCenter' : 'BrotherHoodMovieCenter-Development',
    'database',
    'brotherhood.db'
  )
}
