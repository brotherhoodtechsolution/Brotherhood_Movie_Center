import assert from 'node:assert/strict'
import test from 'node:test'
import ExcelJS from 'exceljs'

test('ExcelJS preserves Brother Hood daily and grand-total workbook data on XLSX round-trip', async () => {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Brother Hood Tech Solution'

  const daily = workbook.addWorksheet('Day_01')
  daily.mergeCells('A1:R1')
  daily.getCell('A1').value = 'BROTHER HOOD - Meskerem 2018'
  daily.getCell('A2').value = 'series_movies'
  daily.getCell('A3').value = 'Unit'
  daily.getCell('B3').value = 'Price'
  daily.getCell('A4').value = 'DVD'
  daily.getCell('B4').value = 125.5
  daily.getCell('A5').value = 'USB'
  daily.getCell('B5').value = 250
  daily.getCell('Q3').value = 'Used For'
  daily.getCell('R3').value = 'Cost'
  daily.getCell('Q4').value = 'Transport'
  daily.getCell('R4').value = 40
  daily.getCell('A6').value = 'DAILY TOTAL'
  daily.getCell('B6').value = 375.5
  daily.getCell('R6').value = 40

  const summary = workbook.addWorksheet('Grand Total')
  summary.getCell('A1').value = 'Meskerem 2018 GRAND TOTAL'
  summary.getCell('A3').value = 'Day'
  summary.getCell('B3').value = 'series_movies'
  summary.getCell('J3').value = 'Total Income'
  summary.getCell('K3').value = 'Total Expenses'
  summary.getCell('L3').value = 'Net Income'
  summary.getCell('A4').value = 1
  summary.getCell('B4').value = 375.5
  summary.getCell('J4').value = 375.5
  summary.getCell('K4').value = 40
  summary.getCell('L4').value = 335.5
  summary.getCell('A5').value = 'GRAND TOTAL'
  summary.getCell('J5').value = 375.5
  summary.getCell('K5').value = 40
  summary.getCell('L5').value = 335.5

  const xlsx = await workbook.xlsx.writeBuffer()
  const reopened = new ExcelJS.Workbook()
  await reopened.xlsx.load(xlsx)

  assert.deepEqual(
    reopened.worksheets.map((sheet) => sheet.name),
    ['Day_01', 'Grand Total']
  )

  const reopenedDaily = reopened.getWorksheet('Day_01')
  assert.ok(reopenedDaily)
  assert.equal(reopenedDaily.getCell('A1').value, 'BROTHER HOOD - Meskerem 2018')
  assert.equal(reopenedDaily.getCell('B4').value, 125.5)
  assert.equal(reopenedDaily.getCell('B5').value, 250)
  assert.equal(reopenedDaily.getCell('Q4').value, 'Transport')
  assert.equal(reopenedDaily.getCell('R4').value, 40)
  assert.equal(reopenedDaily.getCell('A6').value, 'DAILY TOTAL')
  assert.equal(reopenedDaily.getCell('B6').value, 375.5)
  assert.equal(reopenedDaily.getCell('R6').value, 40)
  assert.equal(reopenedDaily.getCell('A1').isMerged, true)

  const reopenedSummary = reopened.getWorksheet('Grand Total')
  assert.ok(reopenedSummary)
  assert.equal(reopenedSummary.getCell('A4').value, 1)
  assert.equal(reopenedSummary.getCell('J5').value, 375.5)
  assert.equal(reopenedSummary.getCell('K5').value, 40)
  assert.equal(reopenedSummary.getCell('L5').value, 335.5)
})
