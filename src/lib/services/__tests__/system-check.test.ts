import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Store } from "@/lib/db/store";
import { hasEmDash } from "@/lib/format";
import { isOwnStagedPath, MAX_UPLOAD_LABEL } from "@/lib/ingest/doc-types";
import { buildDemoDataset } from "@/lib/seed/demo";

const llm = vi.hoisted(() => ({ available: false, call: vi.fn() }));
const resend = vi.hoisted(() => ({ send: vi.fn() }));
// The actions get their user and store from request-bound helpers. Tests hand them these.
const session = vi.hoisted(() => ({ store: null as unknown, user: null as unknown }));

vi.mock("@/lib/llm/client", async (original) => ({
  ...(await original<typeof import("@/lib/llm/client")>()),
  llmAvailable: () => llm.available,
  callStructured: llm.call,
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resend.send };
  },
}));
vi.mock("@/lib/action", () => ({
  runAction: async (fn: (ctx: { user: unknown; store: unknown }) => Promise<{ message?: string; data?: unknown } | void>) => {
    try {
      const res = await fn({ user: session.user, store: session.store });
      return { ok: true, message: res?.message, data: res?.data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Something went wrong." };
    }
  },
}));
vi.mock("@/lib/auth", () => ({
  requirePrincipal: async () => {
    const current = session.user as SessionUser;
    if (current.role !== "principal") throw new Error("Only the principal can do this.");
    return current;
  },
}));
vi.mock("@/lib/db", () => ({ db: async () => session.store, resetDemoStore: async () => undefined }));

import { runSystemCheckAction, sendTestEmailAction } from "@/app/(app)/settings/actions";
import { LlmError } from "@/lib/llm/client";

import {
  CLAUDE_NOT_CONFIGURED,
  CHECK_TIMEOUT_MS,
  runSystemCheck,
  sendTestEmail,
  TEST_EMAIL_SUBJECT,
  type SystemCheckResult,
} from "../system-check";

const user: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };
const KEY = "sk-ant-api03-ZEMATESTKEYZEMATESTKEY";
const RESEND_KEY = "re_ZEMATESTKEY123456";

/** The parts of a structured call the checks rely on. */
interface ProbeCall {
  task: string;
  tier: "fast" | "deep";
  content: { type: string; text?: string }[];
  schema: { safeParse: (value: unknown) => { success: boolean } };
  scope?: Record<string, unknown>;
}

/** What a working model returns: the two amounts in the prompt added up, and the token copied. */
function answer(call: ProbeCall, over: Partial<{ sum_cents: number; echo: string }> = {}) {
  const text = call.content[0]?.text ?? "";
  const a = Number(/Amount A: (\d+)/.exec(text)?.[1]);
  const b = Number(/Amount B: (\d+)/.exec(text)?.[1]);
  const token = /Token: (\S+)/.exec(text)?.[1] ?? "";
  return {
    data: { sum_cents: a + b, echo: token, ...over },
    model: `${call.tier}-model-test`,
    usage: { input_tokens: 1234, output_tokens: 21, cache_read_tokens: 0, cache_write_tokens: 0 },
    cost_micros: 900,
  };
}

const by = (results: SystemCheckResult[], key: string): SystemCheckResult => {
  const found = results.find((r) => r.key === key);
  if (!found) throw new Error(`No ${key} result.`);
  return found;
};

let store: MemoryStore;

const setSettings = async (patch: { digest_email?: string | null; digest_frequency?: "off" | "daily" | "weekly" }) => {
  const [settings] = await store.list("app_settings", { limit: 1 });
  await store.update("app_settings", settings.id, patch);
};

