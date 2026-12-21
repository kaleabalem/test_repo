import { beforeEach, describe, expect, it } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { DEFAULT_POSTING_RULES } from "@/lib/db/defaults";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Store } from "@/lib/db/store";
import type { Account, Client, Entity } from "@/lib/db/types";
import { buildDemoDataset } from "@/lib/seed/demo";
import {
  containsFullIdentifier,
  createAccount,
  createClient,
  createEntity,
  loadPracticeSettings,
  parseAccountMask,
  parseEinLast4,
  setClientArchived,
  updateAccount,
  updateClient,
  updateEntity,
  updateSettings,
  type AccountInput,
  type ClientInput,
  type EntityInput,
  type SettingsInput,
} from "@/lib/services/registry";

const principal: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };
const staff: SessionUser = { id: "u2", email: "staff@example.com", name: "Test Staff", role: "staff" };
const PERIOD = "2026-11";

let store: MemoryStore;
let touring: Entity;
let foundation: Entity;
let tourCard: Account;
let marlowe: Client;

beforeEach(async () => {
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  const entities = await store.list("entities");
  touring = entities.find((e) => e.name === "Vance Touring LLC")!;
  foundation = entities.find((e) => e.name === "Vance Family Foundation")!;
  tourCard = (await store.list("accounts", { where: { entity_id: touring.id } })).find((a) => a.name === "Tour Card")!;
  marlowe = (await store.get("clients", touring.client_id))!;
});

/** The values the entity form sends for an entity as it stands. */
function entityForm(e: Entity, over: Partial<EntityInput> = {}): EntityInput {
  const r = { ...DEFAULT_POSTING_RULES, ...e.posting_rules };
  return {
    name: e.name,
    short_name: e.short_name,
    entity_type: e.entity_type,
    qbo_company_name: e.qbo_company_name ?? "",
    qbo_subscription: e.qbo_subscription,
    accounting_basis: e.accounting_basis,
    ein_last4: e.ein_last4 ?? "",
    is_excluded: e.is_excluded,
    exclusion_reason: e.exclusion_reason ?? "",
    recon_due_days: String(e.recon_due_days),
    package_due_day: String(e.package_due_day),
    blank_vendor_on_feed: r.blank_vendor_on_feed,
    structured_memo: r.structured_memo,
    stop_threshold: (r.stop_threshold_cents / 100).toFixed(2),
    auto_lane_under: r.auto_lane_under_cents === null ? "" : (r.auto_lane_under_cents / 100).toFixed(2),
    personal_card_by_merchant: r.personal_card_by_merchant,
    batch_size: String(r.batch_size),
    posting_notes: r.notes,
    ...over,
  };
}

function accountForm(a: Account, over: Partial<AccountInput> = {}): AccountInput {
  return {
    name: a.name,
    institution: a.institution,
    account_type: a.account_type,
    currency: a.currency,
    account_mask: a.account_mask,
    qbo_account_name: a.qbo_account_name ?? "",
    statement_close_day: String(a.statement_close_day),
    is_excluded: a.is_excluded,
    exclusion_reason: a.exclusion_reason ?? "",
    feed_status: a.feed_status,
    feed_error_code: a.feed_error_code ?? "",
    is_active: a.is_active,
    ...over,
  };
}

function clientForm(c: Client, over: Partial<ClientInput> = {}): ClientInput {
  return {
    name: c.name,
    code: c.code,
    kind: c.kind,
    music_modules_enabled: c.music_modules_enabled,
    primary_contact_name: c.primary_contact_name ?? "",
    primary_contact_email: c.primary_contact_email ?? "",
    manager_name: c.manager_name ?? "",
    manager_email: c.manager_email ?? "",
    bookkeeper_name: c.bookkeeper_name ?? "",
    bookkeeper_email: c.bookkeeper_email ?? "",
    notes: c.notes ?? "",
    ...over,
  };
}

