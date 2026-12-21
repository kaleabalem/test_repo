/**
 * Environment access in one place. Server-only values are read lazily so that
 * nothing here leaks into a client bundle (only NEXT_PUBLIC_* values are inlined).
 */

export type RunMode = "supabase" | "demo" | "unconfigured";

export function supabaseUrl(): string | undefined {
  return process.env.NEXT_PUBLIC_SUPABASE_URL || undefined;
}

/** Publishable key (new naming) or anon key (legacy naming). Safe for the browser: RLS does the work. */
export function supabasePublicKey(): string | undefined {
  return (
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    undefined
  );
}

/** Secret key. Used only by the scheduled digest route, which has no user session. */
export function supabaseSecretKey(): string | undefined {
  return process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || undefined;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(supabaseUrl() && supabasePublicKey());
}

/**
 * - supabase: real auth, RLS and storage.
 * - demo: seeded in-memory data and no login. On when DEMO_MODE=true, or when
 *   Supabase is not configured outside production (local development).
 * - unconfigured: production without Supabase and without DEMO_MODE. The app
 *   fails closed and shows a setup page instead of serving data without auth.
 */
export function runMode(): RunMode {
  if (process.env.DEMO_MODE === "true") return "demo";
  if (isSupabaseConfigured()) return "supabase";
  if (process.env.NODE_ENV !== "production") return "demo";
  return "unconfigured";
}

export function isDemoMode(): boolean {
  return runMode() === "demo";
}

/** Comma-separated emails and/or @domains allowed to sign in. Checked in addition to the database allowlist. */
export function allowedEmails(): string[] {
  return (process.env.ZEMA_ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(email: string): boolean {
  const list = allowedEmails();
  if (list.length === 0) return true; // database allowlist is still enforced
  const e = email.trim().toLowerCase();
  return list.some((entry) => (entry.startsWith("@") ? e.endsWith(entry) : e === entry));
}

export function anthropicConfigured(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

/** Fast structured extraction and bulk classification. */
export function fastModel(): string {
  return process.env.ANTHROPIC_FAST_MODEL || "claude-sonnet-5-5";
}

/** Multi-document tie-outs, settlement audits and monthly commentary. */
export function deepModel(): string {
  return process.env.ANTHROPIC_DEEP_MODEL || "claude-opus-5-5";
}

export function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

export function emailFrom(): string {
  return process.env.EMAIL_FROM || "ZEMA Finance <close@example.com>";
}

export function cronSecret(): string | undefined {
  return process.env.CRON_SECRET || undefined;
}

export function appUrl(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:3000")
  );
}
