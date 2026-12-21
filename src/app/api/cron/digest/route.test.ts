import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryStore } from "@/lib/db/memory-store";
import { buildDemoDataset } from "@/lib/seed/demo";
import { collectBlockers, digestPeriod, digestSettings, previewDigest, SCHEDULED_DIGEST, sendDigest } from "@/lib/services/digest";

// The route reads its store from serviceDb(). Tests hand it a seeded in-memory store that never touches disk.
const holder = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("@/lib/db", () => ({ serviceDb: async () => holder.store }));

import { GET } from "./route";

const SECRET = "test-cron-secret";
const MONDAY = "2026-12-21T15:00:00.000Z"; // 10:00 AM in New York
const TUESDAY = "2026-12-22T15:00:00.000Z";

let store: MemoryStore;

const call = (authorization?: string) =>
  GET(new Request("https://close.example.com/api/cron/digest", { headers: authorization ? { authorization } : {} }));
const authorized = () => call(`Bearer ${SECRET}`);
const digestLogs = () => store.list("email_logs", { where: { kind: "digest" }, orderBy: "sent_at", ascending: false });
const setSettings = async (patch: Parameters<MemoryStore["update"]>[2]) => {
  const settings = (await digestSettings(store))!;
  await store.update("app_settings", settings.id, patch);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(MONDAY));
  // Never a real provider in tests: every send is recorded as simulated.
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("CRON_SECRET", SECRET);
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  holder.store = store;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("GET /api/cron/digest: the lock", () => {
  it("refuses every request when no secret is configured", async () => {
    vi.stubEnv("CRON_SECRET", "");
    for (const res of [await call(), await call("Bearer "), await authorized()]) {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: "The digest schedule is not configured." });
    }
    expect((await digestLogs()).every((l) => l.sent_at < MONDAY)).toBe(true);
  });

  it("answers 401 without the bearer token, and sends nothing", async () => {
    const before = (await digestLogs()).length;
    for (const header of [undefined, "Bearer wrong", SECRET, `Basic ${SECRET}`, `Bearer ${SECRET}x`, `bearer ${SECRET}`]) {
      const res = await call(header);
      expect(res.status, String(header)).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: "Unauthorized" });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect((await digestLogs()).length).toBe(before);
  });
});

describe("GET /api/cron/digest: the schedule", () => {
  it("sends the weekly digest on a Monday, to the practice address only", async () => {
    const res = await authorized();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, action: "simulated", frequency: "weekly", date: "2026-12-21" });
    expect(body.counts.total).toBeGreaterThan(0);
    expect(body.counts.total).toBe(body.counts.overdue + body.counts.missing + body.counts.unanswered + body.counts.other);

    const [log] = await digestLogs();
    const settings = (await digestSettings(store))!;
    expect(log).toMatchObject({
      kind: "digest",
      client_id: null,
      status: "simulated",
      approved_by: SCHEDULED_DIGEST,
      to_emails: [settings.digest_email],
      cc_emails: [],
      attachment_names: [],
    });
    expect(log.subject).toContain("ZEMA Finance close digest");
  });

  it("reports counts only: no addresses, names or amounts in the response", async () => {
    const text = await (await authorized()).text();
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["action", "counts", "date", "frequency", "ok"]);
    expect(text).not.toContain("@");
    expect(text).not.toContain("$");
    for (const client of await store.list("clients")) {
      expect(text).not.toContain(client.name);
      expect(text).not.toContain(`[${client.code}]`);
    }
  });

  it("does not send twice on the same day", async () => {
    await authorized();
    const count = (await digestLogs()).length;
    const again = await (await authorized()).json();
    expect(again).toMatchObject({ ok: true, action: "skipped", reason: "already_sent_today" });
    expect((await digestLogs()).length).toBe(count);
  });

  it("skips a weekly digest on any other day", async () => {
    vi.setSystemTime(new Date(TUESDAY));
    const before = (await digestLogs()).length;
    expect(await (await authorized()).json()).toMatchObject({ ok: true, action: "skipped", reason: "not_scheduled_today", date: "2026-12-22" });
    expect((await digestLogs()).length).toBe(before);
  });

  it("sends a daily digest on any day", async () => {
    await setSettings({ digest_frequency: "daily" });
    vi.setSystemTime(new Date(TUESDAY));
    expect(await (await authorized()).json()).toMatchObject({ ok: true, action: "simulated", frequency: "daily" });
  });

  it("stays silent when the CPA turned the digest off", async () => {
    await setSettings({ digest_frequency: "off" });
    const before = (await digestLogs()).length;
    expect(await (await authorized()).json()).toMatchObject({ ok: true, action: "skipped", reason: "digest_off" });
    expect((await digestLogs()).length).toBe(before);
  });

  it("skips when no digest address is set", async () => {
    await setSettings({ digest_email: null });
    expect(await (await authorized()).json()).toMatchObject({ ok: true, action: "skipped", reason: "no_digest_address" });
  });

  it("answers 500 without detail when something breaks", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    holder.store = {
      list: async () => {
        throw new Error("principal@zema.example could not be reached");
      },
    };
    const res = await authorized();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, action: "failed", reason: "error" });
    quiet.mockRestore();
  });
});

