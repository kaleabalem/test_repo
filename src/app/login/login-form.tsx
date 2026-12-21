"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";

/** Generic on purpose: the form never reveals whether an email is on the allowlist. */
const NOT_ALLOWED = "That did not work. Check the details, or ask the principal to invite you.";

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
      const { error: err } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { shouldCreateUser: false },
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
                If that address has been invited, a code is on its way.{" "}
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
