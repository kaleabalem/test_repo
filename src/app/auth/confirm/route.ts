import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";

import { runMode } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const TYPES: EmailOtpType[] = ["email", "invite", "magiclink", "recovery", "signup", "email_change"];

/**
 * Landing route for invite and sign-in links sent by Supabase Auth. Two link shapes arrive here:
 *
 * - `?token_hash=...&type=...`: the link from the custom email template in DEPLOY.md.
 * - `?code=...`: the link from Supabase's standard email, after Supabase has checked it. The code
 *   is exchanged for a session together with the verifier this browser kept when the email was
 *   requested, so it only works in the browser that asked for it.
 *
 * Either way the session still belongs to a user who can only exist if the email is on the
 * allowlist, and every page checks the profile again.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const code = searchParams.get("code");
  const next = searchParams.get("next");
  const target = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";

  if (runMode() === "supabase") {
    if (tokenHash && type && TYPES.includes(type)) {
      const supabase = await createSupabaseServerClient();
      const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
      if (!error) return NextResponse.redirect(new URL(target, request.url));
    } else if (code) {
      const supabase = await createSupabaseServerClient();
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (!error) return NextResponse.redirect(new URL(target, request.url));
    }
  }
  return NextResponse.redirect(new URL("/login?error=link", request.url));
}
