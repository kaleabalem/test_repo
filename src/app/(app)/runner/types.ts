import type { ReconStatus } from "@/lib/db/types";
import type { RunVerification } from "@/lib/engine/chrome";

/** What checking a pasted run report returns to the runner view. */
export interface RunReportOutcome {
  /** False when the report was unreadable or for another batch: nothing was recorded. */
  stored: boolean;
  verification: RunVerification;
}

/** What a reconciliation status change returns to the Reconciliation Execution Card. */
export interface ReconOutcome {
  status: ReconStatus;
  /** True only when the typed Difference was exactly $0.00 and the reconciliation is now verified. */
  verified: boolean;
  message: string;
}
