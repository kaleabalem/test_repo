/**
 * End-to-end check of the Supabase backend against the local stack:
 * allowlist, RLS, the typed store, private storage and database rules.
 * Local stack only. Run: npm run check:supabase
 */
import { execSync } from "node:child_process";

import { createClient } from "@supabase/supabase-js";

import { SupabaseStore } from "../src/lib/db/supabase-store";
import { buildDemoDataset } from "../src/lib/seed/demo";

/** Connection details of the local stack, from the environment or from `supabase status`. */
function localEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["API_URL", "PUBLISHABLE_KEY", "SECRET_KEY"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  if (Object.keys(env).length === 3) return env;
  const out = execSync("npx supabase status -o env", {
    encoding: "utf8",
    env: { ...process.env, DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  for (const line of out.split("\n")) {
    const m = /^([A-Z_0-9]+)="?(.*?)"?$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const ENV = localEnv();
const URL = ENV.API_URL;
const PUB = ENV.PUBLISHABLE_KEY;
const SECRET = ENV.SECRET_KEY;

// This script creates and removes a test user. It must never touch a hosted project.
if (!URL || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(URL)) {
  console.error("Refusing to run: this check is for the local Supabase stack only (npx supabase start).");
  process.exit(1);
}

const results: { name: string; ok: boolean; note: string }[] = [];
const check = (name: string, ok: boolean, note = "") => {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? `  (${note})` : ""}`);
};

async function main() {
  const admin = createClient(URL, SECRET, { auth: { persistSession: false } });
  const email = "principal@zema.example";
  const password = "Local-test-" + Math.random().toString(36).slice(2, 10) + "A1!";

  // 1. Sign-up of a non-allowlisted email is blocked by the database trigger.
  const stranger = await admin.auth.admin.createUser({
    email: "stranger@elsewhere.example",
    password,
    email_confirm: true,
  });
  check("non-allowlisted user cannot be created", Boolean(stranger.error), stranger.error?.message ?? "created!");

  // 2. Allowlisted principal can be created and gets a profile automatically.
  const allow = await admin.from("allowed_emails").upsert({ email, role: "principal", full_name: "Demo CPA" });
  check("allowlist row inserted (service role)", !allow.error, allow.error?.message);
  const existing = await admin.auth.admin.listUsers();
  for (const u of existing.data?.users ?? []) if (u.email === email) await admin.auth.admin.deleteUser(u.id);
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  check("allowlisted user created", !created.error, created.error?.message);
  const uid = created.data.user?.id;
  const profile = await admin.from("users").select("*").eq("id", uid).maybeSingle();
  check(
    "profile row created by trigger with principal role",
    profile.data?.role === "principal" && profile.data?.is_active === true,
    JSON.stringify(profile.data),
  );

  // 3. Anonymous: nothing readable, nothing writable.
  const anon = createClient(URL, PUB, { auth: { persistSession: false } });
  for (const table of ["clients", "entities", "accounts", "statement_lines", "audit_logs", "users", "allowed_emails"]) {
    const r = await anon.from(table).select("id", { count: "exact", head: false }).limit(5);
    check(`anon reads nothing from ${table}`, (r.data ?? []).length === 0, r.error?.message ?? `${(r.data ?? []).length} rows`);
  }
  const anonInsert = await anon.from("clients").insert({ name: "Hacker", code: "HX" });
  check("anon cannot insert a client", Boolean(anonInsert.error), anonInsert.error?.message ?? "inserted!");

  // 4. Signed-in principal through the typed store (RLS applies).
  const userClient = createClient(URL, PUB, { auth: { persistSession: false } });
  const signIn = await userClient.auth.signInWithPassword({ email, password });
  check("password sign-in works", !signIn.error, signIn.error?.message);
  const store = new SupabaseStore(userClient);

  const clients = await store.list("clients", { orderBy: "name" });
  check("store.list clients", clients.length === 3, `${clients.length} clients`);
  const entities = await store.list("entities", { where: { client_id: clients.map((c) => c.id) } });
  check("store.list with IN filter", entities.length >= 5, `${entities.length} entities`);
  const lines = await store.list("statement_lines", { where: { entity_id: entities.map((e) => e.id) } });
  const expected = buildDemoDataset().statement_lines.length;
  check("store.list returns every seeded statement line", lines.length === expected, `${lines.length} of ${expected}`);
  const excluded = await store.list("entities", { where: { is_excluded: true } });
  check("boolean equality filter", excluded.length >= 1, `${excluded.length} excluded`);
  const nullCheck = await store.list("open_questions", { where: { client_answer: null } });
  check("IS NULL filter", nullCheck.length >= 1, `${nullCheck.length} unanswered`);

  const one = await store.get("clients", clients[0].id);
  check("store.get", one?.id === clients[0].id);

  // insert / update / remove on a derived-data table
  const ent = entities.find((e) => !e.is_excluded)!;
  const [cal] = await store.insert("calendar_events", [
    {
      client_id: ent.client_id,
      entity_id: ent.id,
      title: "Supabase check milestone",
      event_date: "2026-12-31",
      kind: "custom",
    } as never,
  ]);
  check("store.insert returns the row with defaults", Boolean(cal?.id) && cal.title === "Supabase check milestone");
  const upd = await store.update("calendar_events", cal.id, { title: "Renamed" } as never);
  check("store.update", upd.title === "Renamed");
  const removed = await store.remove("calendar_events", { id: cal.id } as never);
  check("store.remove", removed === 1, `${removed} removed`);

  // 5. Private storage
  const path = `check/${Date.now()}-statement.txt`;
  const bytes = new TextEncoder().encode("private statement bytes");
  await store.putFile(path, bytes, "text/plain");
  const back = await store.getFile(path);
  check("signed-in user can store and read a file", back !== null && new TextDecoder().decode(back) === "private statement bytes");
  const anonStore = new SupabaseStore(anon);
  check("anon cannot read the stored file", (await anonStore.getFile(path)) === null);
  const pub = await fetch(`${URL}/storage/v1/object/public/documents/${path}`);
  check("no public URL for the file", pub.status >= 400, `HTTP ${pub.status}`);
  let anonUploadBlocked = false;
  try {
    await anonStore.putFile(`check/anon-${Date.now()}.txt`, bytes, "text/plain");
  } catch {
    anonUploadBlocked = true;
  }
  check("anon cannot upload", anonUploadBlocked);

  // 5b. Files in transit: a user may delete only their own staged uploads. Filed documents stay principal-only.
  const staffEmail = "staff-check@zema.example";
  await admin.from("allowed_emails").upsert({ email: staffEmail, role: "staff", full_name: "Staff Check" });
  const staffPassword = "Local-test-" + Math.random().toString(36).slice(2, 10) + "B2!";
  const known = (await admin.auth.admin.listUsers()).data.users.find((u) => u.email === staffEmail);
  if (known) await admin.auth.admin.updateUserById(known.id, { password: staffPassword });
  const staffId = known?.id ?? (await admin.auth.admin.createUser({ email: staffEmail, password: staffPassword, email_confirm: true })).data.user?.id;
  await admin.from("users").update({ is_active: true }).eq("id", staffId ?? "");
  const staffClient = createClient(URL, PUB, { auth: { persistSession: false, autoRefreshToken: false } });
  const staffSignIn = await staffClient.auth.signInWithPassword({ email: staffEmail, password: staffPassword });
  check("staff sign-in works", !staffSignIn.error && Boolean(staffId), staffSignIn.error?.message);
  const staffStore = new SupabaseStore(staffClient);

  const ownStaged = `incoming/${staffId}/${crypto.randomUUID()}/statement.txt`;
  await staffStore.putFile(ownStaged, bytes, "text/plain");
  const stagedThere = (await staffStore.getFile(ownStaged)) !== null;
  await staffStore.removeFile(ownStaged);
  check("staff can stage a file and remove their own staged copy", stagedThere && (await store.getFile(ownStaged)) === null);

  const principalStaged = `incoming/${uid}/${crypto.randomUUID()}/statement.txt`;
  await store.putFile(principalStaged, bytes, "text/plain");
  await staffStore.removeFile(principalStaged).catch(() => undefined);
  check("staff cannot remove another user's staged file", (await store.getFile(principalStaged)) !== null);
  await store.removeFile(principalStaged);
  check("the owner can remove it", (await store.getFile(principalStaged)) === null);

  await staffStore.removeFile(path).catch(() => undefined);
  check("staff cannot delete a filed document", (await store.getFile(path)) !== null);

  const usage = await admin
    .from("llm_usage")
    .insert({ task: "system_check", model: "check", input_tokens: 1, output_tokens: 1 })
    .select("id")
    .maybeSingle();
  check("usage accepts the system check task", !usage.error, usage.error?.message);
  if (usage.data?.id) await admin.from("llm_usage").delete().eq("id", usage.data.id);
  await admin.from("users").update({ is_active: false }).eq("id", staffId ?? "");

  // 6. Database rules (guardrails as constraints)
  const aps = await store.list("account_periods", { where: { entity_id: entities.map((e) => e.id) } });
  const withVariance = aps.find((a) => (a.unexplained_cents ?? 0) !== 0);
  let blocked = false;
  let msg = "";
  if (withVariance) {
    try {
      await store.update("account_periods", withVariance.id, { recon_status: "verified" } as never);
    } catch (e) {
      blocked = true;
      msg = (e as Error).message;
    }
  }
  check("cannot verify a reconciliation with unexplained variance", Boolean(withVariance) && blocked, msg.slice(0, 90));

  const holds = await store.list("hold_items", { where: { status: "open" }, limit: 1 });
  let holdBlocked = false;
  try {
    await store.update("hold_items", holds[0].id, { status: "approved" } as never);
  } catch (e) {
    holdBlocked = true;
    msg = (e as Error).message;
  }
  check("cannot approve a hold without a decision and approver", holdBlocked, msg.slice(0, 90));

  const payeeOnly = (await store.list("hold_items", { where: { evidence_type: "payee_only" }, limit: 1 }))[0];
  let confBlocked = false;
  if (payeeOnly) {
    try {
      await store.update("hold_items", payeeOnly.id, { confidence: "high" } as never);
    } catch (e) {
      confBlocked = true;
      msg = (e as Error).message;
    }
  }
  check("payee-only evidence can never be high confidence", Boolean(payeeOnly) && confBlocked, msg.slice(0, 90));

  const drafts = await store.list("qbo_action_batches", { limit: 5 });
  const anyBatch = drafts[0];
  let batchBlocked = false;
  if (anyBatch) {
    try {
      await store.update("qbo_action_batches", anyBatch.id, { status: "approved", approved_by: null, approved_at: null } as never);
    } catch (e) {
      batchBlocked = true;
      msg = (e as Error).message;
    }
  }
  check("a batch cannot be approved without an approver", Boolean(anyBatch) && batchBlocked, msg.slice(0, 90));

  // 7. Append-only logs
  const logs = await store.list("audit_logs", { limit: 1 });
  const before = logs[0];
  const tryUpdate = await userClient.from("audit_logs").update({ summary: "tampered" }).eq("id", before.id).select();
  const tryDelete = await userClient.from("audit_logs").delete().eq("id", before.id).select();
  const after = await store.get("audit_logs", before.id);
  check(
    "audit log cannot be edited or deleted",
    after?.summary === before.summary && (tryUpdate.data ?? []).length === 0 && (tryDelete.data ?? []).length === 0,
    `${tryUpdate.error?.message ?? "update: 0 rows"}; ${tryDelete.error?.message ?? "delete: 0 rows"}`,
  );

  // 8. Deactivated users lose access immediately
  await admin.from("users").update({ is_active: false }).eq("id", uid);
  const afterDeactivate = await store.list("clients");
  check("deactivated user reads nothing", afterDeactivate.length === 0, `${afterDeactivate.length} clients`);
  await admin.from("users").update({ is_active: true }).eq("id", uid);

  // cleanup the storage object (principal may delete)
  await userClient.storage.from("documents").remove([path]);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
