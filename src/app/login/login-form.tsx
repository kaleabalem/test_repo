"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";

/** Generic on purpose: the form never reveals whether an email is on the allowlist. */
const NOT_ALLOWED = "That did not work. Check the details, or ask the principal to invite you.";
const LINK_EXPIRED = "That sign-in link has expired or was already used. Request a new one.";

export function LoginForm({ next, initialError }: { next: string; initialError: string | null }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  const finish = () => {
    router.replace(next);
    router.refresh();
  };

  // Supabase's standard invitation email signs the person in with tokens after the # in the
  // address. Only the browser can read those, so they are picked up here, and taken out of the
  // address bar straight away.
  useEffect(() => {
    if (!window.location.hash.startsWith("#")) return;
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const access_token = hash.get("access_token");
    const refresh_token = hash.get("refresh_token");
    const failed = hash.has("error") || hash.has("error_code");
    if (!failed && !(access_token && refresh_token)) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    if (failed || !access_token || !refresh_token) {
      void Promise.resolve().then(() => setError(LINK_EXPIRED));
      return;
    }
    // Not cancelled on cleanup: the tokens are gone from the address bar by now, so a second run
    // of this effect finds nothing, and this one has to finish the sign-in.
    void createSupabaseBrowserClient()
      .auth.setSession({ access_token, refresh_token })
      .then(({ error: err }) => {
        if (err) {
          setError(LINK_EXPIRED);
          return;
        }
        router.replace(next);
        router.refresh();
      })
      .catch(() => setError(LINK_EXPIRED));
  }, [next, router]);

  async function withBusy(fn: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    try {
      const problem = await fn();
      if (problem) setError(problem);
    } catch {
      setError("Could not reach the sign-in service. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const sendCode = () =>
    withBusy(async () => {
      const supabase = createSupabaseBrowserClient();
      // shouldCreateUser false: only people who were invited can receive a code.
      // The email carries a 6-digit code when the Supabase template includes one, and always a
      // link. The link comes back to /auth/confirm, which finishes the sign-in on this device.
      const back = `${window.location.origin}/auth/confirm${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`;
      const { error: err } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { shouldCreateUser: false, emailRedirectTo: back },
      });
      if (err && err.status && err.status >= 500) return "Could not send a code. Try again.";
      // Whether or not the address is invited, show the same next step.
      setCodeSent(true);
      return null;
    });

  const verifyCode = () =>
    withBusy(async () => {
      const supabase = createSupabaseBrowserClient();
      const { error: err } = await supabase.auth.verifyOtp({ email: email.trim(), token: code.trim(), type: "email" });
      if (err) return NOT_ALLOWED;
      finish();
      return null;
    });

  const signInWithPassword = () =>
    withBusy(async () => {
      const supabase = createSupabaseBrowserClient();
      const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (err) return NOT_ALLOWED;
      finish();
      return null;
    });

  return (
    <Tabs defaultValue="code" className="mt-5">
      <TabsList className="w-full">
        <TabsTrigger value="code" className="flex-1">
          Email code
        </TabsTrigger>
        <TabsTrigger value="password" className="flex-1">
          Password
        </TabsTrigger>
      </TabsList>

      <TabsContent value="code">
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void (codeSent ? verifyCode() : sendCode());
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="email-code">Work email</Label>
            <Input
              id="email-code"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={codeSent}
            />
          </div>
          {codeSent ? (
            <div className="space-y-1.5">
              <Label htmlFor="code">Code from your email</Label>
              <Input
                id="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="num tracking-widest"
              />
              <p className="text-xs text-muted-foreground">
                If that address has been invited, an email is on its way. Enter its 6-digit code here, or open its sign-in link in this
                browser.{" "}
                <button type="button" className="underline" onClick={() => setCodeSent(false)}>
                  Use a different email
                </button>
              </p>
            </div>
          ) : null}
          <Button type="submit" className="h-9 w-full" disabled={busy}>
            {busy ? <Loader2 className="animate-spin" /> : null}
            {codeSent ? "Sign in" : "Email me a code"}
          </Button>
        </form>
      </TabsContent>

      <TabsContent value="password">
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void signInWithPassword();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="email-pw">Work email</Label>
            <Input
              id="email-pw"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <Button type="submit" className="h-9 w-full" disabled={busy}>
            {busy ? <Loader2 className="animate-spin" /> : null}
            Sign in
          </Button>
        </form>
      </TabsContent>

      {error ? (
        <p role="alert" className="mt-3 rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-sm text-bad">
          {error}
        </p>
      ) : null}
    </Tabs>
  );
}