const NEW_CLIENT: ClientInput = {
  name: "Harbor Lane Studio",
  code: "HLS",
  kind: "business",
  music_modules_enabled: false,
  primary_contact_name: "Dana Okafor",
  primary_contact_email: "dana@harborlane.example",
  manager_name: "",
  manager_email: "",
  bookkeeper_name: "",
  bookkeeper_email: "",
  notes: "",
};

const NEW_ENTITY: EntityInput = {
  name: "Harbor Lane Studio LLC",
  short_name: "Harbor Lane",
  entity_type: "operating_llc",
  qbo_company_name: "Harbor Lane Studio LLC",
  qbo_subscription: "essentials",
  accounting_basis: "cash",
  ein_last4: "4821",
  is_excluded: false,
  exclusion_reason: "",
  recon_due_days: "10",
  package_due_day: "20",
  blank_vendor_on_feed: true,
  structured_memo: true,
  stop_threshold: "25,000",
  auto_lane_under: "500",
  personal_card_by_merchant: true,
  batch_size: "8",
  posting_notes: "",
};

const NEW_ACCOUNT: AccountInput = {
  name: "Operating Checking",
  institution: "First Harbor Bank",
  account_type: "checking",
  currency: "USD",
  account_mask: "7719",
  qbo_account_name: "Operating Checking (7719)",
  statement_close_day: "31",
  is_excluded: false,
  exclusion_reason: "",
  feed_status: "ok",
  feed_error_code: "",
  is_active: true,
};

const auditFor = (id: string) => store.list("audit_logs", { where: { subject_id: id } });

