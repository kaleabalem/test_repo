/**
 * Token prices in US dollars per million tokens. Update here when pricing changes;
 * cost tracking everywhere else reads from this table.
 */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const PRICES: { match: RegExp; price: Price }[] = [
  { match: /opus-5-5/, price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
  { match: /opus/, price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
  { match: /sonnet-5/, price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
  { match: /sonnet/, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { match: /haiku-5/, price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
  { match: /haiku/, price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } },
  { match: /fable|mythos/, price: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 } },
];

const FALLBACK: Price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

/** Cost in millionths of a dollar. One token at $1 per million tokens costs one micro. */
export function costMicros(model: string, u: TokenUsage): number {
  const p = PRICES.find((x) => x.match.test(model))?.price ?? FALLBACK;
  return Math.round(
    u.input_tokens * p.input +
      u.output_tokens * p.output +
      u.cache_read_tokens * p.cacheRead +
      u.cache_write_tokens * p.cacheWrite,
  );
}

export function formatCost(micros: number): string {
  const dollars = micros / 1_000_000;
  return dollars < 0.01 && dollars > 0 ? "<$0.01" : `$${dollars.toFixed(2)}`;
}
