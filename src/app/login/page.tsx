import type { Metadata } from "next";

import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  // Only same-site paths are accepted as a return target.
  const safeNext = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary text-base font-bold text-primary-foreground">
            Z
          </span>
          <div>
            <div className="text-lg leading-tight font-semibold tracking-tight">ZEMA Close</div>
            <div className="text-xs text-muted-foreground">Reconciliation and monthly close</div>
          </div>
        </div>
        <div className="card-surface p-6">
          <h1 className="text-base font-semibold">Sign in</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Access is limited to invited Zema Finance staff. There is no public sign-up.
          </p>
          <LoginForm next={safeNext} initialError={error === "link" ? "That sign-in link has expired, was already used, or was opened in a different browser. Request a new one." : null} />
        </div>
        <p className="mt-4 text-center text-xs text-muted-foreground">
          Client financial data. Sign out when you finish on a shared device.
        </p>
      </div>
    </main>
  );
}
