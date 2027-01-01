import { getEthiopianDaysInMonth } from '../../shared/ethiopian-calendar'

import { dialog, type IpcMainInvokeEvent } from 'electron'
import ExcelJS from 'exceljs'
import { basename, extname } from 'path'
import { readFile } from 'node:fs/promises'
import { getDatabase } from '../database/connection'
import { requireRole } from '../auth'
import { registerSecureIpcHandler } from '../ipc-security'
import { beginLocalGoogleDriveBusinessWrite } from '../database/sync-google-drive-workspace-reset-local-state'

const ethiopianMonths = [
  'Meskerem',
  'Tikimt',
  'Hidar',
  'Tahsas',
  'Tir',
  'Yekatit',
  'Megabit',
  'Miyazya',
  'Ginbot',
  'Sene',
  'Hamle',
  'Nehase',
  'Pagume'
]

const incomeCategories = [
  'series_movies',
  'amharic_movie',
  'hind_eng_movies',
  'copy',
  'print',
  'scan_music',
  'repair',
  'ps'
] as const

interface ImportedIncome {
  category: string
  unit: string
  price: number
}

interface ImportedExpense {
  usedFor: string
  cost: number
}

interface ImportedDay {
  year: number
  month: number
  day: number
  income: ImportedIncome[]
  expenses: ImportedExpense[]
  alreadyExists: boolean
}

interface ParsedWorkbook {
  year: number
  month: number
  days: ImportedDay[]
  warnings: string[]
}

let pendingImport: ParsedWorkbook | null = null

function getCellValue(value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    'result' in value
  ) {
    return (value as { result: unknown }).result
  }

  return value
}

function parseNumber(value: unknown): number | null {
  const actualValue = getCellValue(value)

  if (actualValue === null || actualValue === undefined) {
    return null
  }

  // Excel dates and booleans can be coerced to numbers by JavaScript.
  // They are not valid monetary amounts or quantities for this import.
  if (typeof actualValue === 'boolean' || actualValue instanceof Date) {
    return null
  }

  if (typeof actualValue !== 'number' && typeof actualValue !== 'string') {
    return null
  }

  if (typeof actualValue === 'string') {
    const trimmedValue = actualValue.trim()

    // Do not silently turn blank/whitespace cells into zero, or accept
    // arbitrary text that JavaScript's Number() would coerce.
    if (!trimmedValue || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmedValue)) {
      return null
    }

    const number = Number(trimmedValue)
    return Number.isFinite(number) ? number : null
  }

  if (!Number.isFinite(actualValue) || actualValue < 0) {
    return null
  }

  return actualValue
}

function getWorkbookDate(fileName: string): {
  year: number
  month: number
} {
  const name = basename(fileName, '.xlsx')

  const monthIndex = ethiopianMonths.findIndex((month) =>
    name.toLowerCase().includes(month.toLowerCase())
  )

  const yearMatch = name.match(/\b(\d{4})\b/)

  if (monthIndex === -1 || !yearMatch) {
    throw new Error(
      'Could not identify the Ethiopian month and year from the Excel filename. The filename must contain a month name and four-digit year.'
    )
  }

  const year = Number(yearMatch[1])

  if (year < 1) {
    throw new Error('Invalid Ethiopian year in Excel filename')
  }

  return {
    year,
    month: monthIndex + 1
  }
}

function hasExistingRecords(
  db: ReturnType<typeof getDatabase>,
  year: number,
  month: number,
  day: number
): boolean {
  const result = db.prepare(`
    SELECT
      b.id,
      (
        SELECT COUNT(*)
        FROM daily_transactions t
        WHERE t.business_day_id = b.id
      ) AS incomeCount,
      (
        SELECT COUNT(*)
        FROM daily_expenses e
        WHERE e.business_day_id = b.id
      ) AS expenseCount
    FROM business_days b
    WHERE b.ethiopian_year = ?
      AND b.ethiopian_month = ?
      AND b.ethiopian_day = ?
  `).get(year, month, day) as
    | { id: number; incomeCount: number; expenseCount: number }
    | undefined

  return Boolean(
    result && (result.incomeCount > 0 || result.expenseCount > 0)
  )
}

