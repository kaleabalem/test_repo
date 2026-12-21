"use client";

import { createBrowserClient } from "@supabase/ssr";

/** The project URL and publishable key the browser may use, or null when Supabase is not configured. */
export function supabaseBrowserConfig(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return url && key ? { url: url.replace(/\/+$/, ""), key } : null;
}

/**
 * Browser client. Used by the sign-in form, and by the vault to send a file straight to
 * private storage under the signed-in user's own session. All data access is server-side.
 */
export function createSupabaseBrowserClient() {
  const config = supabaseBrowserConfig();
  if (!config) throw new Error("Supabase is not configured.");
  return createBrowserClient(config.url, config.key);
}