describe("digest service", () => {
  it("reports on the last full calendar month in the practice timezone", () => {
    expect(digestPeriod({ timezone: "America/New_York" }, new Date(MONDAY))).toBe("2026-11");
    // 3:00 AM UTC on Jan 1 is still Dec 31 in New York, so the last full month is November.
    expect(digestPeriod({ timezone: "America/New_York" }, new Date("2027-01-01T03:00:00.000Z"))).toBe("2026-11");
    expect(digestPeriod({ timezone: "America/New_York" }, new Date("2027-01-01T06:00:00.000Z"))).toBe("2026-12");
  });

  it("collects blockers across every client, each labelled, none from excluded entities or accounts", async () => {
    const settings = (await digestSettings(store))!;
    const blockers = await collectBlockers(store, settings);
    expect(blockers.length).toBeGreaterThan(0);

    const clients = await store.list("clients");
    const codes = new Set(clients.map((c) => c.code));
    expect(new Set(blockers.map((b) => b.client_code)).size).toBeGreaterThan(1);
    for (const b of blockers) expect(codes.has(b.client_code ?? "")).toBe(true);

    const excludedEntities = new Set((await store.list("entities")).filter((e) => e.is_excluded).map((e) => e.id));
    const excludedAccounts = new Set((await store.list("accounts")).filter((a) => a.is_excluded || !a.is_active).map((a) => a.id));
    expect(excludedEntities.size).toBeGreaterThan(0);
    for (const b of blockers) {
      expect(excludedEntities.has(b.entity_id ?? "")).toBe(false);
      expect(excludedAccounts.has(b.account_id ?? "")).toBe(false);
      // Only the last four digits are ever held. The digest line prints them as "...2055".
      if (b.account_mask) expect(b.account_mask).toMatch(/^\d{4}$/);
    }
  });

  it("previews exactly what it sends, and the preview stores nothing", async () => {
    const before = (await digestLogs()).length;
    const preview = (await previewDigest(store))!;
    expect(preview.period).toBe("2026-11");
    expect(preview.today).toBe("2026-12-21");
    expect((await digestLogs()).length).toBe(before);

    const result = await sendDigest(store, "Demo CPA");
    expect(result.outcome).toBe("simulated");
    expect(result.counts).toEqual(preview.digest!.counts);
    const [log] = await digestLogs();
    expect(log.id).toBe(result.emailLogId);
    expect(log.approved_by).toBe("Demo CPA");
    expect(log.subject).toBe(preview.digest!.subject);
    expect(log.body).toBe(preview.digest!.body.trim());
  });

  it("refuses a digest address that belongs to a client contact", async () => {
    const [client] = (await store.list("clients")).filter((c) => c.primary_contact_email);
    await setSettings({ digest_email: client.primary_contact_email!.toUpperCase() });
    const before = (await digestLogs()).length;
    await expect(sendDigest(store, "Demo CPA")).rejects.toThrow("belongs to a client contact");
    expect((await digestLogs()).length).toBe(before);
  });

  it("refuses more than one digest address", async () => {
    await setSettings({ digest_email: "one@zema.example, two@zema.example" });
    await expect(sendDigest(store, "Demo CPA")).rejects.toThrow("one address only");
  });

  it("sends nothing without an approver", async () => {
    await expect(sendDigest(store, "  ")).rejects.toThrow("without an approver");
  });
});
