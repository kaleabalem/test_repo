import "server-only";

import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";

export interface AuditEntry {
  action: string;
  subject_type: string;
  subject_id?: string | null;
  client_id?: string | null;
  entity_id?: string | null;
  summary: string;
  detail?: Record<string, unknown> | null;
}

/**
 * Append to the audit log. Called by every mutation: uploads, classifications,
 * standing rule edits, batch approvals and client emails. The log is append-only
 * in the database (no update or delete policy exists).
 */
export async function audit(store: Store, user: SessionUser, entry: AuditEntry): Promise<void> {
  await store.insert("audit_logs", [
    {
      actor: user.name,
      action: entry.action,
      subject_type: entry.subject_type,
      subject_id: entry.subject_id ?? null,
      client_id: entry.client_id ?? null,
      entity_id: entry.entity_id ?? null,
      summary: entry.summary,
      detail: entry.detail ?? null,
    },
  ]);
}
