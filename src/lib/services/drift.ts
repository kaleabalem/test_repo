import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { AccountPeriod, HygieneAlert, ID, ISODate, Period, QboTransaction } from "@/lib/db/types";
import { fingerprintRegister } from "@/lib/engine/tieout";
import { formatDate, formatUsd, maskAccount, periodLabel, plural, todayISO } from "@/lib/format";

/**
 * Closed-period drift detector.
 *
 * When a reconciliation is verified, a fingerprint of the account's QBO register
 * for that month is stored on the account period. This check recomputes the
 * fingerprint from the QBO rows on file today. If it differs, somebody changed a
 * month that was already reconciled: an amount, a date, a category, a void, an
 * added or a removed row.
 *
 * The answer is always to restore the closed month in QBO. The difference is
 * never absorbed in the current month, so the check only raises an alert. It
 * changes no balance, no match and no status.
 */

export interface DriftedMonth {
  account_period_id: ID;
  account_id: ID;
  entity_id: ID;
  period: Period;
  /** "MV Touring Main Checking ...1476, Oct 2026" */
  label: string;
  verified_on: ISODate | null;
  /** Net change in the register since verification (now minus then), when the stored fingerprint carries it. */
  net_change_cents: number | null;
  /** The alert for this month: raised by this run, or one that was already open or acknowledged. */
  alert_id: ID;
  /** True when this run raised the alert. */
  raised: boolean;
}

export interface DriftCheck {
  /** Verified months whose QBO register is on file and was compared. */
  checked: number;
  /** Of those, months whose register no longer matches the one that was reconciled. */
  drifted: number;
  /** New alerts raised by this run. A month with an open or acknowledged drift alert is not raised again. */
  raised: number;
  /**
   * Verified months that carry a fingerprint but have no QBO rows on file, so
   * there is nothing to compare. They are reported, never flagged: a missing
   * export is not evidence of a change.
   */
  not_comparable: number;
  months: DriftedMonth[];
}

/** The parts of a fingerprint written by `fingerprintRegister`: "rows:net:hash". */
export function parseFingerprint(fingerprint: string): { rows: number; net_cents: number } | null {
  const m = /^(\d+):(-?\d+):[0-9a-f]+$/.exec(fingerprint.trim());
  if (!m) return null;
  return { rows: Number(m[1]), net_cents: Number(m[2]) };
}

const key = (accountId: ID, period: Period) => `${accountId}:${period}`;

/**
 * Compare every verified month of the given entities against the QBO register on
 * file, and raise a critical `closed_period_drift` alert for each month that no
 * longer matches. Entities are checked one account at a time and never mixed.
 */
