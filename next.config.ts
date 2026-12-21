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
