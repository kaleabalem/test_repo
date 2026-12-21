import { requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { loadRuleHistory } from "@/lib/services/rules";

export const dynamic = "force-dynamic";

/**
 * Past lines of ONE entity, for the live backtest preview in the rule forms.
 * Read-only. The server runs the backtest again before any rule is saved.
 */
export async function GET(request: Request) {
  await requireUser();
  const entityId = new URL(request.url).searchParams.get("entity") ?? "";
  if (!entityId || entityId.length > 100) return Response.json({ error: "Choose an entity." }, { status: 400 });
  const store = await db();
  const entity = await store.get("entities", entityId);
  if (!entity) return Response.json({ error: "That entity could not be found." }, { status: 404 });
  const lines = await loadRuleHistory(store, entity.id);
  return Response.json({ entity_id: entity.id, lines }, { headers: { "Cache-Control": "no-store" } });
}