describe("identifier guards", () => {
  it("accepts exactly four digits for an EIN and nothing longer", () => {
    expect(parseEinLast4("7362")).toBe("7362");
    expect(parseEinLast4("")).toBeNull();
    for (const bad of ["12-3456789", "123456789", "73621", "736", "73a2"]) {
      expect(() => parseEinLast4(bad), bad).toThrow(/exactly the last 4 digits/);
    }
  });

  it("accepts exactly four characters for an account number and nothing longer", () => {
    expect(parseAccountMask("8830")).toBe("8830");
    for (const bad of ["4111111111111111", "88301", "883", "", "88 0"]) {
      expect(() => parseAccountMask(bad), bad).toThrow(/exactly the last 4 characters/);
    }
  });

  it("never repeats the rejected number in the error", () => {
    const full = "4111111111111111";
    let message = "";
    try {
      parseAccountMask(full);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(full);
  });

  it("spots full identifiers in free text and leaves ordinary text alone", () => {
    expect(containsFullIdentifier("EIN 12-3456789")).toBe(true);
    expect(containsFullIdentifier("card 4111 1111 1111 1111")).toBe(true);
    expect(containsFullIdentifier("acct 000123456789")).toBe(true);
    expect(containsFullIdentifier("SSN 123-45-6789")).toBe(true);
    expect(containsFullIdentifier("Operating Checking (4471)")).toBe(false);
    expect(containsFullIdentifier("Fall tour runs through mid December 2026")).toBe(false);
    expect(containsFullIdentifier("Stop at $25,000.00")).toBe(false);
  });
});

describe("entities", () => {
  it("saves a new stop threshold as integer cents and audits the change", async () => {
    const { entity, message } = await updateEntity(store, principal, touring.id, entityForm(touring, { stop_threshold: "30,000" }), PERIOD);
    expect(message).toBe("Vance Touring LLC saved.");
    expect(entity.posting_rules.stop_threshold_cents).toBe(3_000_000);
    // Rules that were not edited are carried over untouched.
    expect(entity.posting_rules.batch_size).toBe(touring.posting_rules.batch_size);
    expect(entity.posting_rules.notes).toBe(touring.posting_rules.notes);

    const stored = await store.get("entities", touring.id);
    expect(stored?.posting_rules.stop_threshold_cents).toBe(3_000_000);

    const logs = await auditFor(touring.id);
    const entry = logs.find((l) => l.action === "entity.update");
    expect(entry).toBeTruthy();
    expect(entry?.summary).toContain("Stop threshold $25,000.00 to $30,000.00");
    expect(entry?.entity_id).toBe(touring.id);
    expect(entry?.client_id).toBe(touring.client_id);
  });

  it("writes nothing and no audit entry when nothing changed", async () => {
    const before = (await store.list("audit_logs")).length;
    const { message } = await updateEntity(store, principal, touring.id, entityForm(touring), PERIOD);
    expect(message).toBe("No changes to save.");
    expect((await store.list("audit_logs")).length).toBe(before);
  });

  it("refuses a full EIN and stores nothing", async () => {
    await expect(updateEntity(store, principal, touring.id, entityForm(touring, { ein_last4: "12-3456789" }), PERIOD)).rejects.toThrow(
      /Full EINs are never stored/,
    );
    expect((await store.get("entities", touring.id))?.ein_last4).toBe(touring.ein_last4);
  });

  it("refuses a full account number hidden in a free text field", async () => {
    await expect(
      updateEntity(store, principal, touring.id, entityForm(touring, { posting_notes: "Wire from acct 000123456789" }), PERIOD),
    ).rejects.toThrow(/Keep only the last 4 digits/);
  });

  it("validates the posting rule ranges", async () => {
    const attempt = (over: Partial<EntityInput>) => updateEntity(store, principal, touring.id, entityForm(touring, over), PERIOD);
    await expect(attempt({ stop_threshold: "" })).rejects.toThrow(/Stop threshold is required/);
    await expect(attempt({ stop_threshold: "abc" })).rejects.toThrow(/dollar amount/);
    await expect(attempt({ stop_threshold: "0" })).rejects.toThrow(/more than \$0\.00/);
    await expect(attempt({ auto_lane_under: "30,000" })).rejects.toThrow(/lower than the stop threshold/);
    await expect(attempt({ batch_size: "4" })).rejects.toThrow(/5 to 10/);
    await expect(attempt({ batch_size: "11" })).rejects.toThrow(/5 to 10/);
    await expect(attempt({ package_due_day: "29" })).rejects.toThrow(/1 to 28/);
    await expect(attempt({ recon_due_days: "0" })).rejects.toThrow(/1 to 60/);
    await expect(attempt({ name: "  " })).rejects.toThrow(/required/);
    await expect(attempt({ entity_type: "shell_company" })).rejects.toThrow(/Choose a valid/);
  });

  it("turns the auto lane off when the amount is left blank", async () => {
    const { entity } = await updateEntity(store, principal, touring.id, entityForm(touring, { auto_lane_under: "" }), PERIOD);
    expect(entity.posting_rules.auto_lane_under_cents).toBeNull();
  });

  it("needs a reason to exclude an entity, then takes it out of the close", async () => {
    await expect(updateEntity(store, principal, touring.id, entityForm(touring, { is_excluded: true }), PERIOD)).rejects.toThrow(
      /Say why this entity is excluded/,
    );
    const { entity } = await updateEntity(
      store,
      principal,
      touring.id,
      entityForm(touring, { is_excluded: true, exclusion_reason: "Moved to another firm" }),
      PERIOD,
    );
    expect(entity.is_excluded).toBe(true);
    expect(entity.exclusion_reason).toBe("Moved to another firm");
    const entry = (await auditFor(touring.id)).find((l) => l.action === "entity.update");
    expect(entry?.summary).toContain("Excluded / Non-LLC off to on");
  });

  it("moves open recon deadlines when the recon target changes and leaves verified months alone", async () => {
    const before = await store.list("account_periods", { where: { entity_id: touring.id, period: PERIOD } });
    expect(before.length).toBeGreaterThan(0);
    await updateEntity(store, principal, touring.id, entityForm(touring, { recon_due_days: "12" }), PERIOD);
    const after = await store.list("account_periods", { where: { entity_id: touring.id, period: PERIOD } });
    expect(before.some((ap) => ap.recon_status !== "verified")).toBe(true);
    for (const ap of after) {
      const was = before.find((b) => b.id === ap.id)!;
      if (was.recon_status === "verified") expect(ap.recon_due_on).toBe(was.recon_due_on);
      else expect((ap.recon_due_on ?? "") > (was.recon_due_on ?? "")).toBe(true);
    }
    // Earlier months keep the deadline they were worked against.
    const earlier = await store.list("account_periods", { where: { entity_id: touring.id, period: "2026-10" } });
    const earlierBefore = buildDemoDataset("2026-12-21").account_periods.filter((ap) => ap.period === "2026-10");
    for (const ap of earlier) {
      const was = earlierBefore.find((b) => b.account_id === ap.account_id);
      if (was) expect(ap.recon_due_on).toBe(was.recon_due_on);
    }
  });
});

describe("accounts", () => {
  it("saves an account edit with the last 4 only and audits it", async () => {
    const { account } = await updateAccount(
      store,
      principal,
      tourCard.id,
      accountForm(tourCard, { feed_status: "ok", feed_error_code: "377" }),
      PERIOD,
    );
    expect(account.feed_status).toBe("ok");
    // An error code only means something while the feed is in error.
    expect(account.feed_error_code).toBeNull();
    expect(account.account_mask).toBe("8830");
    const entry = (await auditFor(tourCard.id)).find((l) => l.action === "account.update");
    expect(entry?.summary).toContain("Tour Card ...8830");
    expect(entry?.entity_id).toBe(touring.id);
  });

  it("refuses a full account number and stores nothing", async () => {
    await expect(
      updateAccount(store, principal, tourCard.id, accountForm(tourCard, { account_mask: "4111111111111111" }), PERIOD),
    ).rejects.toThrow(/Full account numbers are never stored/);
    expect((await store.get("accounts", tourCard.id))?.account_mask).toBe("8830");
  });

  it("validates the statement close day, currency and exclusion reason", async () => {
    const attempt = (over: Partial<AccountInput>) => updateAccount(store, principal, tourCard.id, accountForm(tourCard, over), PERIOD);
    await expect(attempt({ statement_close_day: "0" })).rejects.toThrow(/1 to 31/);
    await expect(attempt({ statement_close_day: "32" })).rejects.toThrow(/1 to 31/);
    await expect(attempt({ statement_close_day: "15.5" })).rejects.toThrow(/whole number/);
    await expect(attempt({ currency: "dollars" })).rejects.toThrow(/three letter code/);
    await expect(attempt({ is_excluded: true, exclusion_reason: "" })).rejects.toThrow(/Say why this account is excluded/);
    await expect(attempt({ account_type: "brokerage" })).rejects.toThrow(/Choose a valid/);
  });

  it("deactivating an account keeps the row and drops it from the entity's close", async () => {
    const { account } = await updateAccount(store, principal, tourCard.id, accountForm(tourCard, { is_active: false }), PERIOD);
    expect(account.is_active).toBe(false);
    expect(await store.get("accounts", tourCard.id)).toBeTruthy();
    const entry = (await auditFor(tourCard.id)).find((l) => l.action === "account.update");
    expect(entry?.summary).toContain("Active on to off");
  });

  it("does not open a close for an account under an excluded entity", async () => {
    const closesBefore = (await store.list("close_periods", { where: { entity_id: foundation.id } })).length;
    const { account } = await createAccount(store, principal, foundation.id, NEW_ACCOUNT, PERIOD);
    expect(account.entity_id).toBe(foundation.id);
    expect((await store.list("close_periods", { where: { entity_id: foundation.id } })).length).toBe(closesBefore);
    expect((await store.list("account_periods", { where: { account_id: account.id } })).length).toBe(0);
  });
});

describe("clients", () => {
  it("creates a client, an entity and an account, each with an audit entry", async () => {
    const { client } = await createClient(store, principal, NEW_CLIENT);
    expect(client.code).toBe("HLS");
    expect(client.is_archived).toBe(false);
    expect((await auditFor(client.id)).map((l) => l.action)).toContain("client.create");

    const { entity } = await createEntity(store, principal, client.id, NEW_ENTITY);
    expect(entity.client_id).toBe(client.id);
    expect(entity.ein_last4).toBe("4821");
    expect(entity.posting_rules.stop_threshold_cents).toBe(2_500_000);
    expect(entity.posting_rules.auto_lane_under_cents).toBe(50_000);
    expect((await auditFor(entity.id)).map((l) => l.action)).toContain("entity.create");

    const { account } = await createAccount(store, principal, entity.id, NEW_ACCOUNT, PERIOD);
    expect(account.entity_id).toBe(entity.id);
    expect(account.account_mask).toBe("7719");
    expect(account.statement_close_day).toBe(31);
    expect((await auditFor(account.id)).map((l) => l.action)).toContain("account.create");
  });

  it("requires a name, a unique short code and well formed emails", async () => {
    await expect(createClient(store, principal, { ...NEW_CLIENT, name: "" })).rejects.toThrow(/required/);
    await expect(createClient(store, principal, { ...NEW_CLIENT, code: marlowe.code })).rejects.toThrow(/already used by Marlowe Vance/);
    await expect(createClient(store, principal, { ...NEW_CLIENT, code: "toolongcode" })).rejects.toThrow(/2 to 6 letters or digits/);
    await expect(createClient(store, principal, { ...NEW_CLIENT, primary_contact_email: "dana at harborlane" })).rejects.toThrow(
      /does not look like an email address/,
    );
    await expect(createClient(store, principal, { ...NEW_CLIENT, kind: "charity" })).rejects.toThrow(/Choose a valid/);
  });

  it("updates contacts and the music modules toggle", async () => {
    const { client } = await updateClient(
      store,
      principal,
      marlowe.id,
      clientForm(marlowe, { manager_email: "inez@newmgmt.example", music_modules_enabled: false }),
    );
    expect(client.manager_email).toBe("inez@newmgmt.example");
    expect(client.music_modules_enabled).toBe(false);
    const entry = (await auditFor(marlowe.id)).find((l) => l.action === "client.update");
    expect(entry?.summary).toContain("Music and touring modules on to off");
  });

  it("archives and restores without deleting anything", async () => {
    const entitiesBefore = (await store.list("entities", { where: { client_id: marlowe.id } })).length;
    const archived = await setClientArchived(store, principal, marlowe.id, true);
    expect(archived.client.is_archived).toBe(true);
    expect((await store.list("entities", { where: { client_id: marlowe.id } })).length).toBe(entitiesBefore);
    await expect(createEntity(store, principal, marlowe.id, NEW_ENTITY)).rejects.toThrow(/Restore this client/);

    const restored = await setClientArchived(store, principal, marlowe.id, false);
    expect(restored.client.is_archived).toBe(false);
    const actions = (await auditFor(marlowe.id)).map((l) => l.action);
    expect(actions).toContain("client.archive");
    expect(actions).toContain("client.restore");
  });
});

describe("practice settings", () => {
  async function form(over: Partial<SettingsInput> = {}): Promise<SettingsInput> {
    const [s] = await store.list("app_settings", { limit: 1 });
    return {
      practice_name: s.practice_name,
      timezone: s.timezone,
      unanswered_days: String(s.unanswered_days),
      digest_frequency: s.digest_frequency,
      digest_email: s.digest_email ?? "",
      default_batch_size: String(s.default_batch_size),
      date_window_days: String(s.date_window_days),
      ...over,
    };
  }

  it("saves a change and audits it", async () => {
    const { settings, message } = await updateSettings(store, principal, await form({ unanswered_days: "9" }));
    expect(message).toBe("Settings saved.");
    expect(settings.unanswered_days).toBe(9);
    const entry = (await store.list("audit_logs", { where: { action: "settings.update" } })).at(-1);
    expect(entry?.summary).toContain("Unanswered days 7 to 9");
  });

  it("is principal only", async () => {
    await expect(updateSettings(store, staff, await form({ unanswered_days: "9" }))).rejects.toThrow(/Only the principal/);
    expect((await store.list("app_settings", { limit: 1 }))[0].unanswered_days).toBe(7);
  });

  it("validates the timezone, ranges and digest address", async () => {
    await expect(updateSettings(store, principal, await form({ timezone: "Mars/Olympus" }))).rejects.toThrow(/valid timezone/);
    await expect(updateSettings(store, principal, await form({ unanswered_days: "0" }))).rejects.toThrow(/1 to 90/);
    await expect(updateSettings(store, principal, await form({ default_batch_size: "25" }))).rejects.toThrow(/5 to 10/);
    await expect(updateSettings(store, principal, await form({ date_window_days: "11" }))).rejects.toThrow(/0 to 10/);
    await expect(updateSettings(store, principal, await form({ digest_frequency: "daily", digest_email: "" }))).rejects.toThrow(
      /turn the digest off/,
    );
    await expect(updateSettings(store, principal, await form({ digest_email: "not an email" }))).rejects.toThrow(
      /does not look like an email address/,
    );
    const off = await updateSettings(store, principal, await form({ digest_frequency: "off", digest_email: "" }));
    expect(off.settings.digest_frequency).toBe("off");
    expect(off.settings.digest_email).toBeNull();
  });

  describe("on a new database, before a settings row exists", () => {
    const DEFAULTS = {
      practice_name: "Zema Finance LLC",
      timezone: "America/New_York",
      unanswered_days: 7,
      digest_frequency: "weekly",
      digest_email: null,
      default_batch_size: 8,
      date_window_days: 3,
    };

    beforeEach(async () => {
      const [row] = await store.list("app_settings", { limit: 1 });
      await store.remove("app_settings", { id: row.id });
    });

    /** The same store, except that creating the settings row runs `onInsert` instead. */
    function settingsInsert(onInsert: () => Promise<never>): Store {
      return new Proxy(store, {
        get(target, prop) {
          if (prop === "insert") {
            return (table: string, rows: unknown[]) =>
              table === "app_settings" ? onInsert() : (target.insert as unknown as (t: string, r: unknown[]) => Promise<unknown[]>).call(target, table, rows);
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }) as Store;
    }

    it("creates the row once, on the principal's first page", async () => {
      const first = await loadPracticeSettings(store);
      expect(first).toMatchObject(DEFAULTS);
      const second = await loadPracticeSettings(store);
      expect(second.id).toBe(first.id);
      expect(await store.list("app_settings")).toHaveLength(1);
    });

    it("gives anyone else the defaults without storing them, since only the principal may write settings", async () => {
      // What the database answers a staff user under row level security.
      const asStaff = settingsInsert(async () => {
        throw new Error('Database insert on app_settings failed: new row violates row-level security policy for table "app_settings"');
      });
      expect(await loadPracticeSettings(asStaff)).toMatchObject(DEFAULTS);
      expect(await store.list("app_settings")).toHaveLength(0);

      // Once the principal has signed in, everyone reads the stored row.
      const stored = await loadPracticeSettings(store);
      expect((await loadPracticeSettings(asStaff)).id).toBe(stored.id);
    });

    it("reads the row another request created a moment ago", async () => {
      let other: string | null = null;
      const racing = settingsInsert(async () => {
        other = (await store.insert("app_settings", [{}]))[0].id;
        throw new Error("Database insert on app_settings failed: duplicate key value violates unique constraint");
      });
      const settings = await loadPracticeSettings(racing);
      expect(settings.id).toBe(other);
      expect(await store.list("app_settings")).toHaveLength(1);
    });
  });
});