async function readExcelWorkbook(
  filePath: string
): Promise<ParsedWorkbook> {
  const workbook = new ExcelJS.Workbook()

  await workbook.xlsx.readFile(filePath)

  const { year, month } = getWorkbookDate(filePath)
  const db = getDatabase()
  const days: ImportedDay[] = []
  const warnings: string[] = []

  for (let day = 1; day <= getEthiopianDaysInMonth(year, month); day++) {
    const sheet = workbook.getWorksheet(
      `Day_${String(day).padStart(2, '0')}`
    )

    if (!sheet) {
      warnings.push(`Day ${day}: Worksheet not found`)
      continue
    }

    const income: ImportedIncome[] = []
    const expenses: ImportedExpense[] = []

    // Read all exported data rows, not just the original 25-row template.
    // Stop at the generated daily-total row so totals are never re-imported as transactions.
    for (let row = 4; row <= sheet.rowCount; row++) {
      const firstCell = getCellValue(sheet.getCell(row, 1).value)
      if (typeof firstCell === 'string' && firstCell.trim().toUpperCase() === 'DAILY TOTAL') {
        break
      }

      for (let index = 0; index < incomeCategories.length; index++) {
        const unitColumn = index * 2 + 1
        const priceColumn = index * 2 + 2

        const rawUnit = sheet.getCell(row, unitColumn).value
        const rawPrice = sheet.getCell(row, priceColumn).value

        const unitValue = getCellValue(rawUnit)
        const priceValue = getCellValue(rawPrice)

        const price = parseNumber(rawPrice)

        if (price === null) {
          if (
            priceValue !== null &&
            priceValue !== undefined &&
            priceValue !== ''
          ) {
            warnings.push(
              `Day ${day}, row ${row}, ${incomeCategories[index]}: Nonnumeric Price "${String(priceValue)}" was skipped`
            )
          }

          continue
        }

        const unit = unitValue === null || unitValue === undefined
          ? ''
          : String(unitValue).trim()

        income.push({
          category: incomeCategories[index],
          unit,
          price
        })
      }

      const rawUsedFor = getCellValue(sheet.getCell(row, 17).value)
      const rawCost = sheet.getCell(row, 18).value
      const costValue = getCellValue(rawCost)

      const cost = parseNumber(rawCost)

      if (
        costValue !== null &&
        costValue !== undefined &&
        costValue !== ''
      ) {
        if (cost === null) {
          warnings.push(
            `Day ${day}, row ${row}: Nonnumeric expense Cost "${String(costValue)}" was skipped`
          )
        } else if (
          typeof rawUsedFor === 'string' &&
          rawUsedFor.trim().length > 0
        ) {
          expenses.push({
            usedFor: rawUsedFor.trim(),
            cost
          })
        } else {
          warnings.push(
            `Day ${day}, row ${row}: Expense with no description was skipped`
          )
        }
      }
    }

    if (income.length > 0 || expenses.length > 0) {
      days.push({
        year,
        month,
        day,
        income,
        expenses,
        alreadyExists: hasExistingRecords(db, year, month, day)
      })
    }
  }

  if (days.length === 0) {
    throw new Error('No valid income or expense records were found')
  }

  return {
    year,
    month,
    days,
    warnings
  }
}

