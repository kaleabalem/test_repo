import { ReceiptText } from "lucide-react";
import type { Metadata } from "next";

import { Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { db } from "@/lib/db";
import type { CertificateStatus, ShowSettlement, WithholdingItem } from "@/lib/db/types";
import { formatDate, plural, sumCents, todayISO } from "@/lib/format";

import { CERTIFICATE_STATUS, CERTIFICATE_STATUSES } from "../_components/labels";
import { ModulesOff } from "../_components/modules-off";
import { loadTouringScope } from "../_lib/scope";
import type { SettlementLink, WithholdingEntityOption, WithholdingView } from "./types";
import { AddWithholdingButton, WithholdingTable, type WithholdingGroup } from "./withholding-ledger";

export const metadata: Metadata = { title: "Recoverable Withholding" };

/** Suggestions only: the CPA types the jurisdiction and form that the certificate shows. */
const COMMON_JURISDICTIONS = ["California", "Minnesota", "Canada", "United Kingdom"];
const COMMON_FORMS = ["592-B", "ETR / 1099", "NR4 / Reg 105", "FEU"];

const REGION_NAMES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
  // Canadian provinces withhold federally (Reg 105), so the ledger groups them under Canada.
  AB: "Canada", BC: "Canada", MB: "Canada", NB: "Canada", NL: "Canada", NS: "Canada", ON: "Canada", PE: "Canada",
  QC: "Canada", SK: "Canada", UK: "United Kingdom", GB: "United Kingdom",
};

const OUTSTANDING: CertificateStatus[] = ["not_requested", "requested"];

function total(rows: WithholdingItem[], statuses?: CertificateStatus[]): number {
  return sumCents(rows.filter((w) => !statuses || statuses.includes(w.certificate_status)).map((w) => w.withheld_cents));
}

function count(rows: WithholdingItem[], statuses: CertificateStatus[]): number {
  return rows.filter((w) => statuses.includes(w.certificate_status)).length;
}