beforeEach(() => {
  llm.available = false;
  llm.call.mockReset();
  vi.stubEnv("DEMO_MODE", "true");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  vi.stubEnv("RESEND_API_KEY", "");
  vi.stubEnv("EMAIL_FROM", "");
  vi.stubEnv("CRON_SECRET", "");
  resend.send.mockReset();
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  session.store = store;
  session.user = user;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runSystemCheck", () => {
  it("returns every check in a fixed order and says plainly that demo mode has no sign-in", async () => {
    const results = await runSystemCheck(store, user);
    expect(results.map((r) => r.key)).toEqual([
      "mode",
      "database",
      "storage",
      "claude_fast",
      "claude_deep",
      "email",
      "digest",
      "upload",
    ]);
    expect(by(results, "mode")).toMatchObject({ status: "warn" });
    expect(by(results, "mode").detail).toMatch(/Demo mode: this is seeded sample data with no sign-in/);
    expect(by(results, "mode").detail).toContain("Test CPA (cpa@example.com), role principal");
    expect(by(results, "upload")).toMatchObject({ status: "ok" });
    expect(by(results, "upload").detail).toContain(MAX_UPLOAD_LABEL);
  });

  it("reads the settings and counts the clients through the store", async () => {
    const clients = await store.list("clients");
    const database = by(await runSystemCheck(store, user), "database");
    expect(database.status).toBe("ok");
    expect(database.detail).toContain(`${clients.length} clients`);
    expect(typeof database.ms).toBe("number");
  });

  it("warns when no settings row comes back", async () => {
    await store.remove("app_settings", { timezone: "America/New_York" });
    expect(by(await runSystemCheck(store, user), "database").status).toBe("warn");
  });

  describe("file storage", () => {
    it("writes a file, reads the same bytes back and deletes it", async () => {
      const put = vi.spyOn(store as Store, "putFile");
      const storage = by(await runSystemCheck(store, user), "storage");
      expect(storage.status).toBe("ok");
      expect(typeof storage.ms).toBe("number");

      expect(put).toHaveBeenCalledTimes(1);
      const [path, bytes, mime] = put.mock.calls[0];
      expect(path).toMatch(/^system-check\/[0-9a-f]{16}\.txt$/);
      expect(bytes.length).toBeGreaterThan(0);
      expect(mime).toBe("text/plain");
      expect(await store.getFile(path)).toBeNull();
    });

    it("uses a new path on every run", async () => {
      const put = vi.spyOn(store, "putFile");
      await runSystemCheck(store, user);
      await runSystemCheck(store, user);
      expect(put.mock.calls[0][0]).not.toBe(put.mock.calls[1][0]);
    });

    it("reports a refused delete as a warning, not a failure", async () => {
      vi.spyOn(store, "removeFile").mockRejectedValue(new Error("Storage delete failed: new row violates row-level security policy"));
      const storage = by(await runSystemCheck(store, user), "storage");
      expect(storage.status).toBe("warn");
      expect(storage.detail).toMatch(/row-level security policy/);
      expect(storage.detail).toMatch(/holds no data/);
    });

    it("in sign-in mode writes the test file to the user's own incoming folder and points to the migration when it cannot be removed", async () => {
      Object.defineProperty(store, "kind", { value: "supabase" });
      const put = vi.spyOn(store, "putFile");
      const fine = by(await runSystemCheck(store, user), "storage");
      expect(fine.status).toBe("ok");
      expect(isOwnStagedPath(put.mock.calls[0][0], user.id)).toBe(true);

      vi.spyOn(store, "removeFile").mockResolvedValue(undefined);
      const stuck = by(await runSystemCheck(store, user), "storage");
      expect(stuck.status).toBe("warn");
      expect(stuck.detail).toMatch(/npx supabase db push/);
    });

    it("notices a delete that reported no error but left the file in place", async () => {
      vi.spyOn(store, "removeFile").mockResolvedValue(undefined);
      const storage = by(await runSystemCheck(store, user), "storage");
      expect(storage.status).toBe("warn");
      expect(storage.detail).toMatch(/still there after the delete/);
    });

    it("fails when different bytes come back", async () => {
      vi.spyOn(store, "getFile").mockResolvedValue(new Uint8Array([1, 2, 3]));
      const storage = by(await runSystemCheck(store, user), "storage");
      expect(storage.status).toBe("fail");
      expect(storage.detail).toMatch(/different bytes came back/);
    });

    it("gives up on storage that never answers, and the other checks still report", async () => {
      vi.useFakeTimers();
      vi.spyOn(store, "putFile").mockImplementation(() => new Promise(() => undefined));
      const pending = runSystemCheck(store, user);
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
      const results = await pending;
      expect(by(results, "storage")).toMatchObject({ status: "fail", ms: CHECK_TIMEOUT_MS });
      expect(by(results, "storage").detail).toMatch(/^No answer within 25 seconds/);
      expect(by(results, "database").status).toBe("ok");
      expect(results).toHaveLength(8);
    });

    it("fails when the write is refused, and the other checks still run", async () => {
      vi.spyOn(store, "putFile").mockRejectedValue(new Error("Storage upload failed: bucket not found"));
      const results = await runSystemCheck(store, user);
      expect(by(results, "storage")).toMatchObject({ status: "fail", detail: "Storage upload failed: bucket not found" });
      expect(by(results, "database").status).toBe("ok");
      expect(results).toHaveLength(8);
    });
  });

  describe("Claude", () => {
    it("is skipped on both tiers when no key is configured, without calling Claude", async () => {
      const results = await runSystemCheck(store, user);
      for (const key of ["claude_fast", "claude_deep"]) {
        expect(by(results, key)).toEqual({
          key,
          label: key === "claude_fast" ? "Claude, fast model" : "Claude, deep model",
          status: "skipped",
          detail: CLAUDE_NOT_CONFIGURED,
        });
      }
      expect(llm.call).not.toHaveBeenCalled();
    });

    it("makes one real call per tier and reports the model, latency and token counts", async () => {
      llm.available = true;
      llm.call.mockImplementation(async (_store: unknown, call: ProbeCall) => answer(call));
      const results = await runSystemCheck(store, user);

      expect(llm.call).toHaveBeenCalledTimes(2);
      const calls = llm.call.mock.calls.map((c) => c[1] as ProbeCall);
      expect(calls.map((c) => c.tier).sort()).toEqual(["deep", "fast"]);
      for (const call of calls) {
        expect(call.scope).toEqual({ client_id: null, entity_id: null, period: null, job_id: null });
        // Counted under its own task, never as real work.
        expect(call.task).toBe("system_check");
        expect(call.schema.safeParse({ sum_cents: 5, echo: "x" }).success).toBe(true);
        expect(call.schema.safeParse({ sum_cents: "5", echo: "x" }).success).toBe(false);
        expect(call.schema.safeParse({ sum_cents: 5 }).success).toBe(false);
      }

      const fast = by(results, "claude_fast");
      expect(fast.status).toBe("ok");
      expect(fast.detail).toContain("Served by fast-model-test.");
      expect(fast.detail).toContain("Tokens: 1,234 input, 21 output.");
      expect(typeof fast.ms).toBe("number");
      expect(by(results, "claude_deep")).toMatchObject({ status: "ok" });
      expect(by(results, "claude_deep").detail).toContain("Served by deep-model-test.");
    });

    it("reports a failed call with the error type and message, and the other checks still run", async () => {
      llm.available = true;
      llm.call.mockImplementation(async (_store: unknown, call: ProbeCall) => {
        if (call.tier === "fast") throw new LlmError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", "auth");
        return answer(call);
      });
      const results = await runSystemCheck(store, user);
      expect(by(results, "claude_fast")).toMatchObject({
        status: "fail",
        detail: "Claude call failed (auth): The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.",
      });
      expect(by(results, "claude_deep").status).toBe("ok");
      expect(by(results, "database").status).toBe("ok");
      expect(by(results, "storage").status).toBe("ok");
    });

    it("reports a wrong sum as a failure", async () => {
      llm.available = true;
      llm.call.mockImplementation(async (_store: unknown, call: ProbeCall) => answer(call, { sum_cents: 1 }));
      const fast = by(await runSystemCheck(store, user), "claude_fast");
      expect(fast.status).toBe("fail");
      expect(fast.detail).toMatch(/the answer was wrong/);
      expect(fast.detail).toContain("got 1 cents");
      expect(fast.detail).toContain("Served by fast-model-test.");
    });

    it("reports a token that was not echoed exactly as a failure", async () => {
      llm.available = true;
      llm.call.mockImplementation(async (_store: unknown, call: ProbeCall) => answer(call, { echo: "something else" }));
      expect(by(await runSystemCheck(store, user), "claude_deep").status).toBe("fail");
    });

    it("never shows any part of a key, masks long numbers and trims a long provider message", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", KEY);
      llm.available = true;
      llm.call.mockRejectedValue(
        new Error(`401 invalid x-api-key ${KEY} and sk-ant-other-9f8e7d6c for account 4111111111111111 ${"x".repeat(600)}`),
      );
      const fast = by(await runSystemCheck(store, user), "claude_fast");
      expect(fast.status).toBe("fail");
      expect(fast.detail).toMatch(/^Claude call failed \(api\): 401 invalid x-api-key \[removed\] and \[removed\] for account \.\.\.1111 /);
      expect(fast.detail).not.toContain("sk-ant");
      expect(fast.detail).not.toContain("ZEMATESTKEY");
      expect(fast.detail).not.toContain("4111111111111111");
      // About 300 characters of provider text: 299 kept, then "...".
      expect(fast.detail.length).toBeLessThanOrEqual("Claude call failed (api): ".length + 302);
      expect(fast.detail.endsWith("...")).toBe(true);
    });

    it("stops waiting after the time limit and reports a failure", async () => {
      vi.useFakeTimers();
      llm.available = true;
      llm.call.mockImplementation(() => new Promise(() => undefined));
      const pending = runSystemCheck(store, user);
      await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
      const results = await pending;
      for (const key of ["claude_fast", "claude_deep"]) {
        expect(by(results, key).status).toBe("fail");
        expect(by(results, key).detail).toMatch(/^No answer within 25 seconds/);
      }
      expect(by(results, "database").status).toBe("ok");
    });
  });

  describe("email provider and scheduled digest", () => {
    it("skips the email provider when it is not configured and says sends are simulated", async () => {
      const email = by(await runSystemCheck(store, user), "email");
      expect(email.status).toBe("skipped");
      expect(email.detail).toContain("RESEND_API_KEY and EMAIL_FROM");
      expect(email.detail).toMatch(/recorded as simulated/);
    });

    it("reports a configured email provider without showing the key", async () => {
      vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
      vi.stubEnv("EMAIL_FROM", "Zema Finance <close@example.com>");
      const email = by(await runSystemCheck(store, user), "email");
      expect(email.status).toBe("ok");
      expect(email.detail).toContain("Resend");
      expect(email.detail).toContain("Zema Finance <close@example.com>");
      expect(email.detail).not.toContain("ZEMATESTKEY");
    });

    it("warns when the digest is on but CRON_SECRET is missing", async () => {
      const digest = by(await runSystemCheck(store, user), "digest");
      expect(digest.status).toBe("warn");
      expect(digest.detail).toContain("Frequency: weekly, on Mondays.");
      expect(digest.detail).toContain("CRON_SECRET: not set.");
    });

    it("warns when the digest is on but no address is saved", async () => {
      vi.stubEnv("CRON_SECRET", "a-long-random-string");
      await setSettings({ digest_email: null });
      const digest = by(await runSystemCheck(store, user), "digest");
      expect(digest.status).toBe("warn");
      expect(digest.detail).toContain("Digest address: not set.");
    });

    it("passes when frequency, address and CRON_SECRET are all set, without showing the secret", async () => {
      vi.stubEnv("CRON_SECRET", "a-long-random-string");
      const digest = by(await runSystemCheck(store, user), "digest");
      expect(digest.status).toBe("ok");
      expect(digest.detail).toContain("CRON_SECRET: set.");
      expect(digest.detail).not.toContain("a-long-random-string");
    });

    it("skips the digest when it is turned off", async () => {
      await setSettings({ digest_frequency: "off" });
      expect(by(await runSystemCheck(store, user), "digest").status).toBe("skipped");
    });
  });

  it("has no em dash or en dash in any result text, even when a provider sends one", async () => {
    const all: SystemCheckResult[] = [...(await runSystemCheck(store, user))];

    llm.available = true;
    llm.call.mockImplementation(async (_store: unknown, call: ProbeCall) => answer(call));
    vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
    vi.stubEnv("EMAIL_FROM", "Zema Finance <close@example.com>");
    vi.stubEnv("CRON_SECRET", "a-long-random-string");
    all.push(...(await runSystemCheck(store, user)));

    llm.call.mockRejectedValue(new Error("overloaded \u2014 try again in 5\u201310 seconds"));
    vi.spyOn(store, "removeFile").mockRejectedValue(new Error("denied \u2014 policy"));
    await setSettings({ digest_frequency: "off", digest_email: null });
    all.push(...(await runSystemCheck(store, user)));

    expect(all).toHaveLength(24);
    for (const r of all) expect(hasEmDash(`${r.label} ${r.detail}`), `${r.key}: ${r.detail}`).toBe(false);
    expect(by(all.slice(16), "claude_fast").detail).toContain("overloaded, try again in 5 to 10 seconds");
  });
});

