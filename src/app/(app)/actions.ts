"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { requireUser } from "@/lib/auth";
import { runMode } from "@/lib/env";
import { writeScope } from "@/lib/scope";
import { createSupabaseServerClient } from "@/lib/supabase/server";

/** Change the client and month the whole app is looking at. */
export async function setScopeAction(scope: { clientId: string | null; period: string }): Promise<void> {
  await requireUser();
  await writeScope({ clientId: scope.clientId || null, period: scope.period });
  revalidatePath("/", "layout");
}

export async function signOutAction(): Promise<void> {
  if (runMode() === "supabase") {
    const supabase = await createSupabaseServerClient();
    await supabase.auth.signOut();
  }
  redirect("/login");
}
