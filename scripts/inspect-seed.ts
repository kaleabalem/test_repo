import { buildDemoDataset } from "../src/lib/seed/demo";
import { formatUsd } from "../src/lib/format";

const d = buildDemoDataset();
const P = d.close_periods.map((c) => c.period).sort().at(-1)!;
console.log("close period", P);
for (const t of Object.keys(d) as (keyof typeof d)[]) console.log(t.padEnd(26), d[t].length);
console.log("\naccount periods in close month:");
for (const ap of d.account_periods.filter((x) => x.period === P)) {
  const a = d.accounts.find((x) => x.id === ap.account_id)!;
  const e = d.entities.find((x) => x.id === a.entity_id)!;
  console.log(
    `${e.short_name} ${a.name} ...${a.account_mask}`.padEnd(44),
    ap.status.padEnd(20),
    "stmt", formatUsd(ap.ending_balance_cents).padStart(14),
    "qbo", formatUsd(ap.qbo_balance_cents).padStart(14),
    "unexpl", formatUsd(ap.unexplained_cents).padStart(10),
    ap.recon_status,
  );
}
console.log("\nclose periods:", d.close_periods.filter((c) => c.period === P).map((c) => `${d.entities.find((e) => e.id === c.entity_id)!.short_name}=${c.status}`).join(", "));
console.log("\nalerts:");
for (const a of d.hygiene_alerts) console.log(" ", a.severity.padEnd(8), a.kind.padEnd(24), a.title);
console.log("\nholds:");
for (const h of d.hold_items) {
  const a = d.accounts.find((x) => x.id === h.account_id)!;
  console.log(" ", a.account_mask, h.status.padEnd(18), h.confidence.padEnd(6), h.evidence_type.padEnd(13), formatUsd(h.amount_cents).padStart(12), (h.suggested_category ?? "").padEnd(30), h.bank_description.slice(0, 40), "|", h.guardrail_flags.join(","));
}
console.log("\nmatch discrepancies:");
const counts: Record<string, number> = {};
for (const m of d.reconciliation_matches) counts[`${m.match_type}/${m.discrepancy ?? "-"}`] = (counts[`${m.match_type}/${m.discrepancy ?? "-"}`] ?? 0) + 1;
console.log(counts);
console.log("\nquestions:", d.open_questions.map((q) => `#${q.question_no} ${q.audience} ${q.status}`).join("; "));
console.log("loan payments:", d.loan_payments.filter((p) => p.status !== "scheduled" && p.status !== "matched").map((p) => `${p.seq} ${p.status} ${p.due_date}`));
console.log("changes:", d.change_logs.length, d.change_logs.map((c) => `${c.description.slice(0, 20)}: ${c.old_category} -> ${c.new_category}`));
console.log("drafts", d.draft_snapshots.map((s) => `${s.draft_no}:${s.line_count}`));
const bs = d.report_lines.filter((r) => r.report === "balance_sheet" && r.period === P);
for (const e of d.entities) {
  const rows = bs.filter((r) => r.entity_id === e.id);
  if (!rows.length) continue;
  const sum = (s: string) => rows.filter((r) => r.section === s).reduce((x, r) => x + r.amount_cents, 0);
  console.log("BS", e.short_name, formatUsd(sum("Assets")), formatUsd(sum("Liabilities")), formatUsd(sum("Equity")), "balanced:", sum("Assets") === sum("Liabilities") + sum("Equity"));
}
