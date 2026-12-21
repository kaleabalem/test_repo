import "server-only";

import path from "node:path";

import { runMode } from "@/lib/env";
import { buildDemoDataset, SEED_VERSION } from "@/lib/seed/demo";
import { createSupabaseServerClient, createSupabaseServiceClient } from "@/lib/supabase/server";

import { loadPersisted, MemoryStore } from "./memory-store";
import type { Store } from "./store";
import { SupabaseStore } from "./supabase-store";

export type { Store, Where, ListOptions } from "./store";
export type { NewRow } from "./defaults";
export * from "./types";

const PERSIST_DIR = path.join(process.cwd(), ".data");

type Global = typeof globalThis & { __zemaDemoStore?: Promise<MemoryStore> };

async function createDemoStore(): Promise<MemoryStore> {
  const persisted = await loadPersisted(PERSIST_DIR, SEED_VERSION);
  const data = persisted ?? buildDemoDataset();
  return new MemoryStore(data, PERSIST_DIR, { version: SEED_VERSION });
}

function demoStore(): Promise<MemoryStore> {
  const g = globalThis as Global;
  if (!g.__zemaDemoStore) g.__zemaDemoStore = createDemoStore();
  return g.__zemaDemoStore;
}

/** Throw away local demo edits and reseed. Demo mode only. */
export async function resetDemoStore(): Promise<void> {
  if (runMode() !== "demo") throw new Error("Reset is only available in demo mode.");
  const g = globalThis as Global;
  const store = new MemoryStore(buildDemoDataset(), PERSIST_DIR, { version: SEED_VERSION });
  g.__zemaDemoStore = Promise.resolve(store);
  // Force a write so the reseeded data replaces the persisted copy.
  const settings = await store.list("app_settings", { limit: 1 });
  if (settings[0]) await store.update("app_settings", settings[0].id, {});
}

/**
 * The data store for the current request.
 *   - Supabase mode: the signed-in user's session, with RLS.
 *   - Demo mode: the seeded in-memory dataset.
 * Fails closed when the app is deployed without either.
 */
export async function db(): Promise<Store> {
  const mode = runMode();
  if (mode === "supabase") return new SupabaseStore(await createSupabaseServerClient());
  if (mode === "demo") return demoStore();
  throw new Error("ZEMA Close is not configured. Set the Supabase environment variables.");
}

/** Store for scheduled jobs that run without a user session (digest emails). */
export async function serviceDb(): Promise<Store> {
  const mode = runMode();
  if (mode === "supabase") return new SupabaseStore(createSupabaseServiceClient());
  if (mode === "demo") return demoStore();
  throw new Error("ZEMA Close is not configured.");
}
