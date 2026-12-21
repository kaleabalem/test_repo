/**
 * The foot check. Pure.
 *
 * opening balance + sum of the lines must equal the ending balance. When it does
 * not, the difference is reported to the cent and nothing is adjusted to close it.
 */

export interface FootCheck {
  /** False when a balance is missing, so there is nothing to check against. */
  checked: boolean;
  /** Null when not checked. */
  balances_foot: boolean | null;
  /** Ending balance minus (opening balance plus the lines). Null when not checked. */
  foot_variance_cents: number | null;
  sum_cents: number;
  line_count: number;
  /** Opening plus the lines: what the ending balance should be if every line was read. */
  expected_ending_cents: number | null;
}

export function footCheck(
  openingCents: number | null | undefined,
  endingCents: number | null | undefined,
  amounts: readonly number[],
): FootCheck {
  let sum = 0;
  for (const a of amounts) sum += a;
  if (openingCents === null || openingCents === undefined || endingCents === null || endingCents === undefined) {
    return {
      checked: false,
      balances_foot: null,
      foot_variance_cents: null,
      sum_cents: sum,
      line_count: amounts.length,
      expected_ending_cents: openingCents === null || openingCents === undefined ? null : openingCents + sum,
    };
  }
  const expected = openingCents + sum;
  const variance = endingCents - expected;
  return {
    checked: true,
    balances_foot: variance === 0,
    foot_variance_cents: variance,
    sum_cents: sum,
    line_count: amounts.length,
    expected_ending_cents: expected,
  };
}
