import "server-only";

import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { batchToJson } from "@/lib/engine/chrome";

export const dynamic = "force-dynamic";

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function problem(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * "Export Batch JSON": the same batch the runner view shows, as a file for a
 * scripted browser workflow. Reading it changes nothing and it never reaches
 * QBO. Only a batch the CPA approved can be exported, and account identifiers
 * are masked to their last four digits.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireUser();
  const { id } = await params;
  if (!BATCH_ID.test(id)) return problem(404, "That batch could not be found.");

  const store = await db();
  const batch = await store.get("qbo_action_batches", id);
  if (!batch) return problem(404, "That batch could not be found.");
  if (batch.status === "draft") return problem(409, "This batch is a draft. Approve it before exporting it.");
  if (batch.status === "failed") {
    return problem(409, "This batch was marked failed and is not exported. Its unposted lines are back in Approved for a new batch.");
  }
  if (!batch.approved_by || !batch.approved_at) return problem(409, "This batch has no approval on record.");

  const [account, entity, items] = await Promise.all([
    store.get("accounts", batch.account_id),
    store.get("entities", batch.entity_id),
    store.list("qbo_action_items", { where: { batch_id: batch.id }, orderBy: "seq" }),
  ]);
  if (!account || !entity) return problem(404, "The account for that batch could not be found.");
  // One batch belongs to one account of one entity. Anything else is not exported.
  if (account.entity_id !== entity.id || items.some((i) => i.entity_id !== entity.id)) {
    return problem(409, "This batch mixes entities and cannot be exported.");
  }

  const body = JSON.stringify(batchToJson({ batch, items, entity, account }), null, 2);
  const slug = entity.short_name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
  const fileName = `zema-batch-${slug}-${account.account_mask.slice(-4)}-${batch.period}-${String(batch.batch_no).padStart(2, "0")}.json`;

  return new Response(`${body}\n`, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
