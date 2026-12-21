import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import { runMode, supabasePublicKey, supabaseUrl } from "@/lib/env";

/**
 * Gatekeeper for every request. There are no public pages: without a signed-in
 * ZEMA user, everything redirects to /login. Pages, server actions and route
 * handlers check the session again with requireUser(), so this is the first
 * lock, not the only one.
 */

/** Reachable without a session. The cron route checks its own secret. */
const OPEN_PATHS = ["/login", "/auth/", "/setup", "/api/cron/"];
const isOpen = (path: string) => OPEN_PATHS.some((p) => path === p || path.startsWith(p));

export async function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname;
  const mode = runMode();

  if (mode === "demo") {
    if (path === "/login" || path === "/setup") return NextResponse.redirect(new URL("/", request.url));
    return NextResponse.next();
  }

  if (mode === "unconfigured") {
    if (path === "/setup") return NextResponse.next();
    if (path.startsWith("/api/")) return NextResponse.json({ error: "Not configured" }, { status: 503 });
    return NextResponse.redirect(new URL("/setup", request.url));
  }

  // Supabase mode: refresh the session cookie, then require a user.
  let response = NextResponse.next({ request });
  const supabase = createServerClient(supabaseUrl()!, supabasePublicKey()!, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
      },
    },
  });
  const { data } = await supabase.auth.getUser();
  const signedIn = Boolean(data.user);

  if (path === "/setup") return NextResponse.redirect(new URL("/", request.url));
  if (!signedIn && !isOpen(path)) {
    if (path.startsWith("/api/")) return NextResponse.json({ error: "Sign in required" }, { status: 401 });
    // A sign-in link from Supabase's standard email lands on the site address with ?code=...
    // when the redirect address was not allowed. Hand it to the route that finishes the sign-in.
    const params = request.nextUrl.searchParams;
    const code = params.get("code");
    if (code) {
      const confirm = new URL("/auth/confirm", request.url);
      confirm.searchParams.set("code", code);
      if (path !== "/") confirm.searchParams.set("next", path);
      return NextResponse.redirect(confirm);
    }
    if (params.has("error_code") || params.has("error_description")) {
      return NextResponse.redirect(new URL("/login?error=link", request.url));
    }
    const url = new URL("/login", request.url);
    if (path !== "/") url.searchParams.set("next", path);
    return NextResponse.redirect(url);
  }
  if (signedIn && path === "/login") return NextResponse.redirect(new URL("/", request.url));
  return response;
}

export const config = {
  // Everything except static assets.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?)$).*)"],
};
