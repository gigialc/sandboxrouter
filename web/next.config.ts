import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Provider icons are third-party files: served as inert images, never as a document that could run script.
  headers() {
    return [
      {
        source: "/logos/:file*",
        headers: [
          { key: "content-security-policy", value: "default-src 'none'; style-src 'unsafe-inline'; sandbox" },
          { key: "x-content-type-options", value: "nosniff" },
          { key: "cache-control", value: "public, max-age=604800" },
        ],
      },
    ];
  },
  // Old routes from the first version of the site.
  redirects() {
    return [
      { source: "/sandboxes", destination: "/#providers", permanent: true },
      { source: "/sandboxes/:id", destination: "/providers/:id", permanent: true },
      { source: "/rankings", destination: "/benchmarks#cost", permanent: true },
      { source: "/use-cases", destination: "/benchmarks#cost", permanent: true },
      // The hosted key's policies live with it, on sandboxrouter-hosted.onrender.com; the obvious site paths lead there.
      { source: "/terms", destination: "https://sandboxrouter-hosted.onrender.com/terms", permanent: false },
      { source: "/privacy", destination: "https://sandboxrouter-hosted.onrender.com/privacy", permanent: false },
      { source: "/refunds", destination: "https://sandboxrouter-hosted.onrender.com/refunds", permanent: false },
      { source: "/acceptable-use", destination: "https://sandboxrouter-hosted.onrender.com/acceptable-use", permanent: false },
      { source: "/pricing", destination: "/#hosted", permanent: false },
    ];
  },
  cacheComponents: true,
  partialPrefetching: true,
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