export async function checkDrift(store: Store, user: SessionUser, entityIds: ID[]): Promise<DriftCheck> {
  const result: DriftCheck = { checked: 0, drifted: 0, raised: 0, not_comparable: 0, months: [] };
  if (entityIds.length === 0) return result;

  const [entities, accounts, verified, existing, settings] = await Promise.all([
    store.list("entities", { where: { id: entityIds } }),
    store.list("accounts", { where: { entity_id: entityIds } }),
    store.list("account_periods", { where: { entity_id: entityIds, recon_status: "verified" } }),
    store.list("hygiene_alerts", {
      where: { entity_id: entityIds, kind: "closed_period_drift", status: ["open", "acknowledged"] },
    }),
    store.list("app_settings", { limit: 1 }),
  ]);
  const timezone = settings[0]?.timezone ?? "America/New_York";
  const entityById = new Map(entities.filter((e) => !e.is_excluded).map((e) => [e.id, e]));
  // Excluded accounts are never reconciled here, so there is nothing of theirs to guard.
  const accountById = new Map(accounts.filter((a) => !a.is_excluded && entityById.has(a.entity_id)).map((a) => [a.id, a]));
  const alertByKey = new Map<string, HygieneAlert>();
  for (const al of existing) if (al.account_id && al.period) alertByKey.set(key(al.account_id, al.period), al);

  const candidates = verified
    .filter((ap): ap is AccountPeriod & { qbo_fingerprint: string } => Boolean(ap.qbo_fingerprint) && accountById.has(ap.account_id))
    .sort((a, b) => a.period.localeCompare(b.period) || a.account_id.localeCompare(b.account_id));

  // One register read per account, covering only the months that are being checked.
  const periodsByAccount = new Map<ID, Period[]>();
  for (const ap of candidates) periodsByAccount.set(ap.account_id, [...(periodsByAccount.get(ap.account_id) ?? []), ap.period]);
  const registerByKey = new Map<string, QboTransaction[]>();
  for (const [accountId, periods] of periodsByAccount) {
    const rows = await store.list("qbo_transactions", { where: { account_id: accountId, period: periods } });
    for (const row of rows) {
      const k = key(accountId, row.period);
      const bucket = registerByKey.get(k);
      if (bucket) bucket.push(row);
      else registerByKey.set(k, [row]);
    }
  }

  for (const ap of candidates) {
    const account = accountById.get(ap.account_id)!;
    const entity = entityById.get(account.entity_id)!;
    const register = registerByKey.get(key(ap.account_id, ap.period)) ?? [];
    const before = parseFingerprint(ap.qbo_fingerprint);

    // No register on file for a month that had rows when it was verified: nothing to compare.
    if (register.length === 0 && (!before || before.rows > 0)) {
      result.not_comparable += 1;
      continue;
    }

    result.checked += 1;
    // The fingerprint covers every row of the month, voided ones included (a void counts as zero).
    if (fingerprintRegister(register) === ap.qbo_fingerprint) continue;
    result.drifted += 1;

    const now = parseFingerprint(fingerprintRegister(register));
    const netChange = before && now ? now.net_cents - before.net_cents : null;
    const acct = `${account.name} ${maskAccount(account.account_mask)}`;
    const month = periodLabel(ap.period);
    const verifiedOn = ap.recon_verified_at ? todayISO(timezone, new Date(ap.recon_verified_at)) : null;
    const base = {
      account_period_id: ap.id,
      account_id: account.id,
      entity_id: entity.id,
      period: ap.period,
      label: `${entity.short_name} ${acct}, ${month}`,
      verified_on: verifiedOn,
      net_change_cents: netChange,
    };

    const open = alertByKey.get(key(account.id, ap.period));
    if (open) {
      result.months.push({ ...base, alert_id: open.id, raised: false });
      continue;
    }

    const comparison =
      before && now
        ? before.rows === now.rows && before.net_cents === now.net_cents
          ? `the row count (${before.rows}) and the net amount (${formatUsd(before.net_cents)}) are unchanged, so a row's date, category or reference was edited, or amounts were changed in a way that nets to zero`
          : `it held ${plural(before.rows, "row")} netting ${formatUsd(before.net_cents)} then, and holds ${plural(now.rows, "row")} netting ${formatUsd(now.net_cents)} now, a net change of ${formatUsd(netChange)}`
        : "its rows are not the ones that were reconciled";

    const [alert] = await store.insert("hygiene_alerts", [
      {
        entity_id: entity.id,
        account_id: account.id,
        period: ap.period,
        kind: "closed_period_drift",
        severity: "critical",
        title: `${acct}: ${month} changed after it was reconciled`,
        detail:
          `${entity.short_name} ${acct} for ${periodLabel(ap.period, { long: true })} was verified at $0.00` +
          (verifiedOn ? ` on ${formatDate(verifiedOn, { year: true })}` : "") +
          (ap.recon_verified_by ? ` by ${ap.recon_verified_by}` : "") +
          `. The QBO register on file for that month no longer matches the one that was reconciled: ${comparison}. ` +
          "A reconciled month was changed afterwards. Find the edited, added or removed rows in QBO and restore the month to what was reconciled. " +
          "Never absorb the difference in the current month.",
        statement_line_ids: [],
        qbo_transaction_ids: [],
        amount_cents: netChange !== null && netChange !== 0 ? netChange : null,
      },
    ]);
    alertByKey.set(key(account.id, ap.period), alert);
    result.raised += 1;
    result.months.push({ ...base, alert_id: alert.id, raised: true });

    await audit(store, user, {
      action: "drift.detect",
      subject_type: "hygiene_alert",
      subject_id: alert.id,
      client_id: entity.client_id,
      entity_id: entity.id,
      summary: `Closed-month change detected: ${entity.short_name} ${acct}, ${month}${netChange ? `, net change ${formatUsd(netChange)}` : ""}`,
      detail: {
        account_period_id: ap.id,
        verified_at: ap.recon_verified_at,
        fingerprint_verified: ap.qbo_fingerprint,
        fingerprint_now: fingerprintRegister(register),
      },
    });
  }

  const clientIds = new Set([...entityById.values()].map((e) => e.client_id));
  await audit(store, user, {
    action: "drift.check",
    subject_type: "drift_check",
    client_id: clientIds.size === 1 ? [...clientIds][0] : null,
    entity_id: entityById.size === 1 ? [...entityById.keys()][0] : null,
    summary: driftSummary(result),
    detail: {
      checked: result.checked,
      drifted: result.drifted,
      raised: result.raised,
      not_comparable: result.not_comparable,
      account_period_ids: result.months.map((m) => m.account_period_id),
    },
  });

  return result;
}

/** One plain sentence for a toast or the audit log. */
export function driftSummary(r: DriftCheck): string {
  const parts: string[] = [];
  if (r.checked === 0) {
    parts.push("No closed month has a QBO register on file to compare yet.");
  } else if (r.drifted === 0) {
    parts.push(`Checked ${plural(r.checked, "closed month")}: none changed since they were reconciled.`);
  } else {
    const already = r.drifted - r.raised;
    parts.push(
      `Checked ${plural(r.checked, "closed month")}: ${r.drifted} changed after ${r.drifted === 1 ? "it was" : "they were"} reconciled.` +
        (r.raised > 0 ? ` ${plural(r.raised, "new alert")} raised.` : "") +
        (already > 0 ? ` ${already} already ${already === 1 ? "has" : "have"} an open alert.` : ""),
    );
  }
  if (r.not_comparable > 0) {
    parts.push(
      `${plural(r.not_comparable, "verified month")} ${r.not_comparable === 1 ? "has" : "have"} no QBO register on file and could not be compared.`,
    );
  }
  return parts.join(" ");
}
