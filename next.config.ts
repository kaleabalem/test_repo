import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // Every screen is live, per-user accounting data, so nothing is cached or prerendered.
  // Authenticated routes opt into dynamic rendering in src/app/(app)/layout.tsx.
  serverExternalPackages: ["@react-pdf/renderer", "exceljs"],
  poweredByHeader: false,
  experimental: {
    serverActions: {
      // Statement PDFs are uploaded through a route handler; this covers pasted run reports and Excel imports.
      bodySizeLimit: "12mb",
    },
    // With a proxy in front, Next buffers only this much of a request body. Kept above the
    // upload limit so a file near the limit reaches the upload route whole.
    proxyClientMaxBodySize: "12mb",
  },
  env: {
    // Largest upload in MB for files that go through the app: demo mode, or the fallback in
    // sign-in mode, where the browser normally sends files straight to private storage.
    // Vercel refuses request bodies over about 4.5 MB before they reach the app, so the limit
    // drops to 4 MB there unless NEXT_PUBLIC_MAX_UPLOAD_MB says otherwise.
    NEXT_PUBLIC_MAX_UPLOAD_MB: process.env.NEXT_PUBLIC_MAX_UPLOAD_MB ?? (process.env.VERCEL ? "4" : "10"),
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
