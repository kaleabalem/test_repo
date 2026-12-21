/**
 * Demo dataset. Everything here is fictional: names, banks, amounts and masks.
 *
 * It is built relative to today's date so the dashboard always looks current:
 * the "close month" is the last full month. The seed runs the real engines
 * (tie-out, classifier, amortization, guardrails), so what the demo shows is
 * exactly what the app computes, not hand-typed results.
 *
 * The same builder feeds demo mode and `supabase/seed.sql`.
 */

import { DEFAULT_POSTING_RULES, withDefaults, type NewRow } from "@/lib/db/defaults";
import { emptyDataset, type Dataset } from "@/lib/db/memory-store";
import type {
  Account,
  AccountPeriod,
  CoaAccount,
  Entity,
  HoldItem,
  ID,
  ISODate,
  Period,
  QboTransaction,
  Row,
  StandingRule,
  StatementLine,
  TableName,
} from "@/lib/db/types";
import { classifyLine, toHoldDraft, type SiblingAccount } from "@/lib/engine/classify";
import { accountFacts, deriveAccountStatus, packageDueOn, reconDueOn, rollupStatus } from "@/lib/engine/close";
import { currentCategorization, diffDrafts, totalsByCategory } from "@/lib/engine/drafts";
import { amortize, checkLoanSplit, detectLabelAdvances, levelPayment, netPerSettlement } from "@/lib/engine/music";
import { buildMemo } from "@/lib/engine/rules";
import { fingerprintRegister, runTieout } from "@/lib/engine/tieout";
import {
  addDays,
  addMonths,
  daysInMonth,
  formatDate,
  formatUsd,
  isoDate,
  periodLabel,
  periodOf,
  statementCloseDate,
  todayISO,
} from "@/lib/format";

import { DEMO_USER } from "./demo-user";

export { DEMO_USER };

const SEED_REV = 1;
/** Bumping the revision, or rolling into a new month, reseeds the local demo. */
export const SEED_VERSION = `${SEED_REV}:${periodOf(todayISO())}`;

// ---------------------------------------------------------------- deterministic ids

function hash32(str: string, seed: number): number {
  let h = seed ^ 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 2654435761);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^ (h >>> 16)) >>> 0;
}

const hex8 = (n: number) => n.toString(16).padStart(8, "0");

