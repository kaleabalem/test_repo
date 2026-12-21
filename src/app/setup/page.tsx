import type { Metadata } from "next";

export const metadata: Metadata = { title: "Setup required" };

const VARS: { name: string; note: string }[] = [
  { name: "NEXT_PUBLIC_SUPABASE_URL", note: "Your Supabase project URL." },
  { name: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", note: "The publishable (anon) key. Row-level security does the protecting." },
  { name: "SUPABASE_SECRET_KEY", note: "Server only. Used by the scheduled digest." },
  { name: "ANTHROPIC_API_KEY", note: "Server only. Without it the app runs on its rules engine alone." },
  { name: "ZEMA_ALLOWED_EMAILS", note: "Optional second allowlist, e.g. @yourfirm.com." },
];

/**
 * Shown when the app is deployed without a database. It fails closed: no data
 * is served and nothing is reachable until Supabase is configured.
 */
export default function SetupPage() {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="card-surface w-full max-w-xl p-6">
        <h1 className="text-lg font-semibold tracking-tight">ZEMA Close is not configured yet</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This deployment has no database connection, so it is locked. Add the environment variables below in your hosting
          settings, redeploy, and the sign-in page will appear. Step-by-step instructions are in DEPLOY.md.
        </p>
        <ul className="mt-5 divide-y divide-border rounded-lg border border-border">
          {VARS.map((v) => (
            <li key={v.name} className="px-3 py-2.5">
              <code className="num text-[13px] font-medium">{v.name}</code>
              <div className="text-xs text-muted-foreground">{v.note}</div>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs text-muted-foreground">
          To explore with sample data instead, set DEMO_MODE=true. Demo mode has no sign-in and must never hold real client
          data.
        </p>
      </div>
    </main>
  );
}
