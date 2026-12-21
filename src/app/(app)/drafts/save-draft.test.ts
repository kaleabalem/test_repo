import { beforeEach, describe, expect, it } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import { UNCLASSIFIED } from "@/lib/engine/rules";
import { hasEmDash } from "@/lib/format";
import { buildDemoDataset } from "@/lib/seed/demo";
import { categorize, lineSources, loadDraftInputs, saveDraft } from "@/lib/services/drafts";

const P = "2026-11";
const user: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };

let store: MemoryStore;
let musicId: string;

beforeEach(async () => {
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  const entities = await store.list("entities");
  musicId = entities.find((e) => e.name === "Vance Music LLC")!.id;
});

describe("saveDraft", () => {
  it("loads only the entity's own lines, in statement order", async () => {
    const inputs = await loadDraftInputs(store, musicId, P);
    expect(inputs.lines.length).toBeGreaterThan(0);
    for (const l of inputs.lines) expect(l.entity_id).toBe(musicId);
    for (const t of inputs.txnByLineId.values()) expect(t.entity_id).toBe(musicId);
    for (let i = 1; i < inputs.lines.length; i += 1) {
      const a = inputs.lines[i - 1];
      const b = inputs.lines[i];
      if (a.account_id === b.account_id) expect(a.line_no).toBeLessThanOrEqual(b.line_no);
    }
  });

  it("reproduces the seeded Draft 2 when nothing has changed since", async () => {
    const before = await store.list("draft_snapshots", { where: { entity_id: musicId, period: P } });
    expect(before.map((s) => s.draft_no).sort()).toEqual([1, 2]);

    const saved = await saveDraft(store, user, musicId, P, "No changes");
    expect(saved.snapshot.draft_no).toBe(3);
    expect(saved.previous?.draft_no).toBe(2);
    expect(saved.changes).toEqual([]);
    expect(saved.snapshot.created_by).toBe("Test CPA");
    const d2 = before.find((s) => s.draft_no === 2)!;
    expect(saved.snapshot.totals).toEqual(d2.totals);
    expect(saved.snapshot.line_count).toBe(d2.line_count);

    const lines = await store.list("draft_snapshot_lines", { where: { snapshot_id: saved.snapshot.id } });
    expect(lines.length).toBe(saved.snapshot.line_count);
    const sum = lines.reduce((s, l) => s + l.amount_cents, 0);
    const totalsSum = Object.values(saved.snapshot.totals).reduce((s, v) => s + v, 0);
    expect(totalsSum).toBe(sum);
    expect(await store.list("change_logs", { where: { to_snapshot_id: saved.snapshot.id } })).toEqual([]);
  });

  it("logs every line whose category changed, and leaves earlier drafts untouched", async () => {
    const snapshotsBefore = await store.list("draft_snapshots", { where: { entity_id: musicId, period: P } });
    const d2 = snapshotsBefore.find((s) => s.draft_no === 2)!;
    const d2LinesBefore = await store.list("draft_snapshot_lines", { where: { snapshot_id: d2.id } });
    const logsBefore = await store.list("change_logs", { where: { entity_id: musicId, period: P } });

    // The CPA approves one open hold between Draft 2 and Draft 3.
    const holds = await store.list("hold_items", { where: { entity_id: musicId, period: P, status: "open" } });
    const hold = holds.find((h) => h.statement_line_id)!;
    await store.update("hold_items", hold.id, {
      status: "approved",
      decided_category: "Meals",
      decided_bucket: "MEALS",
      decided_memo: "test",
      decided_by: user.name,
      decided_at: new Date().toISOString(),
    });

    const saved = await saveDraft(store, user, musicId, P);
    expect(saved.snapshot.draft_no).toBe(3);
    expect(saved.changes).toHaveLength(1);
    const logs = await store.list("change_logs", { where: { to_snapshot_id: saved.snapshot.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      entity_id: musicId,
      period: P,
      from_snapshot_id: d2.id,
      to_snapshot_id: saved.snapshot.id,
      line_key: hold.statement_line_id,
      amount_cents: hold.amount_cents,
      old_category: UNCLASSIFIED,
      new_category: "Meals",
      new_bucket: "MEALS",
    });
    // The move shows up in the totals to the cent, and nothing else moved.
    expect(saved.snapshot.totals[UNCLASSIFIED] ?? 0).toBe((d2.totals[UNCLASSIFIED] ?? 0) - hold.amount_cents);
    expect(saved.snapshot.totals.Meals ?? 0).toBe((d2.totals.Meals ?? 0) + hold.amount_cents);

    // Append-only: Draft 1, Draft 2 and the earlier change log are exactly as they were.
    const snapshotsAfter = await store.list("draft_snapshots", { where: { entity_id: musicId, period: P } });
    expect(snapshotsAfter.filter((s) => s.draft_no < 3)).toEqual(snapshotsBefore);
    expect(await store.list("draft_snapshot_lines", { where: { snapshot_id: d2.id } })).toEqual(d2LinesBefore);
    const logsAfter = await store.list("change_logs", { where: { entity_id: musicId, period: P } });
    expect(logsAfter.filter((l) => l.to_snapshot_id !== saved.snapshot.id)).toEqual(logsBefore);
  });

  it("writes an audit entry and numbers the first draft of another entity as Draft 1", async () => {
    const entities = await store.list("entities");
    const touring = entities.find((e) => e.name === "Vance Touring LLC")!;
    const saved = await saveDraft(store, user, touring.id, P, "First pass \u2014 touring");
    expect(saved.snapshot.draft_no).toBe(1);
    expect(saved.previous).toBeNull();
    expect(hasEmDash(saved.snapshot.label)).toBe(false);
    const lines = await store.list("draft_snapshot_lines", { where: { snapshot_id: saved.snapshot.id } });
    for (const l of lines) expect(l.entity_id).toBe(touring.id);

    const logs = await store.list("audit_logs", { where: { action: "draft.save", subject_id: saved.snapshot.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ actor: "Test CPA", entity_id: touring.id, client_id: touring.client_id });
    expect(logs[0].summary).toContain("Saved Draft 1");
    expect(hasEmDash(logs[0].summary)).toBe(false);
  });

  it("refuses an excluded entity and a month with no statement lines", async () => {
    const entities = await store.list("entities");
    const excluded = entities.find((e) => e.is_excluded)!;
    await expect(saveDraft(store, user, excluded.id, P)).rejects.toThrow(/excluded/);
    await expect(saveDraft(store, user, musicId, "2031-01")).rejects.toThrow(/no statement lines/);
    await expect(saveDraft(store, user, musicId, "2026-13")).rejects.toThrow(/valid month/);
    expect(await store.list("draft_snapshots", { where: { entity_id: excluded.id } })).toEqual([]);
  });

  it("cites the statement line and matched QBO row for every line", async () => {
    const inputs = await loadDraftInputs(store, musicId, P);
    const sources = lineSources(inputs);
    const lines = categorize(inputs);
    expect(sources.size).toBe(lines.length);
    for (const l of lines) {
      const src = sources.get(l.line_key)!;
      expect(src.line_no).toBeGreaterThan(0);
      expect(src.account_mask).toMatch(/^\d{4}$/);
    }
    expect([...sources.values()].some((s) => s.qbo_row_ref)).toBe(true);
  });
});