/** Stable UUID for a seed key, so reseeding produces the same ids. */
export function seedId(key: string): ID {
  const h = [1, 2, 3, 4].map((s) => hex8(hash32(key, s))).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const fakeSha = (key: string) => [1, 2, 3, 4, 5, 6, 7, 8].map((s) => hex8(hash32(`sha:${key}`, s))).join("");

const c = (dollars: number) => Math.round(dollars * 100);

// ---------------------------------------------------------------- line DSL

interface L {
  /** Day of month. */
  d: number;
  /** -1 puts the line in the month before the statement month (card cycles). */
  m?: -1;
  /** Dollars, signed by effect on the account balance. */
  a: number;
  /** Bank text. */
  t: string;
  /** QBO category. Omit together with q: "none". */
  cat?: string;
  b?: string;
  p?: string;
  ev?: string;
  dt?: string;
  ty?: string;
  /** none: not in QBO. void: in QBO but voided. */
  q?: "none" | "void";
  /** QBO amount in dollars when it differs from the bank. */
  qa?: number;
  /** QBO date offset in days. */
  shift?: number;
  chk?: string;
  ocr?: string;
  splits?: [string, number][];
}

interface X {
  d: number;
  a: number;
  payee: string;
  cat: string;
  memo: string;
  ty?: string;
  num?: string;
  uncleared?: boolean;
}

interface MonthResult {
  ap: AccountPeriod;
  lines: StatementLine[];
  txns: QboTransaction[];
  holds: HoldItem[];
  line: (text: string, nth?: number) => StatementLine;
  hold: (text: string, nth?: number) => HoldItem;
  txn: (text: string) => QboTransaction;
}

// ---------------------------------------------------------------- builder

export function buildDemoDataset(today: ISODate = todayISO()): Dataset {
  const data = emptyDataset();
  const add = <N extends TableName>(table: N, row: NewRow<N>): Row<N> => {
    const full = withDefaults(table, row);
    (data[table] as Row<N>[]).push(full);
    return full;
  };

  const P = addMonths(periodOf(today), -1); // the close month
  const P1 = addMonths(P, -1);
  const history = Array.from({ length: 10 }, (_, i) => addMonths(P, i - 10));
  const day = (period: Period, d: number) => {
    const [y, m] = period.split("-").map(Number);
    return isoDate(y, m, Math.min(d, daysInMonth(period)));
  };
  const at = (date: ISODate, hh = 14, mm = 12) =>
    `${date}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00.000Z`;
  const ago = (n: number) => addDays(today, -n);
  const CPA = DEMO_USER.full_name;
  const monthName = periodLabel(P, { long: true }).split(" ")[0];

  // ---------------------------------------------------------------- practice

  add("users", { ...DEMO_USER, is_active: true, created_at: at(ago(400)) });
  add("app_settings", {
    id: seedId("settings"),
    timezone: "America/New_York",
    unanswered_days: 7,
    digest_frequency: "weekly",
    digest_email: DEMO_USER.email,
    default_batch_size: 8,
    date_window_days: 3,
    practice_name: "ZEMA Finance",
  });

  // ---------------------------------------------------------------- registry

  const mv = add("clients", {
    id: seedId("client:mv"),
    name: "Marlowe Vance",
    code: "MV",
    kind: "touring_artist",
    music_modules_enabled: true,
    primary_contact_name: "Marlowe Vance",
    primary_contact_email: "marlowe@vancemusic.example",
    manager_name: "Inez Calloway",
    manager_email: "inez@northlight.example",
    bookkeeper_name: "Tobias Reed",
    bookkeeper_email: "tobias@vancemusic.example",
    notes: "Touring artist with three operating entities. Fall tour runs through mid December.",
    created_at: at(ago(380)),
  });
  const ld = add("clients", {
    id: seedId("client:ld"),
    name: "Larkspur Design Co.",
    code: "LD",
    kind: "business",
    music_modules_enabled: false,
    primary_contact_name: "Priya Anand",
    primary_contact_email: "priya@larkspur.example",
    notes: "Single entity design studio. Clean books, monthly package by the 20th.",
    created_at: at(ago(300)),
  });
  const or = add("clients", {
    id: seedId("client:or"),
    name: "Odalys Reyes",
    code: "OR",
    kind: "touring_artist",
    music_modules_enabled: true,
    primary_contact_name: "Odalys Reyes",
    primary_contact_email: "odalys@reyessound.example",
    manager_name: "Sam Whitlock",
    manager_email: "sam@whitlockmgmt.example",
    notes: "Onboarded this quarter. One entity so far.",
    created_at: at(ago(70)),
  });

  const entity = (key: string, row: NewRow<"entities">) =>
    add("entities", { id: seedId(`entity:${key}`), created_at: at(ago(360)), ...row });

  const music = entity("music", {
    client_id: mv.id,
    name: "Vance Music LLC",
    short_name: "MV Music",
    entity_type: "operating_llc",
    qbo_company_name: "Vance Music LLC",
    qbo_subscription: "essentials",
    ein_last4: "4410",
    posting_rules: { ...DEFAULT_POSTING_RULES, notes: "Royalties are booked by source. Keep Vendor/Payee blank on feed lines." },
  });
  const touring = entity("touring", {
    client_id: mv.id,
    name: "Vance Touring LLC",
    short_name: "MV Touring",
    entity_type: "touring_llc",
    qbo_company_name: "Vance Touring LLC",
    qbo_subscription: "ledger",
    ein_last4: "7362",
    posting_rules: {
      ...DEFAULT_POSTING_RULES,
      batch_size: 6,
      notes: "EVENT is the show city and date. Settlements book net of withholding, with the withholding to Withholding Tax Receivable.",
    },
  });
  const studio = entity("studio", {
    client_id: mv.id,
    name: "Slow Tide Studio LLC",
    short_name: "Slow Tide",
    entity_type: "studio_llc",
    qbo_company_name: "Slow Tide Studio LLC",
    qbo_subscription: "essentials",
    ein_last4: "9054",
    posting_rules: { ...DEFAULT_POSTING_RULES, auto_lane_under_cents: 25_000 },
  });
  const foundation = entity("foundation", {
    client_id: mv.id,
    name: "Vance Family Foundation",
    short_name: "Foundation",
    entity_type: "foundation",
    qbo_company_name: null,
    qbo_subscription: "none",
    ein_last4: "2281",
    is_excluded: true,
    exclusion_reason: "Separate 501(c)(3) with its own books. Never part of the LLC close or the Combined View.",
  });
  const lark = entity("lark", {
    client_id: ld.id,
    name: "Larkspur Design Co. LLC",
    short_name: "Larkspur",
    qbo_company_name: "Larkspur Design Co.",
    qbo_subscription: "plus",
    accounting_basis: "accrual",
    ein_last4: "6127",
    posting_rules: { ...DEFAULT_POSTING_RULES, blank_vendor_on_feed: false, notes: "Vendor names are kept on feed lines for 1099 tracking." },
    package_due_day: 18,
  });
  const reyes = entity("reyes", {
    client_id: or.id,
    name: "Reyes Sound LLC",
    short_name: "Reyes Sound",
    entity_type: "operating_llc",
    qbo_company_name: "Reyes Sound LLC",
    qbo_subscription: "ledger",
    ein_last4: "3390",
  });

  const account = (key: string, e: Entity, row: Omit<NewRow<"accounts">, "entity_id">) =>
    add("accounts", {
      id: seedId(`account:${key}`),
      entity_id: e.id,
      feed_last_synced_on: ago(1),
      created_at: at(ago(350)),
      ...row,
    });

  const musicChk = account("music-chk", music, { name: "Operating Checking", institution: "First Harbor Bank", account_mask: "4471", qbo_account_name: "Operating Checking (4471)" });
  const musicCard = account("music-card", music, { name: "Business Card", institution: "Meridian Card Services", account_type: "credit_card", account_mask: "2055", qbo_account_name: "Meridian Business Card (2055)", statement_close_day: 25 });
  const musicSav = account("music-sav", music, { name: "Reserve Savings", institution: "First Harbor Bank", account_type: "savings", account_mask: "9902", qbo_account_name: "Reserve Savings (9902)" });
  account("music-trust", music, {
    name: "Blocked Trust Account",
    institution: "Coastline Trust Co.",
    account_type: "savings",
    account_mask: "5520",
    qbo_account_name: null,
    is_excluded: true,
    exclusion_reason: "Coogan-style blocked trust. Held by the trustee and kept out of the LLC close.",
    feed_status: "manual",
    feed_last_synced_on: null,
  });
  const tourChk = account("tour-chk", touring, { name: "Main Checking", institution: "First Harbor Bank", account_mask: "1476", qbo_account_name: "Main Checking (1476)" });
  const tourCard = account("tour-card", touring, {
    name: "Tour Card",
    institution: "Meridian Card Services",
    account_type: "credit_card",
    account_mask: "8830",
    qbo_account_name: "Meridian Tour Card (8830)",
    statement_close_day: 28,
    feed_status: "error",
    feed_error_code: "377",
    feed_last_synced_on: day(P, 12),
  });
  const tourWallet = account("tour-wallet", touring, { name: "Multi-Currency Wallet", institution: "Parallel Pay", account_type: "wallet", account_mask: "6617", qbo_account_name: "Parallel Wallet (6617)", feed_status: "manual", feed_last_synced_on: null });
  const studioChk = account("studio-chk", studio, { name: "Studio Checking", institution: "Juniper Credit Union", account_mask: "3108", qbo_account_name: "Studio Checking (3108)" });
  account("foundation-chk", foundation, { name: "Foundation Checking", institution: "First Harbor Bank", account_mask: "7754", is_excluded: true, exclusion_reason: "Belongs to the excluded foundation.", feed_status: "manual", feed_last_synced_on: null });
  const larkChk = account("lark-chk", lark, { name: "Business Checking", institution: "Juniper Credit Union", account_mask: "6034", qbo_account_name: "Business Checking (6034)" });
  const larkCard = account("lark-card", lark, { name: "Rewards Card", institution: "Meridian Card Services", account_type: "credit_card", account_mask: "4418", qbo_account_name: "Meridian Rewards Card (4418)", statement_close_day: 20 });
  const reyesChk = account("reyes-chk", reyes, { name: "Operating Checking", institution: "Cedar & Main Bank", account_mask: "2290", qbo_account_name: "Operating Checking (2290)" });

  const entityOf = (a: Account) => data.entities.find((e) => e.id === a.entity_id)!;
  const clientIdOf = (e: Entity) => e.client_id;

  // ---------------------------------------------------------------- chart of accounts

  const COA_BASE: [string, string, boolean?][] = [
    ["Touring Income", "Income"],
    ["Royalty Income", "Income"],
    ["Streaming Income", "Income"],
    ["Merchandise Income", "Income"],
    ["Sync Licensing Income", "Income"],
    ["Interest Income", "Other Income"],
    ["Tour Production", "Cost of Goods Sold"],
    ["Crew & Musicians", "Cost of Goods Sold"],
    ["Commissions", "Cost of Goods Sold"],
    ["Advertising & Promotion", "Expenses"],
    ["Airfare", "Expenses"],
    ["Lodging", "Expenses"],
    ["Ground Transportation", "Expenses"],
    ["Meals", "Expenses"],
    ["Software & Subscriptions", "Expenses"],
    ["Legal & Professional", "Expenses"],
    ["Insurance", "Expenses"],
    ["Equipment & Gear", "Expenses"],
    ["Bank Fees", "Expenses"],
    ["Payroll Expenses", "Expenses"],
    ["Rent", "Expenses"],
    ["Utilities", "Expenses"],
    ["Shipping & Postage", "Expenses"],
    ["Contract Labor", "Expenses"],
    ["Office Supplies", "Expenses"],
    ["Interest Expense", "Other Expense"],
    ["Uncategorized Expense", "Expenses"],
    ["Owner Draws", "Equity", true],
    ["Owner Contributions", "Equity", true],
    ["Retained Earnings", "Equity", true],
  ];
  const COA_EXTRA: Record<ID, [string, string, boolean?][]> = {
    [music.id]: [
      ["Due from MV Touring", "Other Current Assets", true],
      ["Due from Slow Tide", "Other Current Assets", true],
      ["Label Advances (Recoupable)", "Other Current Liabilities", true],
    ],
    [touring.id]: [
      ["Withholding Tax Receivable", "Other Current Assets", true],
      ["Due to MV Music", "Other Current Liabilities", true],
      ["Label Advances (Recoupable)", "Other Current Liabilities", true],
    ],
    [studio.id]: [
      ["Studio Rental Income", "Income"],
      ["Studio Supplies", "Expenses"],
      ["Studio Equipment", "Fixed Assets", true],
      ["Equipment Loan Payable", "Long Term Liabilities", true],
      ["Due to MV Music", "Other Current Liabilities", true],
    ],
    [lark.id]: [
      ["Design Services Income", "Income"],
      ["Accounts Receivable", "Accounts Receivable", true],
      ["Accounts Payable", "Accounts Payable", true],
    ],
    [reyes.id]: [["Label Advances (Recoupable)", "Other Current Liabilities", true]],
  };
  for (const e of [music, touring, studio, lark, reyes]) {
    const rows = [...COA_BASE, ...(COA_EXTRA[e.id] ?? [])];
    for (const a of data.accounts.filter((x) => x.entity_id === e.id && x.qbo_account_name)) {
      rows.push([a.qbo_account_name!, a.account_type === "credit_card" ? "Credit Card" : "Bank", true]);
    }
    rows.forEach(([name, type, bs], i) =>
      add("coa_accounts", {
        id: seedId(`coa:${e.id}:${name}`),
        entity_id: e.id,
        name,
        account_type: type,
        is_balance_sheet: Boolean(bs),
        number: String(1000 + i * 10),
      }),
    );
  }
  const coaOf = (e: Entity): CoaAccount[] => data.coa_accounts.filter((a) => a.entity_id === e.id);

  // ---------------------------------------------------------------- standing rules

  const rule = (e: Entity, name: string, pattern: string, cat: string, bucket: string, payee: string, detail: string, extra: Partial<StandingRule> = {}) =>
    add("standing_rules", {
      id: seedId(`rule:${e.id}:${name}`),
      entity_id: e.id,
      name,
      pattern,
      target_category: cat,
      bucket,
      payee_label: payee,
      detail_template: detail,
      created_by: CPA,
      created_at: at(ago(200)),
      ...extra,
    });

  rule(music, "Gusto payroll", "GUSTO", "Payroll Expenses", "PAYROLL", "Gusto", "{month} payroll", { direction: "outflow" });
  rule(music, "Google Workspace", "GOOGLE *WORKSPACE", "Software & Subscriptions", "SOFTWARE", "Google Workspace", "{month} subscription", { direction: "outflow", pre_approved: true });
  rule(music, "Adobe Creative Cloud", "ADOBE", "Software & Subscriptions", "SOFTWARE", "Adobe", "{month} subscription", { direction: "outflow", pre_approved: true });
  rule(music, "Uber rides under $150", "UBER", "Ground Transportation", "TRAVEL", "Uber", "Local rides {date}", { direction: "outflow", amount_max_cents: 15_000, pre_approved: true });
  rule(music, "DistroKid payouts", "DISTROKID", "Streaming Income", "STREAMING", "DistroKid", "{month} payout", { direction: "inflow" });
  rule(music, "SoundExchange royalties", "SOUNDEXCHANGE", "Royalty Income", "ROYALTIES", "SoundExchange", "{month} distribution", { direction: "inflow" });
  rule(music, "ASCAP distributions", "ASCAP", "Royalty Income", "ROYALTIES", "ASCAP", "{month} distribution", { direction: "inflow" });
  rule(music, "Northlight commission", "NORTHLIGHT TALENT", "Commissions", "COMMISSION", "Northlight Talent", "{month} commission", { direction: "outflow" });
  rule(music, "Bank service fee", "MONTHLY SERVICE FEE", "Bank Fees", "BANK", "First Harbor Bank", "{month} service fee", { direction: "outflow", pre_approved: true });
  rule(music, "Bank interest", "INTEREST PAYMENT", "Interest Income", "BANK", "First Harbor Bank", "{month} interest", { direction: "inflow", pre_approved: true });
  rule(music, "Spotify Ad Studio", "SPOTIFY AD", "Advertising & Promotion", "MARKETING", "Spotify Ad Studio", "{month} campaign", { direction: "outflow" });
  rule(touring, "Tour crew payroll", "GUSTO PAYROLL TOUR", "Crew & Musicians", "CREW", "Gusto", "{month} tour payroll", { direction: "outflow" });
  rule(touring, "Bus lease", "ROADRUNNER COACH", "Tour Production", "BUS", "Roadrunner Coach Leasing", "{month} bus lease", { direction: "outflow" });
  rule(touring, "Northlight commission", "NORTHLIGHT TALENT", "Commissions", "COMMISSION", "Northlight Talent", "{month} commission", { direction: "outflow" });
  rule(touring, "Bank service fee", "MONTHLY SERVICE FEE", "Bank Fees", "BANK", "First Harbor Bank", "{month} service fee", { direction: "outflow", pre_approved: true });
  rule(studio, "Square deposits", "SQUARE INC", "Studio Rental Income", "BOOKINGS", "Square", "Studio bookings {date}", { direction: "inflow" });
  rule(studio, "Power", "CITYLIGHT POWER", "Utilities", "UTILITIES", "CityLight Power", "{month} electric", { direction: "outflow", pre_approved: true });
  rule(lark, "Gusto payroll", "GUSTO", "Payroll Expenses", "PAYROLL", "Gusto", "{month} payroll", { direction: "outflow" });
  rule(lark, "Figma", "FIGMA", "Software & Subscriptions", "SOFTWARE", "Figma", "{month} subscription", { direction: "outflow", pre_approved: true });
  rule(reyes, "DistroKid payouts", "DISTROKID", "Streaming Income", "STREAMING", "DistroKid", "{month} payout", { direction: "inflow" });
  const rulesOf = (e: Entity) => data.standing_rules.filter((r) => r.entity_id === e.id);

  const siblingsOf = (clientId: ID): SiblingAccount[] =>
    data.accounts
      .filter((a) => entityOf(a).client_id === clientId)
      .map((a) => ({
        account_id: a.id,
        entity_id: a.entity_id,
        entity_short_name: entityOf(a).short_name,
        account_name: a.name,
        account_mask: a.account_mask,
        account_type: a.account_type,
        qbo_account_name: a.qbo_account_name,
      }));

  // ---------------------------------------------------------------- history (prior months)

  const included = [musicChk, musicCard, musicSav, tourChk, tourCard, tourWallet, studioChk, larkChk, larkCard, reyesChk];
  const opening: Record<ID, number> = {
    [musicChk.id]: c(184_320.55),
    [musicCard.id]: c(-4_812.6),
    [musicSav.id]: c(250_000),
    [tourChk.id]: c(96_410.18),
    [tourCard.id]: c(-3_980.45),
    [tourWallet.id]: c(18_245.9),
    [studioChk.id]: c(41_872.33),
    [larkChk.id]: c(62_915.4),
    [larkCard.id]: c(-2_204.87),
    [reyesChk.id]: c(27_640.12),
  };

  for (const e of [music, touring, studio, lark, reyes]) {
    const months = e.id === reyes.id ? history.slice(-2) : history;
    for (const p of months) {
      const sent = addDays(packageDueOn(p, e), -2);
      add("close_periods", {
        id: seedId(`cp:${e.id}:${p}`),
        entity_id: e.id,
        period: p,
        status: "package_sent",
        package_due_on: packageDueOn(p, e),
        package_sent_at: at(sent, 16, 40),
      });
    }
  }
  for (const a of included) {
    const e = entityOf(a);
    const months = e.id === reyes.id ? history.slice(-2) : history;
    let end = opening[a.id];
    for (let i = months.length - 1; i >= 0; i--) {
      const p = months[i];
      const swing = (hash32(`${a.id}:${p}`, 7) % 2_400_000) - 1_100_000;
      const delta = a.account_type === "credit_card" ? Math.round(swing / 12) : a.account_type === "savings" ? 0 : swing;
      const start = end - delta;
      const closeDate = statementCloseDate(p, a.statement_close_day);
      const verified = addDays(reconDueOn(p, a, e), -3);
      add("account_periods", {
        id: seedId(`ap:${a.id}:${p}`),
        account_id: a.id,
        entity_id: e.id,
        period: p,
        status: "package_sent",
        statement_start_date: addDays(statementCloseDate(addMonths(p, -1), a.statement_close_day), 1),
        statement_end_date: closeDate,
        opening_balance_cents: start,
        ending_balance_cents: end,
        qbo_balance_cents: end,
        feed_cutoff_date: closeDate,
        tieout_run_at: at(addDays(closeDate, 4), 15, 20),
        unexplained_cents: 0,
        recon_status: "verified",
        recon_due_on: reconDueOn(p, a, e),
        recon_verified_at: at(verified, 17, 5),
        recon_verified_by: CPA,
        recon_note: "QBO reconcile screen showed $0.00 difference. No adjustments.",
        qbo_fingerprint: `${40 + (hash32(a.id + p, 3) % 60)}:${end - start}:${hex8(hash32(a.id + p, 9))}${hex8(hash32(a.id + p, 11))}`,
      });
      end = start;
    }
  }

  // ---------------------------------------------------------------- close month, account by account

  let rowRef = 2040;
  const lineNoByAccount = new Map<ID, number>();

  function buildMonth(
    a: Account,
    o: {
      lines: L[];
      extras?: X[];
      /** Day of the close month through which QBO is complete. Null means no QBO export yet. */
      cutoff: number | null;
      qboOffset?: number;
      tieout?: boolean;
      uploadedAgo?: number;
    },
  ): MonthResult {
    const e = entityOf(a);
    const end = statementCloseDate(P, a.statement_close_day);
    const start = addDays(statementCloseDate(P1, a.statement_close_day), 1);
    const uploaded = at(ago(o.uploadedAgo ?? 12), 13, 30);
    const isCard = a.account_type === "credit_card";

    const stmtDoc = add("documents", {
      id: seedId(`doc:stmt:${a.id}:${P}`),
      client_id: clientIdOf(e),
      entity_id: e.id,
      account_id: a.id,
      period: P,
      doc_type: isCard ? "card_statement" : "bank_statement",
      file_name: `${e.short_name.replace(/\s+/g, "-")}_${a.name.replace(/\s+/g, "-")}_${a.account_mask}_${P}.pdf`,
      mime_type: "application/pdf",
      size_bytes: 180_000 + (hash32(a.id, 5) % 240_000),
      sha256: fakeSha(`stmt:${a.id}:${P}`),
      storage_path: `${clientIdOf(e)}/${e.id}/${P}/statement-${a.account_mask}.pdf`,
      parse_status: "parsed",
      uploaded_by: CPA,
      uploaded_at: uploaded,
    });
    const qboDoc =
      o.cutoff === null
        ? null
        : add("documents", {
            id: seedId(`doc:qbo:${a.id}:${P}`),
            client_id: clientIdOf(e),
            entity_id: e.id,
            account_id: a.id,
            period: P,
            doc_type: "qbo_transaction_detail",
            file_name: `${e.short_name.replace(/\s+/g, "-")}_Transaction-Detail_${a.account_mask}_${P}.csv`,
            mime_type: "text/csv",
            size_bytes: 9_000 + (hash32(a.id, 6) % 30_000),
            sha256: fakeSha(`qbo:${a.id}:${P}`),
            storage_path: `${clientIdOf(e)}/${e.id}/${P}/qbo-detail-${a.account_mask}.csv`,
            parse_status: "parsed",
            uploaded_by: CPA,
            uploaded_at: uploaded,
          });

    const sorted = [...o.lines].sort((x, y) => (x.m ?? 0) - (y.m ?? 0) || x.d - y.d);
    const lines: StatementLine[] = [];
    const txns: QboTransaction[] = [];
    const open = opening[a.id];
    let running = open;
    let no = lineNoByAccount.get(a.id) ?? 0;

    for (const l of sorted) {
      const date = day(l.m === -1 ? P1 : P, l.d);
      running += c(l.a);
      no += 1;
      const line = add("statement_lines", {
        id: seedId(`line:${a.id}:${P}:${no}`),
        document_id: stmtDoc.id,
        account_id: a.id,
        entity_id: e.id,
        period: P,
        line_no: no,
        posted_date: date,
        amount_cents: c(l.a),
        description: l.t,
        running_balance_cents: running,
        check_number: l.chk ?? null,
        ocr_flag: Boolean(l.ocr),
        ocr_note: l.ocr ?? null,
      });
      lines.push(line);
      if (l.q === "none" || !qboDoc) continue;
      const payeeLabel = l.p ?? "";
      txns.push(
        add("qbo_transactions", {
          id: seedId(`qbo:${a.id}:${P}:${no}`),
          document_id: qboDoc.id,
          entity_id: e.id,
          account_id: a.id,
          period: P,
          row_ref: `TD-${++rowRef}`,
          txn_date: addDays(date, l.shift ?? 0),
          txn_type: l.ty ?? (l.chk ? "Check" : c(l.a) > 0 ? "Deposit" : isCard ? "Credit Card Expense" : "Expense"),
          doc_num: l.chk ?? null,
          payee: l.chk || !e.posting_rules.blank_vendor_on_feed ? payeeLabel || null : null,
          memo: buildMemo({ event: l.ev ?? "GENERAL", bucket: l.b ?? "", payee: payeeLabel, detail: l.dt ?? periodLabel(P), bankText: l.t }),
          category: l.cat ?? null,
          amount_cents: c(l.qa ?? l.a),
          splits: l.splits ? l.splits.map(([category, amt]) => ({ category, amount_cents: c(amt), memo: "" })) : null,
          cleared_status: "cleared",
          is_voided: l.q === "void",
        }),
      );
    }
    lineNoByAccount.set(a.id, no);

    for (const [i, x] of (o.extras ?? []).entries()) {
      if (!qboDoc) break;
      txns.push(
        add("qbo_transactions", {
          id: seedId(`qbo:${a.id}:${P}:x${i}`),
          document_id: qboDoc.id,
          entity_id: e.id,
          account_id: a.id,
          period: P,
          row_ref: `TD-${++rowRef}`,
          txn_date: day(P, x.d),
          txn_type: x.ty ?? (x.num ? "Check" : "Expense"),
          doc_num: x.num ?? null,
          payee: x.payee,
          memo: x.memo,
          category: x.cat,
          amount_cents: c(x.a),
          cleared_status: x.uncleared ? "uncleared" : "cleared",
        }),
      );
    }

    const cutoff = o.cutoff === null ? null : day(P, o.cutoff);
    const live = txns.filter((t) => !t.is_voided && t.txn_date <= end);
    const ap = add("account_periods", {
      id: seedId(`ap:${a.id}:${P}`),
      account_id: a.id,
      entity_id: e.id,
      period: P,
      statement_document_id: stmtDoc.id,
      statement_start_date: start,
      statement_end_date: end,
      opening_balance_cents: open,
      ending_balance_cents: running,
      qbo_balance_cents: qboDoc ? open + (o.qboOffset ?? 0) + live.reduce((s, t) => s + t.amount_cents, 0) : null,
      feed_cutoff_date: cutoff,
      recon_due_on: reconDueOn(P, a, e),
    });
    stmtDoc.parse_summary = {
      line_count: lines.length,
      opening_balance_cents: open,
      ending_balance_cents: running,
      statement_end_date: end,
      balances_foot: true,
      foot_variance_cents: 0,
      ambiguities: lines.filter((l) => l.ocr_flag).map((l) => ({ line_no: l.line_no, note: l.ocr_note ?? "" })),
      parser: "claude",
      model: "claude-sonnet-5-5",
    };
    if (qboDoc) qboDoc.parse_summary = { line_count: txns.length, parser: "csv" };

    const holds: HoldItem[] = [];
    if (o.tieout && qboDoc) {
      const result = runTieout({ account: a, accountPeriod: ap, statementLines: lines, qboTxns: txns, coa: coaOf(e), dateWindowDays: 3 });
      const ranAt = at(ago((o.uploadedAgo ?? 12) - 1), 15, 45);
      result.matches.forEach((m, i) => add("reconciliation_matches", { id: seedId(`match:${ap.id}:${i}`), ...m }));
      result.alerts.forEach((al, i) => add("hygiene_alerts", { id: seedId(`alert:${ap.id}:${i}`), created_at: ranAt, ...al }));
      ap.tieout_run_at = ranAt;
      ap.unexplained_cents = result.waterfall.unexplained_cents;

      const siblings = siblingsOf(clientIdOf(e));
      const missing = new Set(result.matches.filter((m) => m.match_type === "unmatched_statement").map((m) => m.statement_line_id));
      for (const line of lines) {
        if (!missing.has(line.id)) continue;
        const ctx = { entity: e, account: a, rules: rulesOf(e), coa: coaOf(e), siblings };
        const cls = classifyLine(line, ctx);
        const hold = add("hold_items", {
          id: seedId(`hold:${line.id}`),
          created_at: ranAt,
          ...toHoldDraft(line, ctx, cls, { period: P, source: "rules" }),
        });
        holds.push(hold);
        if (cls.matched_rule_id) {
          const r = data.standing_rules.find((x) => x.id === cls.matched_rule_id)!;
          r.times_applied += 1;
          r.last_applied_on = line.posted_date;
        }
      }
    }

    const find = <T extends { id: ID }>(rows: T[], text: (r: T) => string, needle: string, nth = 0): T => {
      const hits = rows.filter((r) => text(r).includes(needle));
      if (!hits[nth]) throw new Error(`Seed: no row matching "${needle}" (#${nth}) in ${a.name}`);
      return hits[nth];
    };
    return {
      ap,
      lines,
      txns,
      holds,
      line: (t, n) => find(lines, (r) => r.description, t, n),
      hold: (t, n) => find(holds, (r) => r.bank_description, t, n),
      txn: (t) => find(txns, (r) => `${r.payee ?? ""} ${r.memo ?? ""}`, t),
    };
  }

  // ---- MV Music: Operating Checking (tied out, holds pending)
  const loanPmt = levelPayment(c(96_000), 675, 60);
  const mChk = buildMonth(musicChk, {
    cutoff: 21,
    tieout: true,
    uploadedAgo: 11,
    lines: [
      { d: 2, a: -3200, t: "ACH DEBIT PINE & ALDER PROPERTY RENT", cat: "Rent", b: "OFFICE", p: "Pine & Alder Property", dt: `${monthName} rent` },
      { d: 3, a: 12480, t: "SOUNDEXCHANGE ROYALTY PMT 4471", cat: "Royalty Income", b: "ROYALTIES", p: "SoundExchange", shift: -1 },
      { d: 4, a: -8764.21, t: "GUSTO PAYROLL 6SEMK21 VANCE MUSIC", cat: "Payroll Expenses", b: "PAYROLL", p: "Gusto", dt: "Payroll period 1" },
      { d: 5, a: -2100, t: "CHECK 1044", chk: "1044", cat: "Legal & Professional", b: "LEGAL", p: "Castellan Law Group", dt: "Trademark filing", shift: -4 },
      { d: 6, a: -640, t: "HISCOX INSURANCE PREMIUM", cat: "Insurance", b: "INSURANCE", p: "Hiscox", dt: "General liability" },
      { d: 7, a: -1875, qa: -1785, t: "NORTHLIGHT TALENT COMMISSION ACH", cat: "Commissions", b: "COMMISSION", p: "Northlight Talent", dt: "Sync commission" },
      { d: 9, a: -4300, t: "MERIDIAN CARD AUTOPAY ...2055", cat: "Advertising & Promotion", b: "MARKETING", p: "Meridian Card", dt: "Card autopay" },
      { d: 10, a: -500, t: "ONLINE TRANSFER TO SAV ...9902", cat: "Operating Checking (4471)", b: "TRANSFER", p: "Reserve Savings", dt: "Monthly reserve", ty: "Transfer" },
      { d: 12, a: 25000, t: "WIRE IN CRESCENT SYNC LICENSING LLC", cat: "Sync Licensing Income", b: "SYNC", p: "Crescent Sync Licensing", dt: "Series placement fee", ev: "SYNC" },
      { d: 13, a: -1420, t: "CHECK 1045", chk: "1045", q: "void", cat: "Contract Labor", b: "SESSION", p: "Halden Strings", dt: "String session", shift: -6 },
      { d: 14, a: -289.5, t: "SWEETWATER SOUND 800-222-4700 IN", cat: "Equipment & Gear", b: "GEAR", p: "Sweetwater", dt: "Cables and stands" },
      { d: 16, a: -8911.4, t: "GUSTO PAYROLL 6SEMK22 VANCE MUSIC", cat: "Payroll Expenses", b: "PAYROLL", p: "Gusto", dt: "Payroll period 2" },
      { d: 17, a: -76.14, t: "FEDEX 771284530921 MEMPHIS TN", cat: "Shipping & Postage", b: "SHIPPING", p: "FedEx", dt: "Vinyl test pressings", shift: 1 },
      { d: 18, a: 3150, t: "ASCAP DISTRIBUTION", cat: "Royalty Income", b: "ROYALTIES", p: "ASCAP", dt: "Q3 distribution" },
      { d: 19, a: -1100, t: "ACH DEBIT HARBORLINE BUSINESS MGMT FEE", cat: "Legal & Professional", b: "MANAGEMENT", p: "Harborline Business Mgmt", dt: `${monthName} retainer` },
      { d: 20, a: -218.4, t: "COMCAST BUSINESS 800-391-3000", q: "none" },
      { d: 21, a: -950, t: "ZELLE TO R OKAFOR SESSION DRUMS", cat: "Contract Labor", b: "SESSION", p: "R. Okafor", dt: "Session drums" },
      { d: 22, a: -72, t: "GOOGLE *WORKSPACE VANCEMUSIC", q: "none" },
      { d: 23, a: -38.2, t: "UBER *TRIP HELP.UBER.COM CA", q: "none" },
      { d: 23, a: -38.2, t: "UBER *TRIP HELP.UBER.COM CA", q: "none" },
      { d: 24, a: 4812.33, t: "DISTROKID PAYOUT ACH CREDIT", q: "none" },
      { d: 24, a: -1250, t: "VENMO PAYMENT 1029384756 J HALVORSEN", q: "none" },
      { d: 24, a: -2400, t: "ONLINE TRANSFER TO CHK ...1476 VANCE TOURING", q: "none" },
      { d: 25, a: -32500, t: "WIRE OUT 20261125 MERIDIAN STAGECRAFT LTD", q: "none" },
      { d: 25, a: 18000, t: "WIRE IN BLUE HERON RECORDS ADVANCE", q: "none" },
      { d: 26, a: -412.67, t: "DELTA AIR LINES 0062341234567 ATLANTA GA", q: "none" },
      { d: 26, a: -800, t: "VENMO PAYMENT 1029388112 J HALVORSEN", q: "none" },
      { d: 27, a: -4500, t: "IRS USATAXPYMT 270612345678901", q: "none" },
      { d: 28, a: -6150, t: "MERIDIAN CARD AUTOPAY ...2055", q: "none" },
      { d: 28, a: -189, t: "SQ *LOW TIDE COFFEE ROASTERS", q: "none", ocr: "Amount read as 189.00 or 139.00. The scan is faint on this row." },
      { d: 29, a: -975, t: "CHECK 1047", chk: "1047", q: "none" },
      { d: 29, a: -1250, t: "VENMO PAYMENT 1029391547 J HALVORSEN", q: "none" },
      { d: 30, a: -15, t: "MONTHLY SERVICE FEE", q: "none" },
      { d: 30, a: 0.42, t: "INTEREST PAYMENT", q: "none" },
    ],
    extras: [
      { d: 19, a: -1100, payee: "Harborline Business Mgmt", cat: "Legal & Professional", memo: `GENERAL | MANAGEMENT | Harborline Business Mgmt | ${monthName} retainer || ACH DEBIT HARBORLINE BUSINESS MGMT FEE` },
      { d: 28, a: -600, payee: "Tessellate Design", cat: "Advertising & Promotion", memo: "GENERAL | MARKETING | Tessellate Design | Tour poster layout || Check 1048", num: "1048", uncleared: true },
    ],
  });

  // ---- MV Music: Business Card (all holds approved, batches in flight)
  const mCard = buildMonth(musicCard, {
    cutoff: 10,
    tieout: true,
    uploadedAgo: 14,
    lines: [
      { m: -1, d: 27, a: -129, t: "SPOTIFY AD STUDIO NEW YORK NY", cat: "Advertising & Promotion", b: "MARKETING", p: "Spotify Ad Studio", dt: "Single campaign" },
      { m: -1, d: 29, a: -842.1, t: "ACE HOTEL BROOKLYN NY", cat: "Lodging", b: "TRAVEL", p: "Ace Hotel", dt: "Press days", ev: "NYC PRESS" },
      { d: 2, a: -61.75, t: "SQ *LOW TIDE COFFEE ROASTERS", cat: "Meals", b: "MEALS", p: "Low Tide Coffee", dt: "Rehearsal" },
      { d: 4, a: -1240, t: "META ADS *FACEBK 6HX2P9M4S2", cat: "Advertising & Promotion", b: "MARKETING", p: "Meta Ads", dt: "Tour announce" },
      { d: 6, a: -318.44, t: "DELTA AIR LINES 0067712345521 ATLANTA GA", cat: "Airfare", b: "TRAVEL", p: "Delta", dt: "LAX to BNA", shift: -1 },
      { d: 9, a: 4300, t: "AUTOPAY PAYMENT - THANK YOU", cat: "Operating Checking (4471)", b: "CC PAYMENT", p: "Meridian Card", dt: "Autopay", ty: "Transfer", ev: "TRANSFER" },
      { d: 11, a: -54.99, t: "ADOBE *CREATIVE CLOUD 408-536-6000 CA", q: "none" },
      { d: 12, a: -48.9, t: "SQ *LOW TIDE COFFEE ROASTERS", q: "none" },
      { d: 13, a: -212.35, t: "UBER *TRIP HELP.UBER.COM CA", q: "none" },
      { d: 14, a: -27.5, t: "UBER *TRIP HELP.UBER.COM CA", q: "none" },
      { d: 15, a: -2150, t: "SWEETWATER SOUND 800-222-4700 IN", q: "none" },
      { d: 16, a: -52.3, t: "SQ *LOW TIDE COFFEE ROASTERS", q: "none" },
      { d: 17, a: -96, t: "SPLICE.COM SOUNDS NEW YORK NY", q: "none" },
      { d: 18, a: -1480, t: "META ADS *FACEBK 7KQ4T1B8R6", q: "none" },
      { d: 19, a: -64.1, t: "SQ *LOW TIDE COFFEE ROASTERS", q: "none" },
      { d: 20, a: -740.22, t: "ACE HOTEL BROOKLYN NY", q: "none" },
      { d: 21, a: -15.99, t: "APPLE.COM/BILL ICLOUD 866-712-7753 CA", q: "none" },
      { d: 22, a: -233.18, t: "DELTA AIR LINES 0067719984410 ATLANTA GA", q: "none" },
      { d: 24, a: -88, t: "LYFT *RIDE SUN 9PM", q: "none" },
    ],
  });

  // ---- MV Music: Reserve Savings (reconciled to $0.00)
  const mSav = buildMonth(musicSav, {
    cutoff: 30,
    tieout: true,
    uploadedAgo: 12,
    lines: [
      { d: 10, a: 500, t: "ONLINE TRANSFER FROM CHK ...4471", cat: "Operating Checking (4471)", b: "TRANSFER", p: "Operating Checking", dt: "Monthly reserve", ty: "Transfer", ev: "TRANSFER" },
      { d: 30, a: 31.18, t: "INTEREST PAYMENT", cat: "Interest Income", b: "BANK", p: "First Harbor Bank", dt: `${monthName} interest` },
    ],
  });

  // ---- MV Touring: Main Checking (tied out, $250.00 unexplained, settlement variance)
  const tChk = buildMonth(tourChk, {
    cutoff: 21,
    qboOffset: c(-250),
    tieout: true,
    uploadedAgo: 10,
    lines: [
      { d: 3, a: 41250, t: "WIRE IN LANTERN LIVE PRESENTS SETTLEMENT", cat: "Touring Income", b: "SETTLEMENT", p: "Lantern Live Presents", dt: "Net settlement", ev: "CHICAGO 10/30" },
      { d: 6, a: 27310, t: "WIRE IN NORTHSTAR CONCERTS LLC", cat: "Touring Income", b: "SETTLEMENT", p: "Northstar Concerts", dt: "Net settlement", ev: "MINNEAPOLIS 11/01" },
      { d: 10, a: 51700, t: "WIRE IN GOLDEN STATE ENT FOX OAKLAND", cat: "Touring Income", b: "SETTLEMENT", p: "Golden State Entertainment", dt: "Net settlement", ev: "OAKLAND 11/05" },
      { d: 12, a: -14200, t: "ACH DEBIT ROADRUNNER COACH LEASING", cat: "Tour Production", b: "BUS", p: "Roadrunner Coach Leasing", dt: `${monthName} bus lease`, ev: "FALL TOUR" },
      { d: 13, a: -22750, t: "GUSTO PAYROLL TOUR CREW 7TRK90", cat: "Crew & Musicians", b: "CREW", p: "Gusto", dt: "Tour payroll 1", ev: "FALL TOUR" },
      { d: 14, a: -3980.45, t: "TOUR CARD AUTOPAY ...8830", cat: "Meridian Tour Card (8830)", b: "CC PAYMENT", p: "Meridian Tour Card", dt: "Autopay", ty: "Transfer", ev: "TRANSFER" },
      { d: 17, a: 19550, t: "WIRE IN MAPLE LEAF TOURING INC TORONTO", cat: "Touring Income", b: "SETTLEMENT", p: "Maple Leaf Touring", dt: "Net settlement", ev: "TORONTO 11/12", shift: -1 },
      { d: 18, a: -9875, t: "NORTHLIGHT TALENT COMMISSION ACH", cat: "Commissions", b: "COMMISSION", p: "Northlight Talent", dt: "Tour commission", ev: "FALL TOUR" },
      { d: 20, a: 75000, t: "WIRE IN BLUE HERON RECORDS TOUR SUPPORT", cat: "Touring Income", b: "LABEL", p: "Blue Heron Records", dt: "Tour support", ev: "FALL TOUR" },
      { d: 24, a: 2400, t: "ONLINE TRANSFER FROM CHK ...4471 VANCE MUSIC", q: "none" },
      { d: 25, a: -6420, t: "WIRE OUT STAGEHAND LOCAL 33 PAYROLL SVCS", q: "none" },
      { d: 27, a: -1315.9, t: "MARRIOTT NASHVILLE TN", q: "none" },
      { d: 28, a: 31000, t: "WIRE IN RYMAN PRESENTS LLC", q: "none" },
      { d: 28, a: -22980, t: "GUSTO PAYROLL TOUR CREW 7TRK91", q: "none" },
      { d: 30, a: -15, t: "MONTHLY SERVICE FEE", q: "none" },
    ],
  });

  // ---- MV Touring: Tour Card (statement in, feed error 377, tie-out not run)
  buildMonth(tourCard, {
    cutoff: null,
    uploadedAgo: 6,
    lines: [
      { m: -1, d: 30, a: -1184.6, t: "HILTON CHICAGO IL", q: "none" },
      { d: 1, a: -412.08, t: "SHELL OIL 57442 ROCKFORD IL", q: "none" },
      { d: 2, a: -920.4, t: "RADISSON BLU MINNEAPOLIS MN", q: "none" },
      { d: 5, a: -267.33, t: "TST* THE FAT RADISH OAKLAND CA", q: "none" },
      { d: 6, a: -1422.75, t: "HYATT REGENCY OAKLAND CA", q: "none" },
      { d: 9, a: -388.9, t: "PILOT TRAVEL CENTER 331 RENO NV", q: "none" },
      { d: 12, a: -1036.12, t: "FAIRMONT ROYAL YORK TORONTO ON", q: "none" },
      { d: 14, a: 3980.45, t: "AUTOPAY PAYMENT - THANK YOU", q: "none" },
      { d: 19, a: -642.5, t: "SWEETWATER SOUND 800-222-4700 IN", q: "none" },
      { d: 22, a: -1315.9, t: "OMNI NASHVILLE TN", q: "none" },
      { d: 26, a: -204.77, t: "UBER *TRIP HELP.UBER.COM CA", q: "none" },
    ],
  });

  // ---- Slow Tide Studio: Studio Checking (reconciled, loan split wrong in QBO)
  const sChk = buildMonth(studioChk, {
    cutoff: 30,
    tieout: true,
    uploadedAgo: 13,
    lines: [
      { d: 3, a: 2400, t: "SQUARE INC DEPOSIT 1103", cat: "Studio Rental Income", b: "BOOKINGS", p: "Square", dt: "Studio bookings" },
      { d: 5, a: -1850, t: "ACH DEBIT WAREHOUSE ROW PROPERTIES", cat: "Rent", b: "STUDIO", p: "Warehouse Row Properties", dt: `${monthName} rent` },
      { d: 9, a: -312.66, t: "CITYLIGHT POWER AUTOPAY", cat: "Utilities", b: "UTILITIES", p: "CityLight Power", dt: `${monthName} electric` },
      { d: 12, a: 3150, t: "SQUARE INC DEPOSIT 1112", cat: "Studio Rental Income", b: "BOOKINGS", p: "Square", dt: "Studio bookings" },
      { d: 15, a: -loanPmt / 100, t: "LOAN PMT HARBOR EQUIPMENT FINANCE", cat: "Equipment Loan Payable", b: "LOAN", p: "Harbor Equipment Finance", dt: "Console loan payment" },
      { d: 18, a: -486.2, t: "VINTAGE KING AUDIO", cat: "Studio Supplies", b: "SUPPLIES", p: "Vintage King", dt: "Patch cables" },
      { d: 21, a: 1875, t: "SQUARE INC DEPOSIT 1121", cat: "Studio Rental Income", b: "BOOKINGS", p: "Square", dt: "Studio bookings" },
      { d: 26, a: -940, t: "ZELLE TO D FERREIRA ENGINEER", cat: "Contract Labor", b: "ENGINEER", p: "D. Ferreira", dt: "Assistant engineer" },
      { d: 30, a: 2650, t: "SQUARE INC DEPOSIT 1130", cat: "Studio Rental Income", b: "BOOKINGS", p: "Square", dt: "Studio bookings" },
    ],
  });

  // ---- Larkspur: reconciled and package sent
  const lChk = buildMonth(larkChk, {
    cutoff: 30,
    tieout: true,
    uploadedAgo: 16,
    lines: [
      { d: 1, a: -4200, t: "ACH DEBIT MILLRACE OFFICES RENT", cat: "Rent", b: "OFFICE", p: "Millrace Offices", dt: `${monthName} rent` },
      { d: 4, a: 18500, t: "ACH CREDIT TALLGRASS FOODS INV 2291", cat: "Accounts Receivable", b: "AR", p: "Tallgrass Foods", dt: "Invoice 2291" },
      { d: 7, a: -11842.3, t: "GUSTO PAYROLL LARKSPUR 8QD11", cat: "Payroll Expenses", b: "PAYROLL", p: "Gusto", dt: "Payroll period 1" },
      { d: 10, a: 9200, t: "ACH CREDIT OSPREY OUTFITTERS INV 2294", cat: "Accounts Receivable", b: "AR", p: "Osprey Outfitters", dt: "Invoice 2294" },
      { d: 14, a: -2204.87, t: "MERIDIAN CARD AUTOPAY ...4418", cat: "Meridian Rewards Card (4418)", b: "CC PAYMENT", p: "Meridian Card", dt: "Autopay", ty: "Transfer", ev: "TRANSFER" },
      { d: 18, a: -640, t: "HISCOX INSURANCE PREMIUM", cat: "Insurance", b: "INSURANCE", p: "Hiscox", dt: "Professional liability" },
      { d: 21, a: -11842.3, t: "GUSTO PAYROLL LARKSPUR 8QD12", cat: "Payroll Expenses", b: "PAYROLL", p: "Gusto", dt: "Payroll period 2" },
      { d: 24, a: 14750, t: "ACH CREDIT BRIGHTWATER HEALTH INV 2297", cat: "Accounts Receivable", b: "AR", p: "Brightwater Health", dt: "Invoice 2297" },
      { d: 30, a: -25, t: "MONTHLY SERVICE FEE", cat: "Bank Fees", b: "BANK", p: "Juniper Credit Union", dt: `${monthName} service fee` },
    ],
  });
  const lCard = buildMonth(larkCard, {
    cutoff: 20,
    tieout: true,
    uploadedAgo: 18,
    lines: [
      { m: -1, d: 22, a: -45, t: "FIGMA MONTHLY SAN FRANCISCO CA", cat: "Software & Subscriptions", b: "SOFTWARE", p: "Figma", dt: "Design seats" },
      { m: -1, d: 28, a: -312.4, t: "B&H PHOTO 800-606-6969 NY", cat: "Equipment & Gear", b: "GEAR", p: "B&H Photo", dt: "Monitor calibrator" },
      { d: 3, a: -129.99, t: "ADOBE *CREATIVE CLOUD 408-536-6000 CA", cat: "Software & Subscriptions", b: "SOFTWARE", p: "Adobe", dt: "Team plan" },
      { d: 8, a: -86.2, t: "TST* JUNIPER KITCHEN", cat: "Meals", b: "MEALS", p: "Juniper Kitchen", dt: "Client lunch" },
      { d: 14, a: 2204.87, t: "AUTOPAY PAYMENT - THANK YOU", cat: "Business Checking (6034)", b: "CC PAYMENT", p: "Meridian Card", dt: "Autopay", ty: "Transfer", ev: "TRANSFER" },
      { d: 16, a: -540, t: "META ADS *FACEBK 2LM8V4C1X9", cat: "Advertising & Promotion", b: "MARKETING", p: "Meta Ads", dt: "Portfolio campaign" },
      { d: 19, a: -72.5, t: "STAPLES 00114 OFFICE SUPPLY", cat: "Office Supplies", b: "OFFICE", p: "Staples", dt: "Printer paper and toner" },
    ],
  });

  // ---- Reyes Sound: statement and QBO export uploaded, tie-out not yet run
  buildMonth(reyesChk, {
    cutoff: 24,
    uploadedAgo: 2,
    lines: [
      { d: 2, a: 6420.18, t: "DISTROKID PAYOUT ACH CREDIT", cat: "Streaming Income", b: "STREAMING", p: "DistroKid", dt: "October payout" },
      { d: 4, a: -1450, t: "ACH DEBIT ALDERWOOD LOFTS RENT", cat: "Rent", b: "STUDIO", p: "Alderwood Lofts", dt: `${monthName} rent` },
      { d: 8, a: -219.6, t: "SWEETWATER SOUND 800-222-4700 IN", cat: "Equipment & Gear", b: "GEAR", p: "Sweetwater", dt: "Interface" },
      { d: 11, a: 12000, t: "WIRE IN PAPER LANTERN RECORDS ADVANCE", cat: "Royalty Income", b: "LABEL", p: "Paper Lantern Records", dt: "Advance, first installment" },
      { d: 13, a: -86.4, t: "UBER *TRIP HELP.UBER.COM CA", cat: "Ground Transportation", b: "TRAVEL", p: "Uber", dt: "Session travel" },
      { d: 17, a: -2500, t: "ZELLE TO M ABARA MIXING", cat: "Contract Labor", b: "MIXING", p: "M. Abara", dt: "EP mixing", qa: -2050 },
      { d: 20, a: -340, t: "CHECK 0212", chk: "0212", cat: "Legal & Professional", b: "LEGAL", p: "Fenwick & Roe", dt: "Contract review", shift: -5 },
      { d: 22, a: -64.99, t: "SPLICE.COM SOUNDS NEW YORK NY", cat: "Software & Subscriptions", b: "SOFTWARE", p: "Splice", dt: "Annual plan" },
      { d: 25, a: 1875, t: "VENMO CASHOUT 1044772918", q: "none" },
      { d: 26, a: -612.3, t: "DELTA AIR LINES 0061188274410 ATLANTA GA", q: "none" },
      { d: 28, a: -1200, t: "WIRE OUT KESTREL MASTERING", q: "none" },
      { d: 30, a: -12, t: "MONTHLY SERVICE FEE", q: "none" },
    ],
  });

  // ---------------------------------------------------------------- decisions on holds

  const decide = (h: HoldItem, daysAgo: number, o: Partial<Pick<HoldItem, "decided_category" | "decided_bucket" | "decided_payee" | "decided_event">> & { detail?: string } = {}) => {
    h.status = "approved";
    h.decided_category = o.decided_category ?? h.suggested_category;
    h.decided_event = o.decided_event ?? h.suggested_event ?? "GENERAL";
    h.decided_bucket = o.decided_bucket ?? h.suggested_bucket ?? "";
    h.decided_payee = o.decided_payee ?? h.suggested_payee ?? "";
    h.decided_memo = buildMemo({
      event: h.decided_event,
      bucket: h.decided_bucket,
      payee: h.decided_payee,
      detail: o.detail ?? periodLabel(P),
      bankText: h.bank_description,
    });
    h.decided_by = CPA;
    h.decided_at = at(ago(daysAgo), 16, 10 + (hash32(h.id, 2) % 40));
  };

  // Card: every hold decided. Coffee charges were confirmed by the client.
  const cardOverrides: [string, string, string, string, string][] = [
    ["LOW TIDE", "Meals", "MEALS", "Low Tide Coffee", "Rehearsal coffee and meals"],
    ["UBER", "Ground Transportation", "TRAVEL", "Uber", "Local rides"],
    ["SWEETWATER", "Equipment & Gear", "GEAR", "Sweetwater", "In-ear monitors"],
    ["SPLICE", "Software & Subscriptions", "SOFTWARE", "Splice", "Sample library"],
    ["META ADS", "Advertising & Promotion", "MARKETING", "Meta Ads", "Tour ticket push"],
    ["ACE HOTEL", "Lodging", "TRAVEL", "Ace Hotel", "Press days"],
    ["APPLE.COM", "Software & Subscriptions", "SOFTWARE", "Apple", "iCloud storage"],
    ["DELTA", "Airfare", "TRAVEL", "Delta", "BNA to JFK"],
    ["LYFT", "Ground Transportation", "TRAVEL", "Lyft", "Airport ride"],
  ];
  for (const h of mCard.holds) {
    const o = cardOverrides.find(([needle]) => h.bank_description.includes(needle));
    decide(h, 5, o ? { decided_category: o[1], decided_bucket: o[2], decided_payee: o[3], detail: o[4] } : {});
  }

  // ---------------------------------------------------------------- Claude for Chrome batches

  const batchesFor = (a: Account, holds: HoldItem[], statuses: ("verified" | "approved" | "draft")[]) => {
    const e = entityOf(a);
    const size = e.posting_rules.batch_size;
    const ordered = [...holds].sort((x, y) => x.txn_date.localeCompare(y.txn_date));
    for (let i = 0, n = 0; i < ordered.length; i += size, n++) {
      const chunk = ordered.slice(i, i + size);
      const status = statuses[n] ?? "draft";
      const batch = add("qbo_action_batches", {
        id: seedId(`batch:${a.id}:${P}:${n + 1}`),
        entity_id: e.id,
        account_id: a.id,
        period: P,
        batch_no: n + 1,
        status,
        control_count: chunk.length,
        control_sum_cents: chunk.reduce((s, h) => s + h.amount_cents, 0),
        approved_by: status === "draft" ? null : CPA,
        approved_at: status === "draft" ? null : at(ago(4), 17, 2),
        started_at: status === "verified" ? at(ago(3), 10, 15) : null,
        verified_at: status === "verified" ? at(ago(3), 10, 41) : null,
        verified_by: status === "verified" ? CPA : null,
        verification_note:
          status === "verified"
            ? `Run report pasted back: ${chunk.length} of ${chunk.length} lines categorized, control total ${formatUsd(chunk.reduce((s, h) => s + h.amount_cents, 0))} matched. No stops.`
            : null,
        created_at: at(ago(4), 16, 55),
      });
      chunk.forEach((h, k) => {
        add("qbo_action_items", {
          id: seedId(`item:${batch.id}:${k + 1}`),
          batch_id: batch.id,
          entity_id: e.id,
          hold_item_id: h.id,
          statement_line_id: h.statement_line_id,
          seq: k + 1,
          match_date: h.txn_date,
          match_amount_cents: h.amount_cents,
          match_description: h.bank_description,
          target_category: h.decided_category!,
          memo: h.decided_memo ?? "",
          payee_blank: e.posting_rules.blank_vendor_on_feed,
          payee: e.posting_rules.blank_vendor_on_feed ? null : h.decided_payee,
          status: status === "verified" ? "done" : "pending",
        });
        h.status = status === "verified" ? "posted" : status === "approved" ? "batched" : "approved";
      });
    }
  };
  batchesFor(musicCard, mCard.holds, ["verified", "approved"]);

  // Checking: a first pass through the queue. Rule-backed lines approved, the rest still open.
  for (const needle of ["DISTROKID", "GOOGLE *WORKSPACE"]) decide(mChk.hold(needle), 2);
  // Touring: the crew payroll rule match is approved and waiting to be batched.
  decide(tChk.hold("GUSTO PAYROLL TOUR CREW"), 2, { decided_event: "FALL TOUR", detail: "Tour payroll 2" });

  // ---------------------------------------------------------------- reconciled accounts

  const verify = (m: MonthResult, daysAgo: number) => {
    m.ap.recon_status = "verified";
    m.ap.recon_verified_at = at(ago(daysAgo), 11, 20);
    m.ap.recon_verified_by = CPA;
    m.ap.recon_note = "QBO reconcile screen showed $0.00 difference. No adjustments. Screenshot attached.";
    m.ap.qbo_fingerprint = fingerprintRegister(m.txns);
    for (const t of m.txns) if (!t.is_voided) t.cleared_status = "reconciled";
  };
  verify(mSav, 8);
  verify(sChk, 7);
  verify(lChk, 9);
  verify(lCard, 9);

  // ---------------------------------------------------------------- client and internal questions

  let qNo = 0;
  const question = (row: Omit<NewRow<"open_questions">, "client_id" | "question_no" | "created_by">) =>
    add("open_questions", {
      id: seedId(`question:${qNo + 1}`),
      client_id: mv.id,
      question_no: ++qNo,
      created_by: CPA,
      created_at: at(ago(10), 15, 0),
      ...row,
    });
  const route = (h: HoldItem, status: "client_question" | "internal_question") => {
    h.status = status;
  };

  const exportId = seedId("qexport:1");
  const sentAt = at(ago(9), 16, 30);
  const venmo = [mChk.hold("VENMO", 0), mChk.hold("VENMO", 1), mChk.hold("VENMO", 2)];
  venmo.forEach((h) => route(h, "client_question"));
  const q1 = question({
    entity_id: music.id,
    audience: "client",
    category: "personal_owner",
    question_text: `Three Venmo payments to J. Halvorsen from Operating Checking total ${formatUsd(c(3300))}. What were these for, and were they business or personal?`,
    internal_context: "If personal, book by what was bought per this entity's convention, not to Owner Draws by default. Check for a 1099 if this is a contractor.",
    hold_item_ids: venmo.map((h) => h.id),
    amount_cents: c(-3300),
    period: P,
    status: "open",
    first_sent_at: sentAt,
    last_sent_at: sentAt,
    times_sent: 1,
    last_export_id: exportId,
  });
  const wire = mChk.hold("MERIDIAN STAGECRAFT");
  route(wire, "client_question");
  const q2 = question({
    entity_id: music.id,
    audience: "client",
    category: "card_bank_charges",
    question_text: `What was the ${formatUsd(c(32500))} wire to Meridian Stagecraft Ltd on ${formatDate(wire.txn_date, { year: true })} for? Please send the invoice.`,
    internal_context: "Over the $25,000 stop threshold with no document. Possibly a tour production deposit paid from the wrong entity.",
    hold_item_ids: [wire.id],
    amount_cents: wire.amount_cents,
    period: P,
    status: "open",
    first_sent_at: sentAt,
    last_sent_at: sentAt,
    times_sent: 1,
    last_export_id: exportId,
  });
  const coffee = mCard.holds.filter((h) => h.bank_description.includes("LOW TIDE"));
  const q3 = question({
    entity_id: music.id,
    audience: "client",
    category: "card_bank_charges",
    question_text: `${["No", "One", "Two", "Three", "Four", "Five", "Six"][coffee.length] ?? coffee.length} charges at Low Tide Coffee Roasters on the Business Card total ${formatUsd(Math.abs(coffee.reduce((s, h) => s + h.amount_cents, 0)))}. Are these business meals?`,
    hold_item_ids: coffee.map((h) => h.id),
    amount_cents: coffee.reduce((s, h) => s + h.amount_cents, 0),
    period: P,
    status: "answered",
    first_sent_at: sentAt,
    last_sent_at: sentAt,
    times_sent: 1,
    last_export_id: exportId,
    client_answer: "Yes, all business. Coffee and food for the band during rehearsals.",
    answered_at: at(ago(6), 9, 45),
    answer_source: "excel_import",
  });
  const ryman = tChk.hold("RYMAN PRESENTS");
  question({
    entity_id: touring.id,
    audience: "client",
    category: "documents_needed",
    question_text: `Please send the signed settlement for the Nashville show. A ${formatUsd(c(31000))} wire from Ryman Presents arrived on ${formatDate(ryman.txn_date, { year: true })} and we need the settlement to tie it out.`,
    hold_item_ids: [ryman.id],
    amount_cents: ryman.amount_cents,
    period: P,
    status: "draft",
    created_at: at(ago(2), 11, 0),
  });
  const advance = mChk.hold("BLUE HERON RECORDS ADVANCE");
  route(advance, "internal_question");
  question({
    entity_id: music.id,
    audience: "internal",
    category: "settlements",
    question_text: `${formatUsd(c(18000))} from Blue Heron Records on ${formatDate(advance.txn_date, { year: true })}: confirm against the recording agreement whether this is the second advance installment before booking to Label Advances (Recoupable).`,
    internal_context: "Agreement schedule shows installments on delivery of masters. Do not ask the client until the agreement has been checked.",
    hold_item_ids: [advance.id],
    amount_cents: advance.amount_cents,
    period: P,
    status: "open",
    created_at: at(ago(2), 11, 5),
  });
  const irs = mChk.hold("IRS USATAXPYMT");
  route(irs, "internal_question");
  question({
    entity_id: music.id,
    audience: "internal",
    category: "tax_withholding",
    question_text: `${formatUsd(c(4500))} EFTPS payment on ${formatDate(irs.txn_date, { year: true })}: confirm the form and quarter. It may be the owner's personal estimate paid from the LLC.`,
    internal_context: "If it is a personal 1040-ES payment, it is a distribution, not a business expense.",
    hold_item_ids: [irs.id],
    amount_cents: irs.amount_cents,
    period: P,
    status: "open",
    created_at: at(ago(2), 11, 8),
  });
  const q7 = question({
    entity_id: music.id,
    audience: "client",
    category: "bank_deposits",
    question_text: `What was the ${formatUsd(c(5000))} deposit on ${formatDate(day(P1, 14), { year: true })} for?`,
    hold_item_ids: [],
    amount_cents: c(5000),
    period: P1,
    status: "answered",
    first_sent_at: at(ago(40), 16, 0),
    last_sent_at: at(ago(40), 16, 0),
    times_sent: 1,
    client_answer: "Refund of the festival deposit from Tidewater Fest after the date was cancelled.",
    answered_at: at(ago(36), 10, 0),
    answer_source: "manual",
    created_at: at(ago(41), 15, 0),
  });
  const q8 = question({
    entity_id: touring.id,
    audience: "client",
    category: "settlements",
    question_text: `The Minneapolis settlement shows ${formatUsd(c(27810))} due but ${formatUsd(c(27310))} arrived. Do you know why it is ${formatUsd(c(500))} short?`,
    hold_item_ids: [],
    amount_cents: c(-500),
    period: P,
    status: "superseded",
    first_sent_at: sentAt,
    last_sent_at: sentAt,
    times_sent: 1,
    last_export_id: exportId,
  });
  const q9 = question({
    entity_id: touring.id,
    audience: "client",
    category: "settlements",
    question_text: `The Minneapolis deposit from Northstar Concerts is ${formatUsd(c(500))} less than the signed settlement (${formatUsd(c(27810))} due, ${formatUsd(c(27310))} received). Can your agent ask the promoter for the missing ${formatUsd(c(500))} or a revised settlement?`,
    internal_context: "Likely an unlisted runner or catering charge. Do not write it off. Keep the variance open until a revised settlement or the cash arrives.",
    hold_item_ids: [],
    amount_cents: c(-500),
    period: P,
    status: "open",
    first_sent_at: at(ago(3), 12, 0),
    last_sent_at: at(ago(3), 12, 0),
    times_sent: 1,
    created_at: at(ago(3), 11, 50),
  });
  q8.superseded_by = q9.id;

  const emailOpenItems = add("email_logs", {
    id: seedId("email:open-items"),
    client_id: mv.id,
    kind: "open_items",
    to_emails: [mv.primary_contact_email!],
    cc_emails: [mv.manager_email!, mv.bookkeeper_email!],
    subject: `Marlowe Vance: open items for ${periodLabel(P, { long: true })}`,
    body: `Hi Marlowe,\n\nAttached are the open items we need to finish ${periodLabel(P, { long: true })}. Please type your answers in the Client Response column and send the file back.\n\nThank you,\nZEMA Finance`,
    attachment_names: [`MV_Open-Items_${P}.xlsx`],
    provider: "simulated",
    status: "simulated",
    approved_by: CPA,
    sent_at: sentAt,
  });
  add("question_exports", {
    id: exportId,
    client_id: mv.id,
    file_name: `MV_Open-Items_${P}.xlsx`,
    question_ids: [q1.id, q2.id, q3.id, q8.id],
    sent_at: sentAt,
    sent_to: emailOpenItems.to_emails,
    created_by: CPA,
    created_at: sentAt,
  });
  void q7;

  // ---------------------------------------------------------------- show settlements & withholding

  const settlement = (key: string, row: Omit<NewRow<"show_settlements">, "entity_id">) => {
    const net = netPerSettlement({ gross_guarantee_cents: row.gross_guarantee_cents ?? 0, overage_cents: row.overage_cents ?? 0, deductions: row.deductions ?? [] });
    const matched = row.matched_deposit_cents ?? null;
    return add("show_settlements", {
      id: seedId(`settlement:${key}`),
      entity_id: touring.id,
      currency: "USD",
      expected_account_id: tourChk.id,
      net_per_settlement_cents: net,
      variance_cents: matched === null ? null : matched - net,
      created_at: at(ago(20)),
      ...row,
    });
  };
  const dep = (text: string) => tChk.line(text);

  settlement("chicago", {
    show_date: day(P1, 30),
    venue: "The Lantern Ballroom",
    city: "Chicago",
    region: "IL",
    promoter: "Lantern Live Presents",
    gross_guarantee_cents: c(45000),
    overage_cents: c(3500),
    deductions: [
      { label: "Agency commission (10%)", kind: "agency_commission", amount_cents: c(4850) },
      { label: "Production reimbursement", kind: "production", amount_cents: c(2400) },
    ],
    matched_statement_line_id: dep("LANTERN LIVE").id,
    matched_deposit_cents: c(41250),
    status: "matched",
  });
  const mpls = settlement("minneapolis", {
    show_date: day(P, 1),
    venue: "Northstar Theatre",
    city: "Minneapolis",
    region: "MN",
    promoter: "Northstar Concerts",
    gross_guarantee_cents: c(32000),
    overage_cents: 0,
    deductions: [
      { label: "Agency commission (10%)", kind: "agency_commission", amount_cents: c(3200) },
      { label: "MN nonresident entertainer tax (2%)", kind: "withholding", amount_cents: c(640) },
      { label: "Venue catering", kind: "venue_costs", amount_cents: c(350) },
    ],
    matched_statement_line_id: dep("NORTHSTAR CONCERTS").id,
    matched_deposit_cents: c(27310),
    status: "variance",
    notes: "Deposit is $500.00 short of the signed settlement. Revised settlement requested from the promoter.",
  });
  const oak = settlement("oakland", {
    show_date: day(P, 5),
    venue: "Fox Theater",
    city: "Oakland",
    region: "CA",
    promoter: "Golden State Entertainment",
    gross_guarantee_cents: c(60000),
    overage_cents: c(5000),
    deductions: [
      { label: "Agency commission (10%)", kind: "agency_commission", amount_cents: c(6500) },
      { label: "CA nonresident withholding (7%)", kind: "withholding", amount_cents: c(4550) },
      { label: "Production reimbursement", kind: "production", amount_cents: c(2250) },
    ],
    matched_statement_line_id: dep("GOLDEN STATE ENT").id,
    matched_deposit_cents: c(51700),
    status: "matched",
  });
  const tor = settlement("toronto", {
    show_date: day(P, 12),
    venue: "Massey Hall",
    city: "Toronto",
    region: "ON",
    promoter: "Maple Leaf Touring",
    gross_guarantee_cents: c(26000),
    overage_cents: 0,
    deductions: [
      { label: "Agency commission (10%)", kind: "agency_commission", amount_cents: c(2600) },
      { label: "Canada Reg 105 withholding (15%)", kind: "withholding", amount_cents: c(3900) },
    ],
    notes: "Settled in USD. Net here reflects the 15% Reg 105 withholding. Deposit is $50.00 over because the promoter rounded the FX conversion.",
    matched_statement_line_id: dep("MAPLE LEAF TOURING").id,
    matched_deposit_cents: c(19550),
    status: "variance",
  });
  settlement("nashville", {
    show_date: day(P, 22),
    venue: "Ryman Auditorium",
    city: "Nashville",
    region: "TN",
    promoter: "Ryman Presents",
    gross_guarantee_cents: 0,
    overage_cents: 0,
    deductions: [],
    status: "awaiting_settlement",
    notes: "A $31,000.00 wire arrived but the signed settlement has not been received. Nothing is matched until it is.",
  });
  settlement("atlanta", {
    show_date: addDays(today, -16),
    venue: "The Tabernacle",
    city: "Atlanta",
    region: "GA",
    promoter: "Peachtree Live",
    gross_guarantee_cents: c(28000),
    overage_cents: 0,
    deductions: [{ label: "Agency commission (10%)", kind: "agency_commission", amount_cents: c(2800) }],
    status: "awaiting_deposit",
    notes: "Settlement signed. No deposit yet.",
  });

  const withholding = (key: string, row: Omit<NewRow<"withholding_items">, "entity_id">) =>
    add("withholding_items", { id: seedId(`wh:${key}`), entity_id: touring.id, created_at: at(ago(20)), ...row });
  const taxYear = Number(P.slice(0, 4));
  withholding("ca", { settlement_id: oak.id, jurisdiction: "California", form: "592-B", tax_year: taxYear, show_date: oak.show_date, payer: "Golden State Entertainment", gross_cents: c(65000), withheld_cents: c(4550), certificate_status: "requested", requested_on: ago(12), notes: "Promoter issues 592-B in January." });
  withholding("mn", { settlement_id: mpls.id, jurisdiction: "Minnesota", form: "ETR / 1099", tax_year: taxYear, show_date: mpls.show_date, payer: "Northstar Concerts", gross_cents: c(32000), withheld_cents: c(640), certificate_status: "not_requested", notes: "2% nonresident entertainer tax. Claimed on the MN nonresident return." });
  withholding("ca-nr4", { settlement_id: tor.id, jurisdiction: "Canada", form: "NR4 / Reg 105", tax_year: taxYear, show_date: tor.show_date, payer: "Maple Leaf Touring", gross_cents: c(26000), withheld_cents: c(3900), certificate_status: "requested", requested_on: ago(8), notes: "Reg 105 waiver was not filed in time. Recover through a Canadian return or as a US foreign tax credit." });
  withholding("uk", { jurisdiction: "United Kingdom", form: "FEU", tax_year: taxYear, show_date: addMonths(P, -2) + "-18", payer: "Kingsway Live Ltd", gross_cents: c(38000), withheld_cents: c(7600), certificate_status: "received", requested_on: ago(70), received_on: ago(31), notes: "FEU certificate on file. Claim as a foreign tax credit." });
  withholding("ca-prior", { jurisdiction: "California", form: "592-B", tax_year: taxYear - 1, payer: "Bayview Amphitheatre", gross_cents: c(42000), withheld_cents: c(2940), certificate_status: "applied_to_return", requested_on: `${taxYear}-01-20`, received_on: `${taxYear}-02-11`, applied_on: `${taxYear}-04-10`, notes: `Applied on the ${taxYear - 1} CA nonresident return.` });

  // ---------------------------------------------------------------- label advance guardrail

  for (const f of detectLabelAdvances(tChk.txns, coaOf(touring))) {
    add("hygiene_alerts", {
      id: seedId(`alert:advance:${f.txn.id}`),
      entity_id: touring.id,
      account_id: tourChk.id,
      period: P,
      kind: "label_advance_as_income",
      severity: "critical",
      title: `Label advance booked as income: ${formatUsd(f.txn.amount_cents)}`,
      detail: f.reason,
      qbo_transaction_ids: [f.txn.id],
      amount_cents: f.txn.amount_cents,
      created_at: tChk.ap.tieout_run_at!,
    });
    add("proposed_adjustments", {
      id: seedId(`adj:advance:${f.txn.id}`),
      entity_id: touring.id,
      period: P,
      qbo_row_ref: f.txn.row_ref,
      txn_date: f.txn.txn_date,
      description: "Reclass Blue Heron Records tour support from income to liabilities",
      from_account: f.txn.category!,
      to_account: f.liability_account,
      amount_cents: f.txn.amount_cents,
      reason: f.reason,
      source: "guardrail",
      created_at: tChk.ap.tieout_run_at!,
    });
  }

  // ---------------------------------------------------------------- closed-period drift (the $250.00)

  const tourPrior = data.account_periods.find((x) => x.account_id === tourChk.id && x.period === P1)!;
  add("hygiene_alerts", {
    id: seedId("alert:drift:tour"),
    entity_id: touring.id,
    account_id: tourChk.id,
    period: P1,
    kind: "closed_period_drift",
    severity: "critical",
    title: `${periodLabel(P1)} changed after it was reconciled: ${formatUsd(c(-250))}`,
    detail: `Main Checking for ${periodLabel(P1, { long: true })} was verified at $0.00 on ${formatDate(tourPrior.recon_verified_at!.slice(0, 10), { year: true })}. The latest QBO export shows the Roadrunner Coach Leasing payment changed from ${formatUsd(c(-14200))} to ${formatUsd(c(-14450))} afterward. That is the ${formatUsd(c(250))} unexplained difference in ${periodLabel(P)}. Restore the original amount in QBO. Do not adjust ${periodLabel(P)} to absorb it.`,
    amount_cents: c(-250),
    created_at: tChk.ap.tieout_run_at!,
  });

  // ---------------------------------------------------------------- intercompany

  add("intercompany_pairs", {
    id: seedId("ic:1"),
    client_id: mv.id,
    period: P,
    from_entity_id: music.id,
    to_entity_id: touring.id,
    from_account_id: musicChk.id,
    to_account_id: tourChk.id,
    from_statement_line_id: mChk.line("...1476 VANCE TOURING").id,
    to_statement_line_id: tChk.line("...4471 VANCE MUSIC").id,
    txn_date: day(P, 24),
    amount_cents: c(2400),
    kind: "transfer",
    status: "suggested",
    detected_by: "auto",
    note: "Transfer from MV Music to MV Touring. Same amount, same day, each side names the other account.",
    created_at: tChk.ap.tieout_run_at!,
  });
  add("intercompany_pairs", {
    id: seedId("ic:2"),
    client_id: mv.id,
    period: P1,
    from_entity_id: music.id,
    to_entity_id: touring.id,
    from_account_id: musicChk.id,
    to_account_id: tourChk.id,
    txn_date: day(P1, 8),
    amount_cents: c(15000),
    kind: "transfer",
    status: "confirmed",
    detected_by: "auto",
    note: "Tour float advanced by MV Music.",
    created_at: at(day(P, 6)),
  });
  add("intercompany_pairs", {
    id: seedId("ic:3"),
    client_id: mv.id,
    period: P1,
    from_entity_id: touring.id,
    to_entity_id: music.id,
    from_account_id: tourChk.id,
    to_account_id: musicCard.id,
    txn_date: day(P1, 19),
    amount_cents: c(1840.6),
    kind: "card_payment",
    status: "confirmed",
    detected_by: "manual",
    note: "MV Touring paid the MV Music card for tour merch samples.",
    created_at: at(day(P, 6)),
  });
  add("intercompany_pairs", {
    id: seedId("ic:4"),
    client_id: mv.id,
    period: P1,
    from_entity_id: music.id,
    to_entity_id: studio.id,
    from_account_id: musicChk.id,
    to_account_id: studioChk.id,
    txn_date: day(P1, 3),
    amount_cents: c(6000),
    kind: "paid_on_behalf",
    status: "confirmed",
    detected_by: "manual",
    note: "MV Music covered the studio console deposit.",
    created_at: at(day(P, 6)),
  });

  // ---------------------------------------------------------------- loan

  const loanStart = `${addMonths(P, -20)}-15`;
  const loan = add("loan_schedules", {
    id: seedId("loan:console"),
    entity_id: studio.id,
    name: "Console and outboard equipment loan",
    lender: "Harbor Equipment Finance",
    original_principal_cents: c(96_000),
    annual_rate_bps: 675,
    term_months: 60,
    first_payment_date: loanStart,
    payment_cents: loanPmt,
    liability_account: "Equipment Loan Payable",
    interest_account: "Interest Expense",
    payment_account_id: studioChk.id,
    match_pattern: "HARBOR EQUIPMENT FINANCE",
    notes: "60 months at 6.75%. Each payment must be split between principal and interest.",
    created_at: at(ago(300)),
  });
  for (const row of amortize(loan)) {
    const inClose = periodOf(row.due_date) === P;
    const check = inClose ? checkLoanSplit(row, loan, sChk.txns, today) : null;
    const past = row.due_date <= today;
    add("loan_payments", {
      id: seedId(`loanpmt:${row.seq}`),
      loan_id: loan.id,
      entity_id: studio.id,
      ...row,
      qbo_row_ref: check ? check.qbo_row_ref : past ? `TD-${1200 + row.seq}` : null,
      qbo_principal_cents: check ? check.qbo_principal_cents : past ? row.principal_cents : null,
      qbo_interest_cents: check ? check.qbo_interest_cents : past ? row.interest_cents : null,
      status: check ? check.status : past ? "matched" : "scheduled",
    });
    if (check && check.status === "split_mismatch") {
      const txn = sChk.txn("HARBOR EQUIPMENT FINANCE");
      add("hygiene_alerts", {
        id: seedId("alert:loan"),
        entity_id: studio.id,
        account_id: studioChk.id,
        period: P,
        kind: "loan_split_mismatch",
        severity: "warn",
        title: `Loan payment not split: ${formatUsd(row.interest_cents)} of interest booked to principal`,
        detail: `QBO row ${txn.row_ref} books the full ${formatUsd(row.payment_cents)} payment to Equipment Loan Payable. Per the amortization schedule, payment ${row.seq} is ${formatUsd(row.principal_cents)} principal and ${formatUsd(row.interest_cents)} interest.`,
        qbo_transaction_ids: [txn.id],
        amount_cents: row.interest_cents,
        created_at: sChk.ap.tieout_run_at!,
      });
      add("proposed_adjustments", {
        id: seedId("adj:loan"),
        entity_id: studio.id,
        period: P,
        qbo_row_ref: txn.row_ref,
        txn_date: txn.txn_date,
        description: `Split loan payment ${row.seq}: move interest out of principal`,
        from_account: "Equipment Loan Payable",
        to_account: "Interest Expense",
        amount_cents: row.interest_cents,
        reason: `Amortization schedule for payment ${row.seq}: ${formatUsd(row.principal_cents)} principal, ${formatUsd(row.interest_cents)} interest. QBO booked the whole payment to the loan.`,
        source: "loan",
        created_at: sChk.ap.tieout_run_at!,
      });
    }
  }

  // ---------------------------------------------------------------- other proposed adjustments

  const cardAsExpense = mChk.txn("MERIDIAN CARD AUTOPAY");
  add("proposed_adjustments", {
    id: seedId("adj:cardpay"),
    entity_id: music.id,
    period: P,
    qbo_row_ref: cardAsExpense.row_ref,
    txn_date: cardAsExpense.txn_date,
    description: "Recode card autopay from expense to a transfer to the card",
    from_account: "Advertising & Promotion",
    to_account: "Meridian Business Card (2055)",
    amount_cents: c(4300),
    reason: `QBO row ${cardAsExpense.row_ref} is the Meridian card autopay booked to Advertising & Promotion. The underlying charges are already expensed on the card, so this double counts ${formatUsd(c(4300))}.`,
    source: "tieout",
    created_at: mChk.ap.tieout_run_at!,
  });
  add("proposed_adjustments", {
    id: seedId("adj:prior"),
    entity_id: music.id,
    period: P1,
    qbo_row_ref: "TD-1988",
    txn_date: day(P1, 14),
    description: "Recode festival deposit refund out of income",
    from_account: "Touring Income",
    to_account: "Tour Production",
    amount_cents: c(5000),
    reason: "Client confirmed this was a refund of the Tidewater Fest deposit, not new income (client item 7).",
    source: "client_answer",
    status: "posted",
    decided_by: CPA,
    decided_at: at(ago(35), 10, 30),
    created_at: at(ago(36), 10, 5),
  });

  // ---------------------------------------------------------------- versioned drafts

  const txnByLine = (m: MonthResult) => {
    const map = new Map<ID, QboTransaction>();
    for (const match of data.reconciliation_matches) {
      if (match.account_period_id !== m.ap.id || !match.statement_line_id || !match.qbo_transaction_id) continue;
      const t = m.txns.find((x) => x.id === match.qbo_transaction_id);
      if (t) map.set(match.statement_line_id, t);
    }
    return map;
  };
  const musicLines = [...mChk.lines, ...mCard.lines, ...mSav.lines];
  const musicTxnMap = new Map<ID, QboTransaction>([...txnByLine(mChk), ...txnByLine(mCard), ...txnByLine(mSav)]);
  const draft2Lines = currentCategorization(music.id, musicLines, [...mChk.holds, ...mCard.holds], musicTxnMap);
  // Draft 1 was taken before the client answered the coffee question and before two recodes.
  const draft1Lines = draft2Lines.map((l) => {
    if (l.description.includes("LOW TIDE") && l.category === "Meals") return { ...l, category: "Unclassified / Hold", bucket: "" };
    if (l.description.includes("SWEETWATER SOUND") && l.amount_cents === c(-2150)) return { ...l, category: "Office Supplies", bucket: "OFFICE" };
    if (l.description.includes("SPLICE")) return { ...l, category: "Unclassified / Hold", bucket: "" };
    return l;
  });
  const snap = (no: number, label: string, lines: typeof draft2Lines, daysAgo: number) => {
    const s = add("draft_snapshots", {
      id: seedId(`draft:${music.id}:${P}:${no}`),
      entity_id: music.id,
      period: P,
      draft_no: no,
      label,
      line_count: lines.length,
      totals: totalsByCategory(lines),
      created_by: CPA,
      created_at: at(ago(daysAgo), 17, 30),
    });
    lines.forEach((l, i) => add("draft_snapshot_lines", { id: seedId(`draftline:${s.id}:${i}`), snapshot_id: s.id, ...l }));
    return s;
  };
  const d1 = snap(1, "First pass after tie-out", draft1Lines, 8);
  const d2 = snap(2, "After client answers", draft2Lines, 5);
  diffDrafts(music.id, P, draft1Lines, draft2Lines).forEach((ch, i) =>
    add("change_logs", { id: seedId(`change:${d2.id}:${i}`), from_snapshot_id: d1.id, to_snapshot_id: d2.id, created_at: d2.created_at, ...ch }),
  );

  // ---------------------------------------------------------------- financial reports (from QBO exports)

  type PnlRow = [section: string, name: string, month: number, prior: number, ytd: number, project?: string];
  type BsRow = [section: string, name: string, now: number | "plug", prior: number | "plug", interco?: boolean];
  const reportDoc = (e: Entity, p: Period, kind: "qbo_pnl" | "qbo_balance_sheet") =>
    add("documents", {
      id: seedId(`doc:${kind}:${e.id}:${p}`),
      client_id: e.client_id,
      entity_id: e.id,
      period: p,
      doc_type: kind,
      file_name: `${e.short_name.replace(/\s+/g, "-")}_${kind === "qbo_pnl" ? "Profit-and-Loss" : "Balance-Sheet"}_${p}.csv`,
      mime_type: "text/csv",
      size_bytes: 4_200 + (hash32(e.id + p + kind, 4) % 3_000),
      sha256: fakeSha(`${kind}:${e.id}:${p}`),
      storage_path: `${e.client_id}/${e.id}/${p}/${kind}.csv`,
      parse_status: "parsed",
      parse_summary: { parser: "csv" },
      uploaded_by: CPA,
      uploaded_at: at(p === P ? ago(9) : addDays(packageDueOn(p, e), -4), 13, 0),
    });
  const qboBal = (a: Account, p: Period) => data.account_periods.find((x) => x.account_id === a.id && x.period === p)?.qbo_balance_cents ?? 0;

  const reports = (e: Entity, pnl: PnlRow[], bs: (p: Period) => BsRow[]) => {
    for (const [p, idx] of [[P, 0], [P1, 1]] as const) {
      const pd = reportDoc(e, p, "qbo_pnl");
      pnl.forEach(([section, name, month, prior, ytd, project], i) =>
        add("report_lines", {
          id: seedId(`rl:pnl:${e.id}:${p}:${i}`),
          entity_id: e.id,
          period: p,
          report: "pnl",
          section,
          account_name: name,
          amount_cents: c(idx === 0 ? month : prior),
          ytd_cents: c(idx === 0 ? ytd : ytd - month),
          project: project ?? null,
          sort_order: i,
          document_id: pd.id,
        }),
      );
      const bd = reportDoc(e, p, "qbo_balance_sheet");
      const rows = bs(p);
      const val = (r: BsRow) => (idx === 0 ? r[2] : r[3]);
      const sum = (section: string) => rows.filter((r) => r[0] === section && val(r) !== "plug").reduce((s, r) => s + c(val(r) as number), 0);
      const plug = sum("Assets") - sum("Liabilities") - sum("Equity");
      rows.forEach((r, i) =>
        add("report_lines", {
          id: seedId(`rl:bs:${e.id}:${p}:${i}`),
          entity_id: e.id,
          period: p,
          report: "balance_sheet",
          section: r[0],
          account_name: r[1],
          amount_cents: val(r) === "plug" ? plug : c(val(r) as number),
          ytd_cents: null,
          is_intercompany: Boolean(r[4]),
          sort_order: i,
          document_id: bd.id,
        }),
      );
    }
  };
  const bal = (a: Account, p: Period) => qboBal(a, p) / 100;

  reports(
    music,
    [
      ["Income", "Royalty Income", 15630, 13890, 171400],
      ["Income", "Streaming Income", 4812.33, 5104.2, 58920.4],
      ["Income", "Sync Licensing Income", 25000, 0, 61500],
      ["Income", "Merchandise Income", 3240, 2985, 34110],
      ["Cost of Goods Sold", "Commissions", 1785, 1420, 18905],
      ["Expenses", "Payroll Expenses", 17675.61, 17590.2, 193180.5],
      ["Expenses", "Rent", 3200, 3200, 35200],
      ["Expenses", "Legal & Professional", 4300, 1100, 21650],
      ["Expenses", "Advertising & Promotion", 6269, 2140, 24880],
      ["Expenses", "Contract Labor", 950, 2400, 19300],
      ["Expenses", "Insurance", 640, 640, 7040],
      ["Expenses", "Lodging", 842.1, 0, 6120.4],
      ["Expenses", "Airfare", 318.44, 912.3, 7480.1],
      ["Expenses", "Equipment & Gear", 289.5, 1204.8, 9310.6],
      ["Expenses", "Meals", 61.75, 148.2, 1904.3],
      ["Expenses", "Shipping & Postage", 76.14, 0, 612.9],
      ["Other Income", "Interest Income", 31.18, 30.92, 338.4],
    ],
    (p) => [
      ["Assets", "Operating Checking (4471)", bal(musicChk, P), bal(musicChk, P1)],
      ["Assets", "Reserve Savings (9902)", bal(musicSav, P), bal(musicSav, P1)],
      ["Assets", "Due from MV Touring", 15000, 15000, true],
      ["Assets", "Due from Slow Tide", 6000, 6000, true],
      ["Liabilities", "Meridian Business Card (2055)", -bal(musicCard, P), -bal(musicCard, P1)],
      ["Liabilities", "Label Advances (Recoupable)", 40000, 40000],
      ["Equity", "Owner Contributions", 120000, 120000],
      ["Equity", "Owner Draws", -84000, -78000],
      ["Equity", p === P ? "Retained Earnings" : "Retained Earnings", "plug", "plug"],
    ],
  );
  reports(
    touring,
    [
      ["Income", "Touring Income", 214810, 188400, 1204300, "Fall Tour"],
      ["Income", "Merchandise Income", 18420, 16950, 96340, "Fall Tour"],
      ["Cost of Goods Sold", "Crew & Musicians", 45730, 44100, 268900, "Fall Tour"],
      ["Cost of Goods Sold", "Tour Production", 38650, 35200, 221400, "Fall Tour"],
      ["Cost of Goods Sold", "Commissions", 21481, 18840, 120430, "Fall Tour"],
      ["Expenses", "Lodging", 12840, 11920, 71250, "Fall Tour"],
      ["Expenses", "Airfare", 8420, 9310, 48100, "Fall Tour"],
      ["Expenses", "Ground Transportation", 3180, 2890, 17640, "Fall Tour"],
      ["Expenses", "Meals", 4210, 3980, 22870, "Fall Tour"],
      ["Expenses", "Insurance", 1850, 1850, 20350],
      ["Expenses", "Legal & Professional", 2400, 1200, 16800],
      ["Expenses", "Bank Fees", 15, 15, 165],
    ],
    () => [
      ["Assets", "Main Checking (1476)", bal(tourChk, P), bal(tourChk, P1)],
      ["Assets", "Parallel Wallet (6617)", 18245.9, 18245.9],
      ["Assets", "Withholding Tax Receivable", 16690, 7600],
      ["Liabilities", "Meridian Tour Card (8830)", 7814.9, 3980.45],
      ["Liabilities", "Due to MV Music", 15000, 15000, true],
      ["Liabilities", "Label Advances (Recoupable)", 0, 0],
      ["Equity", "Owner Contributions", 50000, 50000],
      ["Equity", "Owner Draws", -30000, -30000],
      ["Equity", "Retained Earnings", "plug", "plug"],
    ],
  );
  reports(
    studio,
    [
      ["Income", "Studio Rental Income", 10075, 9240, 104860],
      ["Expenses", "Rent", 1850, 1850, 20350],
      ["Expenses", "Utilities", 312.66, 298.4, 3410.2],
      ["Expenses", "Studio Supplies", 486.2, 212.9, 4980.3],
      ["Expenses", "Contract Labor", 940, 1100, 11840],
      ["Other Expenses", "Interest Expense", 0, 420.11, 4705.6],
    ],
    () => [
      ["Assets", "Studio Checking (3108)", bal(studioChk, P), bal(studioChk, P1)],
      ["Assets", "Studio Equipment", 112400, 112400],
      ["Liabilities", "Equipment Loan Payable", 67180.24, 69069.24],
      ["Liabilities", "Due to MV Music", 6000, 6000, true],
      ["Equity", "Owner Contributions", 40000, 40000],
      ["Equity", "Retained Earnings", "plug", "plug"],
    ],
  );
  reports(
    lark,
    [
      ["Income", "Design Services Income", 46800, 41250, 482300],
      ["Expenses", "Payroll Expenses", 23684.6, 23684.6, 260530.6],
      ["Expenses", "Rent", 4200, 4200, 46200],
      ["Expenses", "Software & Subscriptions", 174.99, 174.99, 1924.89],
      ["Expenses", "Advertising & Promotion", 540, 380, 4810],
      ["Expenses", "Insurance", 640, 640, 7040],
      ["Expenses", "Equipment & Gear", 312.4, 0, 3890.2],
      ["Expenses", "Meals", 86.2, 142.7, 1310.4],
      ["Expenses", "Office Supplies", 72.5, 64.1, 790.3],
      ["Expenses", "Bank Fees", 25, 25, 275],
    ],
    () => [
      ["Assets", "Business Checking (6034)", bal(larkChk, P), bal(larkChk, P1)],
      ["Assets", "Accounts Receivable", 38400, 42450],
      ["Liabilities", "Meridian Rewards Card (4418)", -bal(larkCard, P), -bal(larkCard, P1)],
      ["Liabilities", "Accounts Payable", 6120, 5480],
      ["Equity", "Owner Contributions", 25000, 25000],
      ["Equity", "Owner Draws", -96000, -88000],
      ["Equity", "Retained Earnings", "plug", "plug"],
    ],
  );

  // ---------------------------------------------------------------- packages & email

  const larkSent = at(ago(3), 15, 20);
  const pkgEmail = add("email_logs", {
    id: seedId("email:pkg:lark"),
    client_id: ld.id,
    kind: "package",
    to_emails: [ld.primary_contact_email!],
    cc_emails: [],
    subject: `Larkspur Design Co.: ${periodLabel(P, { long: true })} financial package`,
    body: `Hi Priya,\n\nAttached is the ${periodLabel(P, { long: true })} financial package for Larkspur Design Co.\n\nThank you,\nZEMA Finance`,
    attachment_names: [`Larkspur_Financial-Package_${P}.pdf`],
    provider: "simulated",
    status: "simulated",
    approved_by: CPA,
    sent_at: larkSent,
  });
  add("financial_packages", {
    id: seedId(`pkg:${lark.id}:${P}`),
    client_id: ld.id,
    entity_id: lark.id,
    scope: "entity",
    period: P,
    status: "sent",
    commentary: [
      `Revenue was ${formatUsd(c(46800))} for ${periodLabel(P, { long: true })}, up ${formatUsd(c(5550))} from the prior month on three client invoices collected.`,
      `Net income for the month was ${formatUsd(c(17064.31))}. Payroll is the largest cost at ${formatUsd(c(23684.6))}, unchanged from last month.`,
      `Cash in Business Checking ended at ${formatUsd(qboBal(larkChk, P))}. Receivables are ${formatUsd(c(38400))}, down ${formatUsd(c(4050))}.`,
      "Both accounts reconciled to the bank and card statements with no open items.",
    ],
    commentary_source: "manual",
    sections: { pnl: true, balance_sheet: true, project_pnl: false, cash_summary: true, open_items: true },
    to_emails: pkgEmail.to_emails,
    cc_emails: [],
    subject: pkgEmail.subject,
    body: pkgEmail.body,
    approved_by: CPA,
    sent_at: larkSent,
    email_log_id: pkgEmail.id,
    created_at: at(ago(4), 11, 0),
  });
  add("email_logs", {
    id: seedId("email:digest"),
    client_id: null,
    kind: "digest",
    to_emails: [DEMO_USER.email],
    cc_emails: [],
    subject: "ZEMA Close weekly digest",
    body: "Weekly digest of overdue reconciliations, missing statements and unanswered client items.",
    attachment_names: [],
    provider: "simulated",
    status: "simulated",
    approved_by: "Scheduled digest (enabled by the CPA in Settings)",
    sent_at: at(ago(5), 12, 0),
  });

  // ---------------------------------------------------------------- close periods for the close month

  for (const e of [music, touring, studio, lark, reyes]) {
    add("close_periods", {
      id: seedId(`cp:${e.id}:${P}`),
      entity_id: e.id,
      period: P,
      package_due_on: packageDueOn(P, e),
      package_sent_at: e.id === lark.id ? larkSent : null,
    });
  }
  // The wallet has no statement yet: it is the "Not Started" cell.
  add("account_periods", {
    id: seedId(`ap:${tourWallet.id}:${P}`),
    account_id: tourWallet.id,
    entity_id: touring.id,
    period: P,
    recon_due_on: reconDueOn(P, tourWallet, touring),
  });

  // Status is derived from facts, the same way the app does it.
  for (const ap of data.account_periods.filter((x) => x.period === P)) {
    const cp = data.close_periods.find((x) => x.entity_id === ap.entity_id && x.period === P);
    ap.status = deriveAccountStatus(accountFacts(ap, data.hold_items, data.qbo_action_batches, cp));
    if (ap.status === "approved_for_qbo") ap.recon_status = data.qbo_action_batches.some((b) => b.account_id === ap.account_id && b.period === P && b.status !== "verified") ? "not_ready" : "ready";
  }
  for (const cp of data.close_periods.filter((x) => x.period === P)) {
    const aps = data.account_periods.filter((x) => x.entity_id === cp.entity_id && x.period === P);
    cp.status = rollupStatus(aps.map((x) => x.status));
  }

  // ---------------------------------------------------------------- calendar

  const yr = Number(today.slice(0, 4));
  const cal = (title: string, date: ISODate, kind: "tax" | "reporting" | "custom", recurrence: "none" | "quarterly" | "annual", notes: string | null = null, clientId: ID | null = null) =>
    add("calendar_events", { id: seedId(`cal:${title}:${date}`), title, event_date: date, kind, recurrence, notes, client_id: clientId, created_at: at(ago(200)) });
  for (const y of [yr, yr + 1]) {
    cal("Q4 estimated tax payments due", `${y}-01-15`, "tax", "annual");
    cal("Forms 1099-NEC and W-2 due", `${y}-01-31`, "tax", "annual");
    cal("Partnership and S corporation returns due (1065, 1120-S)", `${y}-03-15`, "tax", "annual");
    cal("Individual returns and Q1 estimates due", `${y}-04-15`, "tax", "annual");
    cal("Q2 estimated tax payments due", `${y}-06-15`, "tax", "annual");
    cal("Extended 1065 and 1120-S returns due, Q3 estimates due", `${y}-09-15`, "tax", "annual");
    cal("Extended individual returns due", `${y}-10-15`, "tax", "annual");
  }
  cal("Request CA Form 592-B from Golden State Entertainment", addDays(today, 24), "tax", "none", "Needed for the CA nonresident return.", mv.id);
  cal("Fall tour wrap: final settlements due from promoters", addDays(today, 10), "reporting", "none", null, mv.id);
  cal("Larkspur year-end planning call", addDays(today, 6), "custom", "none", null, ld.id);

  // ---------------------------------------------------------------- usage, jobs, audit trail

  const usage = (client: ID, e: Entity, p: Period, task: Row<"llm_usage">["task"], model: string, input: number, output: number, cacheRead: number, daysAgo: number) => {
    const price = model.includes("opus") ? { i: 4, o: 20, r: 0.2 } : { i: 2, o: 10, r: 0.1 };
    add("llm_usage", {
      id: seedId(`usage:${e.id}:${p}:${task}:${input}`),
      client_id: client,
      entity_id: e.id,
      period: p,
      task,
      model,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_write_tokens: Math.round(cacheRead / 12),
      cost_micros: Math.round(input * price.i + output * price.o + cacheRead * price.r),
      created_at: at(ago(daysAgo), 13, 40),
    });
  };
  const SONNET = "claude-sonnet-5-5";
  const OPUS = "claude-opus-5-5";
  usage(mv.id, music, P, "extract", SONNET, 41_200, 9_800, 0, 11);
  usage(mv.id, music, P, "categorize", SONNET, 6_400, 5_100, 38_000, 11);
  usage(mv.id, music, P, "extract", SONNET, 28_900, 6_300, 0, 14);
  usage(mv.id, touring, P, "extract", SONNET, 33_700, 7_900, 0, 10);
  usage(mv.id, touring, P, "categorize", SONNET, 4_900, 3_800, 29_500, 10);
  usage(mv.id, touring, P, "tieout_explain", OPUS, 18_400, 2_900, 0, 9);
  usage(mv.id, studio, P, "extract", SONNET, 12_100, 2_700, 0, 13);
  usage(ld.id, lark, P, "extract", SONNET, 19_800, 4_400, 0, 16);
  usage(ld.id, lark, P, "commentary", OPUS, 9_600, 1_200, 0, 4);
  usage(or.id, reyes, P, "extract", SONNET, 14_300, 3_300, 0, 2);
  usage(mv.id, music, P1, "extract", SONNET, 39_400, 9_100, 0, 42);
  usage(mv.id, music, P1, "categorize", SONNET, 5_800, 4_700, 34_000, 42);
  usage(mv.id, music, P1, "commentary", OPUS, 11_200, 1_400, 0, 33);
  usage(mv.id, touring, P1, "extract", SONNET, 36_900, 8_600, 0, 41);
  usage(ld.id, lark, P1, "extract", SONNET, 18_700, 4_100, 0, 44);

  add("jobs", { id: seedId("job:1"), kind: "parse_document", status: "done", entity_id: music.id, account_id: musicChk.id, period: P, document_id: seedId(`doc:stmt:${musicChk.id}:${P}`), total: mChk.lines.length, done: mChk.lines.length, attempts: 1, created_at: at(ago(11), 13, 31), updated_at: at(ago(11), 13, 33) });
  add("jobs", { id: seedId("job:2"), kind: "categorize", status: "done", entity_id: music.id, account_id: musicChk.id, period: P, total: mChk.holds.length, done: mChk.holds.length, attempts: 1, created_at: at(ago(10), 15, 46), updated_at: at(ago(10), 15, 47) });

  const log = (daysAgo: number, hh: number, action: string, subject_type: string, summary: string, e: Entity | null, clientId: ID | null, subject_id: ID | null = null) =>
    add("audit_logs", {
      id: seedId(`audit:${action}:${summary}`),
      actor: CPA,
      action,
      subject_type,
      subject_id,
      client_id: clientId,
      entity_id: e?.id ?? null,
      summary,
      created_at: at(ago(daysAgo), hh, 5 + (hash32(summary, 1) % 50)),
    });
  log(16, 13, "document.upload", "document", `Uploaded Larkspur Business Checking statement for ${periodLabel(P)}`, lark, ld.id);
  log(14, 13, "document.upload", "document", `Uploaded MV Music Business Card statement for ${periodLabel(P)}`, music, mv.id);
  log(11, 13, "document.upload", "document", `Uploaded MV Music Operating Checking statement for ${periodLabel(P)}`, music, mv.id);
  log(10, 15, "tieout.run", "account_period", `Ran tie-out for MV Music Operating Checking ...4471, ${periodLabel(P)}: fully explained, 19 holds created`, music, mv.id, mChk.ap.id);
  log(9, 15, "tieout.run", "account_period", `Ran tie-out for MV Main Checking ...1476, ${periodLabel(P)}: ${formatUsd(c(250))} unexplained`, touring, mv.id, tChk.ap.id);
  log(9, 16, "email.send", "question_export", `Approved and sent open items to Marlowe Vance (4 items)`, music, mv.id, exportId);
  log(9, 11, "recon.status", "account_period", `Verified Larkspur Business Checking ...6034 reconciled at $0.00 in QBO`, lark, ld.id, lChk.ap.id);
  log(8, 11, "recon.status", "account_period", `Verified MV Music Reserve Savings ...9902 reconciled at $0.00 in QBO`, music, mv.id, mSav.ap.id);
  log(7, 11, "recon.status", "account_period", `Verified Slow Tide Studio Checking ...3108 reconciled at $0.00 in QBO`, studio, mv.id, sChk.ap.id);
  log(6, 9, "question.import", "open_question", `Imported client answers from MV_Open-Items_${P}.xlsx: 1 answer mapped to 4 holds`, music, mv.id, q3.id);
  log(5, 16, "hold.approve", "hold_item", `Approved 13 holds on MV Music Business Card ...2055`, music, mv.id);
  log(4, 17, "batch.approve", "qbo_action_batch", `Approved 2 Claude for Chrome batches for MV Music Business Card ...2055`, music, mv.id);
  log(3, 10, "batch.verify", "qbo_action_batch", `Verified batch 1 in QBO from pasted run report: 8 of 8 lines, control total matched`, music, mv.id);
  log(3, 15, "email.send", "financial_package", `Approved and sent the ${periodLabel(P)} package to Larkspur Design Co.`, lark, ld.id);
  log(2, 13, "document.upload", "document", `Uploaded Reyes Sound Operating Checking statement and QBO export for ${periodLabel(P)}`, reyes, or.id);
  log(2, 16, "hold.approve", "hold_item", `Approved 3 rule-backed holds across MV Music and MV Touring`, music, mv.id);

  return data;
}

export type { Dataset };
