import "server-only";

import { cookies } from "next/headers";
import { cache } from "react";

import type { ID, Period } from "@/lib/db/types";
import { addMonths, periodOf, todayISO } from "@/lib/format";

/** What the whole app is currently looking at: one client (or all) and one month. */
export interface Scope {
  /** Null means all clients. */
  clientId: ID | null;
  period: Period;
}

export const SCOPE_COOKIE = "zema_scope";
const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The month being closed right now: the last full calendar month. */
export function currentClosePeriod(timezone = "America/New_York"): Period {
  return addMonths(periodOf(todayISO(timezone)), -1);
}

export const getScope = cache(async (): Promise<Scope> => {
  const store = await cookies();
  const raw = store.get(SCOPE_COOKIE)?.value;
  let clientId: ID | null = null;
  let period = currentClosePeriod();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { c?: unknown; p?: unknown };
      if (typeof parsed.c === "string" && parsed.c) clientId = parsed.c;
      if (typeof parsed.p === "string" && PERIOD.test(parsed.p)) period = parsed.p;
    } catch {
      // A malformed cookie falls back to the defaults.
    }
  }
  return { clientId, period };
});

export async function writeScope(scope: Scope): Promise<void> {
  if (!PERIOD.test(scope.period)) throw new Error("That is not a valid month.");
  const store = await cookies();
  store.set(SCOPE_COOKIE, JSON.stringify({ c: scope.clientId, p: scope.period }), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 90,
  });
}
