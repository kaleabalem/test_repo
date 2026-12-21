import { Ban } from "lucide-react";

import { Mask } from "@/components/app/money";
import { Pill } from "@/components/app/pill";
import type { Account, Entity } from "@/lib/db/types";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

import { ACCOUNT_TYPE_LABEL, closeDayLabel, FEED_STATUS_LABEL } from "./options";

/**
 * Read-only pieces of the registry shared by the client list and the client
 * page: the Excluded / Non-LLC badge, the bank feed status and the accounts
 * table of one entity.
 */

/** The one badge for anything that is shown in the registry but never swept into a close. */
export function ExcludedBadge({ className }: { className?: string }) {
  return (
    <Pill tone="idle" solid className={className} title="Shown in the registry. Never swept into closes or totals.">
      <Ban className="size-3" />
      Excluded / Non-LLC
    </Pill>
  );
}

/** Bank feed status. A feed error is coral and names the QBO error code. */
export function FeedStatus({ account }: { account: Pick<Account, "feed_status" | "feed_error_code" | "feed_last_synced_on"> }) {
  const code = account.feed_error_code;
  const synced = account.feed_last_synced_on ? formatDate(account.feed_last_synced_on) : null;

  switch (account.feed_status) {
    case "error":
    case "disconnected": {
      const label =
        account.feed_status === "error" ? (code ? `Error ${code}` : "Feed error") : code ? `Disconnected, error ${code}` : "Disconnected";
      return (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
          <Pill tone="bad" dot>
            {label}
          </Pill>
          {synced ? <span className="text-[11px] font-medium whitespace-nowrap text-bad">last synced {synced}</span> : null}
        </span>
      );
    }
    case "manual":
      return <Pill tone="idle">{FEED_STATUS_LABEL.manual}</Pill>;
    default:
      return (
        <Pill tone="ok" dot title="Bank feed connected">
          {synced ? `Synced ${synced}` : FEED_STATUS_LABEL.ok}
        </Pill>
      );
  }
}

/** Included accounts first, then excluded and inactive ones, each group by name. */
export function sortAccounts(accounts: Account[]): Account[] {
  const rank = (a: Account) => (a.is_excluded ? 2 : a.is_active ? 0 : 1);
  return [...accounts].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Included entities first, then excluded ones, each group by name. */
export function sortEntities(entities: Entity[]): Entity[] {
  return [...entities].sort((a, b) => Number(a.is_excluded) - Number(b.is_excluded) || a.name.localeCompare(b.name));
}

const TH = "px-3 py-2 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase whitespace-nowrap";
const TD = "px-3 py-2.5 align-top";

/**
 * One entity's financial accounts. Excluded and inactive accounts stay in the
 * table, muted and labeled, so nobody wonders where an account went.
 */
export function AccountsTable({
  accounts,
  entityExcluded,
  rowAction,
  className,
}: {
  accounts: Account[];
  entityExcluded: boolean;
  /** Optional trailing cell per row, for example an Edit button. */
  rowAction?: (account: Account) => React.ReactNode;
  className?: string;
}) {
  if (accounts.length === 0) {
    return <p className={cn("px-4 py-4 text-[13px] text-muted-foreground", className)}>No accounts yet.</p>;
  }
  return (
    // "relative" keeps the screen-reader-only header label inside this scroller on narrow screens.
    <div className={cn("scroll-thin relative overflow-x-auto", className)}>
      {/* Fixed column widths, so the columns line up from one entity's table to the next. */}
      <table className="w-full min-w-[880px] table-fixed border-collapse text-[13px]">
        <colgroup>
          <col className="w-[23%]" />
          <col className="w-[16%]" />
          <col className="w-[12%]" />
          <col className="w-[8%]" />
          <col className="w-[10%]" />
          <col className="w-[17%]" />
          <col className="w-[14%]" />
          {rowAction ? <col className="w-[76px]" /> : null}
        </colgroup>
        <thead>
          <tr className="border-b border-border">
            <th className={cn(TH, "pl-4")}>Account</th>
            <th className={TH}>Institution</th>
            <th className={TH}>Type</th>
            <th className={TH}>Number</th>
            <th className={TH}>Stmt close</th>
            <th className={TH}>QBO account</th>
            <th className={TH}>Bank feed</th>
            {rowAction ? (
              <th className={cn(TH, "pr-4 text-right")}>
                <span className="sr-only">Edit</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {sortAccounts(accounts).map((a) => {
            const out = a.is_excluded || entityExcluded || !a.is_active;
            return (
              <tr key={a.id} className={cn(out && "bg-muted/50")}>
                <td className={cn(TD, "pl-4")}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={cn("font-medium", out && "text-muted-foreground")}>{a.name}</span>
                    {a.is_excluded ? <ExcludedBadge /> : null}
                    {!a.is_active ? <Pill tone="idle">Inactive</Pill> : null}
                  </div>
                  {a.is_excluded ? (
                    <p className="mt-1 max-w-md text-xs whitespace-normal text-muted-foreground">
                      {a.exclusion_reason ? `${a.exclusion_reason} ` : ""}Never swept into closes.
                    </p>
                  ) : !a.is_active ? (
                    <p className="mt-1 text-xs text-muted-foreground">Kept for its history. Not part of closes from here on.</p>
                  ) : null}
                </td>
                <td className={cn(TD, out && "text-muted-foreground")}>{a.institution || "Not set"}</td>
                <td className={cn(TD, out && "text-muted-foreground")}>
                  {ACCOUNT_TYPE_LABEL[a.account_type]}
                  {a.currency !== "USD" ? <span className="num ml-1.5 text-[11px] text-muted-foreground">{a.currency}</span> : null}
                </td>
                <td className={TD}>
                  <Mask last4={a.account_mask} />
                </td>
                <td className={cn(TD, "whitespace-nowrap", out && "text-muted-foreground")} title="Statement close day">
                  {a.statement_close_day >= 31 ? (
                    closeDayLabel(a.statement_close_day)
                  ) : (
                    <>
                      Day <span className="num">{a.statement_close_day}</span>
                    </>
                  )}
                </td>
                <td className={cn(TD, out && "text-muted-foreground")}>
                  {a.qbo_account_name ?? <span className="text-muted-foreground">Not in QBO</span>}
                </td>
                <td className={TD}>
                  <FeedStatus account={a} />
                </td>
                {rowAction ? <td className={cn(TD, "px-1 py-1.5 pr-3 text-right")}>{rowAction(a)}</td> : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A label over a value: the compact way entity settings are listed. */
export function Fact({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-[13px] break-words">{children}</dd>
    </div>
  );
}
