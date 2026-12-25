import type Database from 'better-sqlite3'

export interface YearlyMonthlySummary {
  month: number
  totalIncome: number
  totalCollected: number
  outstandingBalance: number
  totalExpenses: number
  incomeCount: number
  expenseCount: number
}

export function getYearlyMonthlySummary(
  db: Database.Database,
  year: number
): YearlyMonthlySummary[] {
  return db.prepare(`
    SELECT
      b.ethiopian_month AS month,
      COALESCE(SUM(t.totalIncome), 0) AS totalIncome,
      COALESCE(SUM(t.totalCollected), 0) AS totalCollected,
      COALESCE(SUM(t.outstandingBalance), 0) AS outstandingBalance,
      COALESCE(SUM(e.totalExpenses), 0) AS totalExpenses,
      COALESCE(SUM(t.incomeCount), 0) AS incomeCount,
      COALESCE(SUM(e.expenseCount), 0) AS expenseCount
    FROM business_days b
    LEFT JOIN (
      SELECT business_day_id, SUM(price) AS totalIncome,
        SUM(amount_paid) AS totalCollected,
        SUM(MAX(price - amount_paid, 0)) AS outstandingBalance,
        COUNT(*) AS incomeCount
      FROM daily_transactions
      GROUP BY business_day_id
    ) t ON t.business_day_id = b.id
    LEFT JOIN (
      SELECT business_day_id, SUM(cost) AS totalExpenses, COUNT(*) AS expenseCount
      FROM daily_expenses
      GROUP BY business_day_id
    ) e ON e.business_day_id = b.id
    WHERE b.ethiopian_year = ?
    GROUP BY b.ethiopian_month
    ORDER BY b.ethiopian_month
  `).all(year) as YearlyMonthlySummary[]
}