describe("sendTestEmail", () => {
  const emailLogs = () => store.list("email_logs");

  it("is refused when no digest address is set, and nothing is logged or sent", async () => {
    await setSettings({ digest_email: null });
    const before = (await emailLogs()).length;
    await expect(sendTestEmail(store, user)).rejects.toThrow(/No digest address is set/);
    expect((await emailLogs()).length).toBe(before);
  });

  it("is refused for anyone but the principal", async () => {
    const before = (await emailLogs()).length;
    await expect(sendTestEmail(store, { ...user, role: "staff" })).rejects.toThrow(/Only the principal/);
    expect((await emailLogs()).length).toBe(before);
  });

  it("is refused when the digest address belongs to a client contact", async () => {
    const withContact = (await store.list("clients")).find((c) => c.primary_contact_email);
    expect(withContact).toBeDefined();
    await setSettings({ digest_email: withContact!.primary_contact_email!.toUpperCase() });
    const before = (await emailLogs()).length;
    await expect(sendTestEmail(store, user)).rejects.toThrow(/belongs to a client contact/);
    expect((await emailLogs()).length).toBe(before);
  });

  it("is refused when more than one address is saved", async () => {
    await setSettings({ digest_email: "one@zema.example, two@zema.example" });
    await expect(sendTestEmail(store, user)).rejects.toThrow(/one address only/);
  });

  it("goes only to the digest address, through the email gate, with the signed-in user as approver", async () => {
    await setSettings({ digest_email: "Close@Zema.Example" });
    const before = (await emailLogs()).map((l) => l.id);
    const result = await sendTestEmail(store, user);
    expect(result).toMatchObject({ outcome: "simulated", to: "close@zema.example" });
    expect(result.detail).toMatch(/Recorded as simulated for close@zema\.example/);

    const added = (await emailLogs()).filter((l) => !before.includes(l.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      id: result.emailLogId,
      // Logged as a test, never as a digest that went out.
      kind: "test",
      client_id: null,
      to_emails: ["close@zema.example"],
      cc_emails: [],
      subject: TEST_EMAIL_SUBJECT,
      attachment_names: [],
      status: "simulated",
      approved_by: "Test CPA",
    });
    expect(hasEmDash(`${added[0].subject} ${added[0].body} ${result.detail}`)).toBe(false);
  });

  it("reports sent when the provider accepts it, and sends to the digest address only", async () => {
    vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
    vi.stubEnv("EMAIL_FROM", "Zema Finance <close@example.com>");
    resend.send.mockResolvedValue({ data: { id: "msg_1" }, error: null });
    const result = await sendTestEmail(store, user);
    expect(result.outcome).toBe("sent");
    expect(result.detail).toMatch(/accepted the test email for principal@zema\.example/);
    expect(resend.send).toHaveBeenCalledTimes(1);
    expect(resend.send.mock.calls[0][0]).toMatchObject({
      from: "Zema Finance <close@example.com>",
      to: ["principal@zema.example"],
      cc: undefined,
      subject: TEST_EMAIL_SUBJECT,
      attachments: [],
    });
  });

  it("reports failed with the provider's message, without any part of a key", async () => {
    vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
    vi.stubEnv("EMAIL_FROM", "Zema Finance <close@example.com>");
    resend.send.mockResolvedValue({ data: null, error: { message: `The example.com domain is not verified \u2014 key ${RESEND_KEY}` } });
    const result = await sendTestEmail(store, user);
    expect(result.outcome).toBe("failed");
    expect(result.detail).toBe(
      "The email provider did not accept the test email: The example.com domain is not verified, key [removed]",
    );
    expect((await emailLogs()).find((l) => l.id === result.emailLogId)).toMatchObject({ status: "failed", provider: "resend" });
  });
});

