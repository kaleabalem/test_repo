import type { CloseStatus, Confidence, EvidenceType } from "@/lib/db/types";
import { STATUS_LABEL, STATUS_SHORT } from "@/lib/engine/close";
import { LOW_CONFIDENCE_LABEL } from "@/lib/engine/rules";

import { Pill, type Tone } from "./pill";

export const STATUS_TONE: Record<CloseStatus, Tone> = {
  not_started: "idle",
  statements_uploaded: "idle",
  tied_out: "warn",
  approved_for_qbo: "ai",
  reconciled: "ok",
  package_sent: "ok",
};

/** Close status pill used in the matrix, the tracker and account headers. */
export function StatusPill({ status, short = false, className }: { status: CloseStatus; short?: boolean; className?: string }) {
  return (
    <Pill
      tone={STATUS_TONE[status]}
      solid={status === "package_sent"}
      dot={status !== "package_sent" && status !== "not_started"}
      className={className}
      title={STATUS_LABEL[status]}
    >
      {short ? STATUS_SHORT[status] : STATUS_LABEL[status]}
    </Pill>
  );
}

const EVIDENCE_LABEL: Record<EvidenceType, string> = {
  standing_rule: "Standing rule",
  document: "Document",
  qbo_memo: "QBO memo",
  payee_only: "Payee only",
  none: "No support",
};

const CONFIDENCE_TONE: Record<Confidence, Tone> = { high: "ok", medium: "warn", low: "bad" };

/** Confidence and the evidence behind it. Payee-only suggestions always carry the low-confidence label. */
export function ConfidenceBadge({
  confidence,
  evidence,
  className,
}: {
  confidence: Confidence;
  evidence: EvidenceType;
  className?: string;
}) {
  if (evidence === "payee_only") {
    return (
      <Pill tone="bad" className={className} title="Suggested from the merchant name alone. Needs support before it posts.">
        {LOW_CONFIDENCE_LABEL}
      </Pill>
    );
  }
  if (evidence === "none") {
    return (
      <Pill tone="bad" className={className}>
        Unclassified / Hold
      </Pill>
    );
  }
  return (
    <Pill tone={CONFIDENCE_TONE[confidence]} dot className={className}>
      {confidence === "high" ? "High" : confidence === "medium" ? "Medium" : "Low"} · {EVIDENCE_LABEL[evidence]}
    </Pill>
  );
}
