import "server-only";

import { redirect } from "next/navigation";
import { cache } from "react";

import { isEmailAllowed, runMode } from "@/lib/env";
import { DEMO_USER } from "@/lib/seed/demo-user";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: "principal" | "staff";
}

/**
 * The signed-in ZEMA user, or null. In Supabase mode the session is verified
 * with the Auth server and the user must have an active row in public.users
 * (which can only exist for allowlisted emails).
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const mode = runMode();
  if (mode === "demo") {
    return { id: DEMO_USER.id, email: DEMO_USER.email, name: DEMO_USER.full_name, role: DEMO_USER.role };
  }
  if (mode !== "supabase") return null;

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user?.email) return null;
  if (!isEmailAllowed(data.user.email)) return null;

  const { data: profile } = await supabase
    .from("users")
    .select("id, email, full_name, role, is_active")
    .eq("id", data.user.id)
    .maybeSingle();
  if (!profile || !profile.is_active) return null;

  return {
    id: profile.id,
    email: profile.email,
    name: profile.full_name || profile.email,
    role: profile.role === "principal" ? "principal" : "staff",
  };
});

/** Use at the top of every page, server action and route handler. */
export async function requireUser(): Promise<SessionUser> {
  const mode = runMode();
  if (mode === "unconfigured") redirect("/setup");
  const user = await getSessionUser();
  if (!user) redirect("/login");
  return user;
}

export async function requirePrincipal(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.role !== "principal") throw new Error("Only the principal can do this.");
  return user;
}
