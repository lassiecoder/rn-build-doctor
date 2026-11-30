/**
 * Compares strings by UTF-16 code unit, like the default Array#sort. Unlike localeCompare, the result
 * doesn't depend on the machine's locale, so reports sort the same everywhere.
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
