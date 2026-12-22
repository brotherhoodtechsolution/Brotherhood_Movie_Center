import assert from 'node:assert/strict'
import test from 'node:test'
import { getEthiopianDaysInMonth, isValidEthiopianDate } from '../src/shared/ethiopian-calendar.ts'

test('Ethiopian months 1 through 12 have 30 days', () => {
  for (let month = 1; month <= 12; month += 1) {
    assert.equal(getEthiopianDaysInMonth(2015, month), 30)
  }
})

test('Pagume has six days in Ethiopian leap years', () => {
  assert.equal(getEthiopianDaysInMonth(2015, 13), 6)
  assert.equal(isValidEthiopianDate(2015, 13, 6), true)
})

test('Pagume has five days in ordinary Ethiopian years', () => {
  assert.equal(getEthiopianDaysInMonth(2016, 13), 5)
  assert.equal(isValidEthiopianDate(2016, 13, 6), false)
})

test('invalid dates and months are rejected', () => {
  assert.equal(isValidEthiopianDate(2015, 0, 1), false)
  assert.equal(isValidEthiopianDate(2015, 14, 1), false)
  assert.equal(isValidEthiopianDate(2015, 1, 31), false)
  assert.equal(isValidEthiopianDate(2015, 13, 0), false)
  assert.equal(isValidEthiopianDate(0, 1, 1), false)
})