describe("settings actions", () => {
  const auditOf = (action: string) => store.list("audit_logs", { where: { action } });

  it("runs the checks for the principal and audits the status of every check", async () => {
    const res = await runSystemCheckAction();
    if (!res.ok) throw new Error(res.error);
    expect(res.data?.map((r) => r.key)).toEqual([
      "mode",
      "database",
      "storage",
      "claude_fast",
      "claude_deep",
      "email",
      "digest",
      "upload",
    ]);
    expect(res.message).toBe("System check finished: 3 ok, 2 warnings, 0 failed, 3 skipped.");

    const audits = await auditOf("system.check");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor: "Test CPA",
      subject_type: "system",
      subject_id: null,
      client_id: null,
      entity_id: null,
      summary: "Ran the system check: 3 ok, 2 warnings, 0 failed, 3 skipped",
      detail: {
        statuses: {
          mode: "warn",
          database: "ok",
          storage: "ok",
          claude_fast: "skipped",
          claude_deep: "skipped",
          email: "skipped",
          digest: "warn",
          upload: "ok",
        },
      },
    });
  });

  it("refuses to run the checks for staff: no Claude call, no audit entry", async () => {
    session.user = { ...user, role: "staff" };
    llm.available = true;
    const res = await runSystemCheckAction();
    expect(res).toEqual({ ok: false, error: "Only the principal can do this." });
    expect(llm.call).not.toHaveBeenCalled();
    expect(await auditOf("system.check")).toHaveLength(0);
  });

  it("still returns the results when the audit entry cannot be written, and lists that as a failure", async () => {
    const insert = store.insert.bind(store);
    vi.spyOn(store as Store, "insert").mockImplementation(async (table, rows) => {
      if (table === "audit_logs") throw new Error("new row violates row-level security policy");
      return insert(table, rows);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await runSystemCheckAction();
    if (!res.ok) throw new Error(res.error);
    expect(res.data).toHaveLength(9);
    expect(res.data?.[8]).toMatchObject({ key: "audit", label: "Audit log", status: "fail" });
    expect(res.message).toBe("System check finished: 3 ok, 2 warnings, 1 failed, 3 skipped.");
    expect(res.data?.find((r) => r.key === "database")?.status).toBe("ok");
  });

  it("sends the test email for the principal and audits it against the email log", async () => {
    const res = await sendTestEmailAction();
    if (!res.ok) throw new Error(res.error);
    expect(res.data).toMatchObject({ outcome: "simulated", to: "principal@zema.example" });
    const audits = await auditOf("system.test_email");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor: "Test CPA",
      subject_type: "email_log",
      subject_id: res.data?.emailLogId,
      detail: { status: "simulated", to: "principal@zema.example", error: null },
    });
  });

  it("refuses the test email for staff and without a digest address: nothing sent, nothing audited", async () => {
    const before = (await store.list("email_logs")).length;
    session.user = { ...user, role: "staff" };
    expect(await sendTestEmailAction()).toEqual({ ok: false, error: "Only the principal can do this." });

    session.user = user;
    await setSettings({ digest_email: null });
    const res = await sendTestEmailAction();
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toMatch(/No digest address is set/);

    expect((await store.list("email_logs")).length).toBe(before);
    expect(await auditOf("system.test_email")).toHaveLength(0);
  });

  it("audits a test email the provider refused, then reports the provider's message", async () => {
    vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
    vi.stubEnv("EMAIL_FROM", "Zema Finance <close@example.com>");
    resend.send.mockResolvedValue({ data: null, error: { message: "The example.com domain is not verified" } });
    const res = await sendTestEmailAction();
    expect(res).toEqual({
      ok: false,
      error: "The email provider did not accept the test email: The example.com domain is not verified",
    });
    const audits = await auditOf("system.test_email");
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toMatchObject({ status: "failed", to: "principal@zema.example" });
    expect(audits[0].summary).toBe("Test email to principal@zema.example failed at the email provider");
  });
});
