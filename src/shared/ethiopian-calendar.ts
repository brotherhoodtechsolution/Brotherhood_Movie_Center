export function getEthiopianDaysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || year < 1 || !Number.isInteger(month) || month < 1 || month > 13) {
    return 0
  }

  if (month !== 13) return 30
  return year % 4 === 0 ? 6 : 5
}

export function isValidEthiopianDate(year: number, month: number, day: number): boolean {
  const daysInMonth = getEthiopianDaysInMonth(year, month)
  return daysInMonth > 0 && Number.isInteger(day) && day >= 1 && day <= daysInMonth
}