export default async function WithholdingPage({ searchParams }: { searchParams: Promise<{ settlement?: string | string[] }> }) {
  const t = await loadTouringScope();
  if (!t.enabled) return <ModulesOff title="Recoverable Withholding" clientName={t.ws.client?.name ?? null} />;

  const sp = await searchParams;
  const linkParam = typeof sp.settlement === "string" ? sp.settlement : null;

  const store = await db();
  const [items, settlements] =
    t.entityIds.length > 0
      ? await Promise.all([
          store.list("withholding_items", { where: { entity_id: t.entityIds } }),
          store.list("show_settlements", { where: { entity_id: t.entityIds }, orderBy: "show_date" }),
        ])
      : [[], []];
  const settlementById = new Map(settlements.map((s) => [s.id, s]));
  const showLabel = (s: ShowSettlement) => `${s.venue}, ${s.city} (${formatDate(s.show_date, { year: true })})`;
  const today = todayISO(t.ws.settings.timezone);

  const view = (w: WithholdingItem): WithholdingView => {
    const s = w.settlement_id ? settlementById.get(w.settlement_id) : undefined;
    return {
      id: w.id,
      entity_id: w.entity_id,
      jurisdiction: w.jurisdiction,
      form: w.form,
      tax_year: w.tax_year,
      show_date: w.show_date,
      payer: w.payer,
      gross_cents: w.gross_cents,
      withheld_cents: w.withheld_cents,
      certificate_status: w.certificate_status,
      requested_on: w.requested_on,
      received_on: w.received_on,
      applied_on: w.applied_on,
      notes: w.notes,
      // A settlement of another entity is never cited.
      settlement: s && s.entity_id === w.entity_id ? { id: s.id, label: showLabel(s) } : null,
    };
  };

  const groupsFor = (rows: WithholdingItem[]): WithholdingGroup[] => {
    const map = new Map<string, WithholdingItem[]>();
    for (const w of rows) {
      const key = `${w.tax_year}|${w.jurisdiction}`;
      map.set(key, [...(map.get(key) ?? []), w]);
    }
    return [...map.entries()]
      .map(([key, list]) => ({
        key,
        tax_year: list[0].tax_year,
        jurisdiction: list[0].jurisdiction,
        rows: list
          .slice()
          .sort((a, b) => (a.show_date ?? "").localeCompare(b.show_date ?? "") || a.payer.localeCompare(b.payer))
          .map(view),
        withheld_cents: total(list),
        outstanding_cents: total(list, OUTSTANDING),
      }))
      .sort((a, b) => b.tax_year - a.tax_year || a.jurisdiction.localeCompare(b.jurisdiction));
  };

  // Entities with a ledger or with settlements come first, so a new item defaults to one of them.
  const rank = (id: string) => (items.some((w) => w.entity_id === id) ? 0 : settlements.some((s) => s.entity_id === id) ? 1 : 2);
  const ordered = t.entities.slice().sort((a, b) => rank(a.id) - rank(b.id));
  const entityOptions: WithholdingEntityOption[] = ordered.map((e) => ({
    id: e.id,
    label: t.entityTitle(e),
    settlements: settlements
      .filter((s) => s.entity_id === e.id)
      .map(
        (s): SettlementLink => ({
          id: s.id,
          label: showLabel(s),
          show_date: s.show_date,
          promoter: s.promoter,
          region: s.region,
          jurisdiction_hint: REGION_NAMES[s.region.trim().toUpperCase()] ?? s.region,
          gross_cents: s.gross_guarantee_cents + s.overage_cents,
          withheld_cents: sumCents(s.deductions.filter((d) => d.kind === "withholding").map((d) => d.amount_cents)),
          in_ledger: items.filter((w) => w.settlement_id === s.id).map((w) => w.jurisdiction),
        }),
      ),
  }));
  const jurisdictions = [...new Set([...items.map((w) => w.jurisdiction), ...COMMON_JURISDICTIONS])].sort((a, b) => a.localeCompare(b));
  const forms = [...new Set([...items.map((w) => w.form).filter(Boolean), ...COMMON_FORMS])].sort((a, b) => a.localeCompare(b));

  const withRows = t.entities.filter((e) => items.some((w) => w.entity_id === e.id));
  const without = t.entities.filter((e) => !withRows.includes(e));

  return (
    <>
      <PageHeader
        title="Recoverable Withholding"
        description="Tax withheld from show income by states and foreign countries, tracked from the settlement to the certificate to the return it is claimed on."
        actions={
          <AddWithholdingButton
            key={linkParam ?? "add"}
            entities={entityOptions}
            jurisdictions={jurisdictions}
            forms={forms}
            today={today}
            linkSettlementId={linkParam}
          />
        }
      />

      {withRows.length === 0 ? (
        <Section>
          <EmptyState
            icon={<ReceiptText />}
            title="No withholding in the ledger"
            description="Add each amount withheld from a show so its certificate can be requested, received and applied to a return."
          />
        </Section>
      ) : (
        <div className="grid gap-8">
          {withRows.map((entity) => {
            const rows = items.filter((w) => w.entity_id === entity.id);
            const groups = groupsFor(rows);
            const outstanding = total(rows, OUTSTANDING);
            const byJurisdiction = [...new Set(rows.map((w) => w.jurisdiction))].sort((a, b) => a.localeCompare(b));
            return (
              <div key={entity.id} className="grid gap-3" data-entity={entity.short_name}>
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <StatCard
                    label="Total withheld"
                    value={<Money cents={total(rows)} symbol />}
                    hint={`${plural(rows.length, "item")} across ${plural(byJurisdiction.length, "jurisdiction")}`}
                  />
                  <StatCard
                    label="Still without a certificate"
                    value={<Money cents={outstanding} symbol />}
                    hint={
                      outstanding === 0
                        ? "Every certificate is in hand"
                        : `${count(rows, ["not_requested"])} not requested, ${count(rows, ["requested"])} requested and waiting`
                    }
                    tone={outstanding === 0 ? "ok" : "warn"}
                  />
                  <StatCard
                    label="Certificate received"
                    value={<Money cents={total(rows, ["received"])} symbol />}
                    hint={`${plural(count(rows, ["received"]), "certificate")} in hand, not yet applied to a return`}
                  />
                  <StatCard
                    label="Applied to Return"
                    value={<Money cents={total(rows, ["applied_to_return"])} symbol />}
                    hint={`${plural(count(rows, ["applied_to_return"]), "item")} claimed`}
                  />
                </div>

                <Section
                  title={`${t.entityTitle(entity)}: totals by jurisdiction and status`}
                  description="Amount withheld, by where each certificate stands."
                  bodyClassName="overflow-x-auto"
                >
                  <Table className="text-[13px]">
                    <TableHeader>
                      <TableRow className="text-xs hover:bg-transparent">
                        <TableHead className="pl-4">Jurisdiction</TableHead>
                        {CERTIFICATE_STATUSES.map((s) => (
                          <TableHead key={s} className="text-right">
                            <Pill tone={CERTIFICATE_STATUS[s].tone} solid={CERTIFICATE_STATUS[s].solid}>
                              {CERTIFICATE_STATUS[s].label}
                            </Pill>
                          </TableHead>
                        ))}
                        <TableHead className="pr-4 text-right">Total withheld</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {byJurisdiction.map((j) => {
                        const list = rows.filter((w) => w.jurisdiction === j);
                        return (
                          <TableRow key={j}>
                            <TableCell className="pl-4 font-medium">{j}</TableCell>
                            {CERTIFICATE_STATUSES.map((s) => (
                              <TableCell key={s} className="text-right">
                                <Money cents={total(list, [s])} blankZero />
                              </TableCell>
                            ))}
                            <TableCell className="pr-4 text-right font-medium">
                              <Money cents={total(list)} />
                            </TableCell>
                          </TableRow>
                        );
                      })}
                      <TableRow className="border-t-2 bg-muted/40 font-semibold hover:bg-muted/40">
                        <TableCell className="pl-4">Total</TableCell>
                        {CERTIFICATE_STATUSES.map((s) => (
                          <TableCell key={s} className="text-right">
                            <Money cents={total(rows, [s])} />
                          </TableCell>
                        ))}
                        <TableCell className="pr-4 text-right">
                          <Money cents={total(rows)} />
                        </TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </Section>

                <Section
                  title={`${t.entityTitle(entity)}: ledger`}
                  description="Grouped by tax year and jurisdiction. Each amount comes from the payer's settlement or certificate named on its row."
                  bodyClassName="overflow-x-auto"
                >
                  <WithholdingTable groups={groups} today={today} />
                </Section>
              </div>
            );
          })}
        </div>
      )}

      {without.length > 0 && withRows.length > 0 ? (
        <p className="mt-4 text-xs text-muted-foreground">No withholding on file for {without.map((e) => t.entityTitle(e)).join(", ")}.</p>
      ) : null}
    </>
  );
}