export function registerExcelHandlers(): void {
  const registerBusinessWriteHandler = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ): void => {
    registerSecureIpcHandler(channel, async (event, ...args) => {
      const release = beginLocalGoogleDriveBusinessWrite(getDatabase())
      try {
        return await listener(event, ...args)
      } finally {
        release()
      }
    })
  }

  registerSecureIpcHandler('excel:import-preview', async () => {
    requireRole('admin', 'manager')
    // A canceled or failed new preview must not leave an older workbook confirmable.
    pendingImport = null
    const result = await dialog.showOpenDialog({
      title: 'Select Brother Hood Excel Workbook',
      properties: ['openFile'],
      filters: [
        {
          name: 'Excel Workbook',
          extensions: ['xlsx']
        }
      ]
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }

    pendingImport = await readExcelWorkbook(result.filePaths[0])

    const incomeCount = pendingImport.days.reduce(
      (sum, day) => sum + day.income.length,
      0
    )

    const expenseCount = pendingImport.days.reduce(
      (sum, day) => sum + day.expenses.length,
      0
    )

    const duplicateDays = pendingImport.days.filter(
      (day) => day.alreadyExists
    ).length

    return {
      canceled: false,
      year: pendingImport.year,
      month: pendingImport.month,
      days: pendingImport.days.length,
      incomeCount,
      expenseCount,
      duplicateDays,
      warningCount: pendingImport.warnings.length,
      warnings: pendingImport.warnings.slice(0, 100)
    }
  })

  registerBusinessWriteHandler('excel:import-confirm', () => {
    requireRole('admin', 'manager')
    if (!pendingImport) {
      throw new Error('Please select and preview an Excel workbook first')
    }

    const db = getDatabase()

    const importRecords = db.transaction(() => {
      let importedDays = 0
      let importedIncome = 0
      let importedExpenses = 0
      let skippedDays = 0

      const insertDay = db.prepare(`
        INSERT OR IGNORE INTO business_days
          (ethiopian_year, ethiopian_month, ethiopian_day)
        VALUES (?, ?, ?)
      `)

      const findDay = db.prepare(`
        SELECT id
        FROM business_days
        WHERE ethiopian_year = ?
          AND ethiopian_month = ?
          AND ethiopian_day = ?
      `)

      const insertIncome = db.prepare(`
        INSERT INTO daily_transactions
          (business_day_id, entry_order, category, unit, price)
        VALUES (?, ?, ?, ?, ?)
      `)

      const insertExpense = db.prepare(`
        INSERT INTO daily_expenses
          (business_day_id, entry_order, used_for, cost)
        VALUES (?, ?, ?, ?)
      `)

      for (const day of pendingImport!.days) {
        if (
          hasExistingRecords(
            db,
            day.year,
            day.month,
            day.day
          )
        ) {
          skippedDays++
          continue
        }

        insertDay.run(day.year, day.month, day.day)

        const businessDay = findDay.get(
          day.year,
          day.month,
          day.day
        ) as { id: number } | undefined

        if (!businessDay) {
          throw new Error(`Could not create day ${day.day}`)
        }

        day.income.forEach((item, index) => {
          insertIncome.run(
            businessDay.id,
            index + 1,
            item.category,
            item.unit,
            item.price
          )

          importedIncome++
        })

        day.expenses.forEach((item, index) => {
          insertExpense.run(
            businessDay.id,
            index + 1,
            item.usedFor,
            item.cost
          )

          importedExpenses++
        })

        importedDays++
      }

      return {
        importedDays,
        importedIncome,
        importedExpenses,
        skippedDays
      }
    })

    const summary = importRecords()

    pendingImport = null

    return {
      success: true,
      ...summary
    }
  })


  // Excel Export
  registerSecureIpcHandler('excel:export', async (_event, year: unknown, month: unknown) => {
    requireRole('admin', 'manager')
    if (
      !Number.isInteger(year) ||
      Number(year) < 1 ||
      !Number.isInteger(month) ||
      Number(month) < 1 ||
      Number(month) > 13
    ) {
      throw new Error('Please select a valid Ethiopian year and month')
    }

    const selectedYear = Number(year)
    const selectedMonth = Number(month)
    const monthName = ethiopianMonths[selectedMonth - 1]

    const result = await dialog.showSaveDialog({
      title: 'Export Brother Hood Excel Workbook',
      defaultPath: `Brother Hood - ${monthName} ${selectedYear}.xlsx`,
      filters: [
        {
          name: 'Excel Workbook',
          extensions: ['xlsx']
        }
      ]
    })

    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }

    const db = getDatabase()

// Load saved Excel & Documents settings
const documentSettingsRows = db
  .prepare(`
    SELECT setting_key, setting_value
    FROM app_settings
    WHERE setting_key IN (
      'document_paper_size',
      'document_orientation',
      'document_business_name',
      'document_business_logo'
    )
  `)
  .all() as { setting_key: string; setting_value: string }[]

const documentSettings = Object.fromEntries(
  documentSettingsRows.map((row) => [
    row.setting_key,
    row.setting_value
  ])
)

const paperSize = documentSettings.document_paper_size || 'A4'
const orientation = documentSettings.document_orientation || 'Portrait'
const includeBusinessName =
  documentSettings.document_business_name !== 'false'
const includeBusinessLogo =
  documentSettings.document_business_logo !== 'false'

  // Load business profile information
const businessProfile = db
  .prepare(`
    SELECT business_name AS businessName, logo_path AS logoPath
    FROM business_profile
    WHERE id = 1
  `)
  .get() as {
    businessName: string
    logoPath: string
  } | undefined

const businessName = businessProfile?.businessName || 'BROTHER HOOD'

// Load logo image if enabled
let logoBuffer: Buffer | null = null
let logoExtension: 'png' | 'jpeg' | null = null

if (includeBusinessLogo && businessProfile?.logoPath) {
  try {
    const extension = extname(businessProfile.logoPath).toLowerCase()

    if (extension === '.png') {
      logoExtension = 'png'
    } else if (extension === '.jpg' || extension === '.jpeg') {
      logoExtension = 'jpeg'
    }

    if (logoExtension) {
      logoBuffer = await readFile(businessProfile.logoPath)
    }
  } catch (error) {
    console.error('Failed to load business logo for Excel:', error)
  }
}

const workbook = new ExcelJS.Workbook()

const businessLogoImageId =
  logoBuffer && logoExtension
    ? workbook.addImage({
        base64: logoBuffer.toString('base64'),
        extension: logoExtension
      })
    : null

    workbook.creator = 'Brother Hood Tech Solution'
    workbook.subject = `${monthName} ${selectedYear} Accounting Records`
    workbook.created = new Date()

    const incomeRecords = db.prepare(`
      SELECT
        b.ethiopian_day AS day,
        t.category,
        t.unit,
        t.price
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      WHERE b.ethiopian_year = ?
        AND b.ethiopian_month = ?
      ORDER BY b.ethiopian_day, t.entry_order, t.id
    `).all(selectedYear, selectedMonth) as {
      day: number
      category: string
      unit: number | string
      price: number
    }[]

    const expenseRecords = db.prepare(`
      SELECT
        b.ethiopian_day AS day,
        e.used_for AS usedFor,
        e.cost
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE b.ethiopian_year = ?
        AND b.ethiopian_month = ?
      ORDER BY b.ethiopian_day, e.entry_order, e.id
    `).all(selectedYear, selectedMonth) as {
      day: number
      usedFor: string
      cost: number
    }[]

    const grandTotals: {
      day: number
      categoryTotals: number[]
      income: number
      expenses: number
    }[] = []

    for (let day = 1; day <= getEthiopianDaysInMonth(selectedYear, selectedMonth); day++) {
      const sheet = workbook.addWorksheet(
        `Day_${String(day).padStart(2, '0')}`
      )

sheet.getCell('A1').value = includeBusinessName
  ? `${businessName} - ${monthName} ${selectedYear}`
  : `${monthName} ${selectedYear}`
  if (businessLogoImageId !== null) {
  sheet.addImage(businessLogoImageId, {
    tl: { col: 0.1, row: 0.05 },
    ext: { width: 55, height: 35 }
  })
}
      sheet.getCell('A1').font = { bold: true, size: 16 }

      incomeCategories.forEach((category, index) => {
        const unitColumn = index * 2 + 1
        const priceColumn = unitColumn + 1

        sheet.mergeCells(2, unitColumn, 2, priceColumn)

        sheet.getCell(2, unitColumn).value = category
        sheet.getCell(2, unitColumn).font = { bold: true }

        sheet.getCell(3, unitColumn).value = 'Unit'
        sheet.getCell(3, priceColumn).value = 'Price'
      })

      sheet.getCell('Q2').value = 'Expenses'
      sheet.getCell('Q2').font = { bold: true }
      sheet.getCell('Q3').value = 'Used For'
      sheet.getCell('R3').value = 'Cost'

      const dayIncome = incomeRecords.filter((item) => item.day === day)
      const dayExpenses = expenseRecords.filter((item) => item.day === day)

      const categoryTotals: number[] = []

      let maxRows = dayExpenses.length

      incomeCategories.forEach((category, index) => {
        const records = dayIncome.filter((item) => item.category === category)

        maxRows = Math.max(maxRows, records.length)

        let categoryTotal = 0

        records.forEach((item, recordIndex) => {
          const row = recordIndex + 4
          const unitColumn = index * 2 + 1
          const priceColumn = unitColumn + 1

          sheet.getCell(row, unitColumn).value = item.unit
          sheet.getCell(row, priceColumn).value = item.price

          categoryTotal += item.price
        })

        categoryTotals.push(categoryTotal)
      })

      dayExpenses.forEach((item, index) => {
        const row = index + 4

        sheet.getCell(row, 17).value = item.usedFor
        sheet.getCell(row, 18).value = item.cost
      })

      const totalIncome = categoryTotals.reduce(
        (sum, value) => sum + value,
        0
      )

      const totalExpenses = dayExpenses.reduce(
        (sum, item) => sum + item.cost,
        0
      )

      const totalRow = maxRows + 5

      sheet.getCell(totalRow, 1).value = 'DAILY TOTAL'
      sheet.getCell(totalRow, 1).font = { bold: true }

      incomeCategories.forEach((_, index) => {
        const priceColumn = index * 2 + 2

        sheet.getCell(totalRow, priceColumn).value = categoryTotals[index]
        sheet.getCell(totalRow, priceColumn).font = { bold: true }
      })

      sheet.getCell(totalRow, 18).value = totalExpenses
      sheet.getCell(totalRow, 18).font = { bold: true }

      // Column widths
      sheet.getColumn(17).width = 25
      sheet.getColumn(18).width = 16

      for (let column = 1; column <= 16; column++) {
        sheet.getColumn(column).width = 13
      }

      // Merge worksheet title
      sheet.mergeCells('A1:R1')
      sheet.mergeCells('Q2:R2')

      // Worksheet colors
      const navy = '142238'
      const gold = 'D6AD45'
      const lightGold = 'F8F0DC'
      const lightGray = 'F3F5F8'
      const white = 'FFFFFF'
      const borderColor = 'D9DEE7'
      const excelColor = (argb: string): { argb: string } => ({
        argb: `FF${argb}`
        })

      sheet.properties.tabColor = { argb: `FF${gold}` }

      // Title styling
      const title = sheet.getCell('A1')
      title.font = {
        name: 'Arial',
        size: 16,
        bold: true,
        color: excelColor(white)
      }
      title.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: navy }
      }
      title.alignment = {
        vertical: 'middle',
        horizontal: 'center'
      }

      sheet.getRow(1).height = 35

      // Category headers
      for (let column = 1; column <= 18; column++) {
        const cell = sheet.getCell(2, column)

        cell.font = {
          bold: true,
          color: excelColor(column === 17 ? navy : white),
          size: 10
        }

        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: {
            argb: column === 17 ? gold : navy
          }
        }

        cell.alignment = {
          horizontal: 'center',
          vertical: 'middle'
        }
      }

      sheet.getRow(2).height = 25

      // Column headers
      for (let column = 1; column <= 18; column++) {
        const cell = sheet.getCell(3, column)

        cell.font = {
          bold: true,
          color: excelColor(navy),
          size: 10
        }

        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: lightGold }
        }

        cell.alignment = {
          horizontal: 'center',
          vertical: 'middle'
        }
      }

      sheet.getRow(3).height = 23

      // Data rows
      for (let row = 4; row < totalRow; row++) {
        for (let column = 1; column <= 18; column++) {
          const cell = sheet.getCell(row, column)

          cell.font = {
            name: 'Arial',
            size: 10,
            color: excelColor('263445')
          }

          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: {
              argb: row % 2 === 0 ? white : lightGray
            }
          }

          cell.border = {
            bottom: {
              style: 'thin',
              color: { argb: borderColor }
            }
          }

          cell.alignment = {
            vertical: 'middle',
            horizontal: column === 17 ? 'left' : 'right'
          }
        }

        sheet.getRow(row).height = 21
      }

      // Currency formatting
      const currencyFormat = '"Br" #,##0.00;[Red]-"Br" #,##0.00'

      for (let column = 2; column <= 16; column += 2) {
        for (let row = 4; row < totalRow; row++) {
          sheet.getCell(row, column).numFmt = currencyFormat
        }
      }

      for (let row = 4; row < totalRow; row++) {
        sheet.getCell(row, 18).numFmt = currencyFormat
      }

      // Daily totals
      for (let column = 1; column <= 18; column++) {
        const cell = sheet.getCell(totalRow, column)

        cell.font = {
          bold: true,
          color: excelColor(white),
          size: 10
        }

        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: navy }
        }

        cell.border = {
          top: {
            style: 'medium',
            color: { argb: gold }
          }
        }

        cell.alignment = {
          vertical: 'middle',
          horizontal: column === 1 || column === 17 ? 'left' : 'right'
        }
      }

      for (let column = 2; column <= 18; column += 2) {
        sheet.getCell(totalRow, column).numFmt = currencyFormat
      }

      sheet.getRow(totalRow).height = 27

      // Worksheet layout
      sheet.views = [
        {
          state: 'frozen',
          xSplit: 0,
          ySplit: 3
        }
      ]

      sheet.pageSetup = {
        orientation: orientation.toLowerCase() as 'portrait' | 'landscape',
        paperSize:
          paperSize === 'Letter'
            ? undefined
            : paperSize === 'A5'
              ? 11
              : 9,
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 1,
        margins: {
          left: 0.25,
          right: 0.25,
          top: 0.5,
          bottom: 0.5,
          header: 0.2,
          footer: 0.2
        }
      }

      sheet.pageSetup.printArea = `A1:R${totalRow}`

      grandTotals.push({
        day,
        categoryTotals,
        income: totalIncome,
        expenses: totalExpenses
      })
    }

    // Grand Total Worksheet
    const summarySheet = workbook.addWorksheet('Grand Total')

    summarySheet.getCell('A1').value = includeBusinessName
  ? `${businessName} - ${monthName} ${selectedYear} GRAND TOTAL`
  : `${monthName} ${selectedYear} GRAND TOTAL`
  if (businessLogoImageId !== null) {
  summarySheet.addImage(businessLogoImageId, {
    tl: { col: 0.1, row: 0.05 },
    ext: { width: 55, height: 35 }
  })
}

    summarySheet.getCell('A1').font = {
      bold: true,
      size: 16
    }

    const headers = [
      'Day',
      ...incomeCategories,
      'Total Income',
      'Total Expenses',
      'Net Income'
    ]

    headers.forEach((header, index) => {
      const cell = summarySheet.getCell(3, index + 1)
      cell.value = header
      cell.font = { bold: true }
    })

    grandTotals.forEach((item, index) => {
      const row = index + 4

      summarySheet.getCell(row, 1).value = item.day

      item.categoryTotals.forEach((total, categoryIndex) => {
        summarySheet.getCell(row, categoryIndex + 2).value = total
      })

      summarySheet.getCell(row, 10).value = item.income
      summarySheet.getCell(row, 11).value = item.expenses
      summarySheet.getCell(row, 12).value =
        item.income - item.expenses
    })

    const grandTotalRow = grandTotals.length + 4

    summarySheet.getCell(grandTotalRow, 1).value = 'GRAND TOTAL'
    summarySheet.getCell(grandTotalRow, 1).font = { bold: true }

    for (let column = 2; column <= 12; column++) {
      const total = grandTotals.reduce((sum, item) => {
        if (column >= 2 && column <= 9) {
          return sum + item.categoryTotals[column - 2]
        }

        if (column === 10) return sum + item.income
        if (column === 11) return sum + item.expenses

        return sum + item.income - item.expenses
      }, 0)

      summarySheet.getCell(grandTotalRow, column).value = total
      summarySheet.getCell(grandTotalRow, column).font = { bold: true }
    }


    // GRAND TOTAL PROFESSIONAL FORMATTING
    const navy = '142238'
    const gold = 'D6AD45'
    const lightGray = 'F3F5F8'
    const white = 'FFFFFF'
    const borderColor = 'D9DEE7'
    const excelColor = (argb: string): { argb: string } => ({
  argb: `FF${argb}`
})

    // Title
    summarySheet.mergeCells('A1:L1')
    summarySheet.properties.tabColor = { argb: `FF${gold}` }

    const titleCell = summarySheet.getCell('A1')
    titleCell.font = {
      name: 'Arial',
      size: 17,
      bold: true,
      color: excelColor(white)
    }
    titleCell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: navy }
    }
    titleCell.alignment = {
      horizontal: 'center',
      vertical: 'middle'
    }

    summarySheet.getRow(1).height = 38

    // Column headers
    for (let column = 1; column <= 12; column++) {
      const cell = summarySheet.getCell(3, column)

      cell.font = {
        bold: true,
        color: excelColor(white),
        size: 10
      }

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: navy }
      }

      cell.alignment = {
        horizontal: 'center',
        vertical: 'middle',
        wrapText: true
      }

      cell.border = {
        bottom: {
          style: 'medium',
          color: { argb: gold }
        }
      }
    }

    summarySheet.getRow(3).height = 35

    // Data rows
    for (let row = 4; row < grandTotalRow; row++) {
      for (let column = 1; column <= 12; column++) {
        const cell = summarySheet.getCell(row, column)

        cell.font = {
          name: 'Arial',
          size: 10,
          color: excelColor('263445')
        }

        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: {
            argb: row % 2 === 0 ? white : lightGray
          }
        }

        cell.border = {
          bottom: {
            style: 'thin',
            color: { argb: borderColor }
          }
        }

        cell.alignment = {
          vertical: 'middle',
          horizontal: column === 1 ? 'center' : 'right'
        }
      }

      summarySheet.getRow(row).height = 23
    }

    // Currency formatting
    const currencyFormat = '"Br" #,##0.00;[Red]-"Br" #,##0.00'

    for (let row = 4; row <= grandTotalRow; row++) {
      for (let column = 2; column <= 12; column++) {
        summarySheet.getCell(row, column).numFmt = currencyFormat
      }
    }

    // Grand total row
    for (let column = 1; column <= 12; column++) {
      const cell = summarySheet.getCell(grandTotalRow, column)

      cell.font = {
        bold: true,
        color: excelColor(white),
        size: 11
      }

      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: navy }
      }

      cell.border = {
        top: {
          style: 'medium',
          color: { argb: gold }
        }
      }
    }

    summarySheet.getRow(grandTotalRow).height = 30

    // Column widths
    summarySheet.getColumn(1).width = 12

    for (let column = 2; column <= 9; column++) {
      summarySheet.getColumn(column).width = 20
    }

    for (let column = 10; column <= 12; column++) {
      summarySheet.getColumn(column).width = 22
    }

    // Freeze headers and configure printing
    summarySheet.views = [
      {
        state: 'frozen',
        ySplit: 3
      }
    ]

    summarySheet.autoFilter = {
      from: 'A3',
      to: `L${grandTotalRow - 1}`
    }

    summarySheet.pageSetup = {
      orientation: orientation.toLowerCase() as 'portrait' | 'landscape',
      paperSize:
          paperSize === 'Letter'
            ? undefined
            : paperSize === 'A5'
              ? 11
              : 9,
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1,
      margins: {
        left: 0.25,
        right: 0.25,
        top: 0.5,
        bottom: 0.5,
        header: 0.2,
        footer: 0.2
      }
    }

    summarySheet.pageSetup.printArea = `A1:L${grandTotalRow}`


    await workbook.xlsx.writeFile(result.filePath)

    return {
      success: true,
      canceled: false,
      fileName: basename(result.filePath)
    }
  })


}
