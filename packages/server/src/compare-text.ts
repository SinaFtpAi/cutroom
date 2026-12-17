/**
 * Compares two strings by UTF-16 code unit for stable, locale-independent
 * ordering.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Negative, zero or positive like a sort comparator.
 */
export function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
