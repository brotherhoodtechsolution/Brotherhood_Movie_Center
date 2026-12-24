import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { unpaidBillsMigration } from '../src/main/database/migrations/002_unpaid_bills.ts'
import { getYearlyMonthlySummary } from '../src/main/database/yearly-report.ts'

test('yearly monthly summary aggregates every business day in each month', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    unpaidBillsMigration.up(db)

    const insertDay = db.prepare(`
      INSERT INTO business_days (ethiopian_year, ethiopian_month, ethiopian_day)
      VALUES (2018, ?, ?)
    `)
    const firstDay = Number(insertDay.run(1, 1).lastInsertRowid)
    const secondDay = Number(insertDay.run(1, 2).lastInsertRowid)
    const nextMonthDay = Number(insertDay.run(2, 1).lastInsertRowid)

    const insertIncome = db.prepare(`
      INSERT INTO daily_transactions
        (business_day_id, entry_order, category, unit, price, amount_paid, customer_name)
      VALUES (?, ?, ?, 1, ?, ?, ?)
    `)
    insertIncome.run(firstDay, 1, 'series_movies', 100, 60, 'Customer A')
    insertIncome.run(firstDay, 2, 'copy', 25, 25, 'Customer B')
    insertIncome.run(secondDay, 1, 'series_movies', 75, 0, 'Customer C')
    insertIncome.run(nextMonthDay, 1, 'print', 40, 40, 'Customer D')

    const insertExpense = db.prepare(`
      INSERT INTO daily_expenses (business_day_id, entry_order, used_for, cost)
      VALUES (?, ?, ?, ?)
    `)
    insertExpense.run(firstDay, 1, 'Rent', 20)
    insertExpense.run(secondDay, 1, 'Utilities', 10)
    insertExpense.run(nextMonthDay, 1, 'Supplies', 5)

    assert.deepEqual(getYearlyMonthlySummary(db, 2018), [
      {
        month: 1,
        totalIncome: 200,
        totalCollected: 85,
        outstandingBalance: 115,
        totalExpenses: 30,
        incomeCount: 3,
        expenseCount: 2
      },
      {
        month: 2,
        totalIncome: 40,
        totalCollected: 40,
        outstandingBalance: 0,
        totalExpenses: 5,
        incomeCount: 1,
        expenseCount: 1
      }
    ])
  } finally {
    db.close()
  }
})
