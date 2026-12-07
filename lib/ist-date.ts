const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

/**
 * Returns the current date in IST (Asia/Kolkata) formatted as YYYY-MM-DD.
 */
export function getISTDateString(date: Date = new Date()): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().split("T")[0]
}

/**
 * Returns the ISO UTC timestamp for 00:00:00.000 IST of the given YYYY-MM-DD date (or today IST).
 */
export function getISTDayStartISO(dateStr: string = getISTDateString()): string {
  return new Date(`${dateStr}T00:00:00.000+05:30`).toISOString()
}

/**
 * Returns the ISO UTC timestamp for 23:59:59.999 IST of the given YYYY-MM-DD date (or today IST).
 */
export function getISTDayEndISO(dateStr: string = getISTDateString()): string {
  return new Date(`${dateStr}T23:59:59.999+05:30`).toISOString()
}
