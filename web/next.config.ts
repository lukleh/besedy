import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin();
const catalogSyncStartupStub = `${process.cwd()}/src/lib/catalog-sync-startup.stub.ts`;

// Parse extra dev origin hostnames from environment variable (comma-separated).
// Example: DEV_EXTRA_ORIGINS=192.168.1.x,100.x.y.z
const extraDevOrigins = process.env.DEV_EXTRA_ORIGINS
  ? process.env.DEV_EXTRA_ORIGINS.split(",").map((o) => o.trim())
  : [];

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Keep Prisma packages external to avoid bundler resolving internal runtime files.
  serverExternalPackages: ["@prisma/client", "@prisma/adapter-pg", "@iarna/toml"],
  // The two agent settings stop `next dev` from writing web/AGENTS.md on every
  // start. Agent instructions live in the repository's root AGENTS.md.
  agentRules: false,
  // Enable experimental features
  experimental: {
    // Also turns off the CLI's own upgrade reminders; Dependabot covers those.
    agentUpgrade: false,
    // Next.js 16 renamed middleware.* config to proxy.*.
    // Allow larger request bodies for file uploads (sources, artworks, etc.)
    proxyClientMaxBodySize: "100mb",
  },
  // Keep Turbopack scoped to the web app (avoid repo-root lockfile ambiguity)
  turbopack: {
    root: process.cwd(),
  },
  // Enable standalone output for Docker production builds
  output: "standalone",
  // Allow dev requests from network IPs (LAN / Tailscale) — set via DEV_EXTRA_ORIGINS.
  allowedDevOrigins: [...extraDevOrigins],
  // Rewrites for mock OAuth proxy (dev/test only).
  // Browser requests hit /mock-oauth/* and Next proxies to the internal service.
  async rewrites() {
    const mockOAuthUrl = process.env.OAUTH_MOCK_URL;
    if (!mockOAuthUrl) {
      return { beforeFiles: [], afterFiles: [], fallback: [] };
    }
    return {
      beforeFiles: [
        {
          source: "/mock-oauth/:path*",
          destination: `${mockOAuthUrl}/:path*`,
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  // Where Manage catalog, its lists and the pages of Operations used to be. Not
  // permanent: a browser would keep that forever. The installed app can reopen
  // an old page for 90 days. One entry of the history is still at /admin/audit/:id.
  async redirects() {
    return [
      ["/catalog/:id/settings/metadata/:list(recorders|locations|albums)", "/admin/lookups?list=:list"],
      ["/catalog/:id/settings/metadata", "/admin/lookups"],
      ["/catalog/:id/settings", "/admin"],
      ["/admin/catalogs", "/admin/catalog"],
      ["/admin/transcript-order", "/admin/catalog"],
      ["/admin/audit", "/admin/operations"],
      ["/admin/client-errors", "/admin/operations?tab=errors"],
      ["/admin/web-updates", "/admin/operations?tab=errors"],
      ["/admin/mcp", "/admin/operations?tab=ai"],
      ["/admin/users/:id*", "/admin/people"],
    ].map(([source, destination]) => ({ source, destination, permanent: false }));
  },
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        ],
      },
    ];
  },
  webpack(config, { webpack, nextRuntime }) {
    if (process.env.NODE_ENV === "development") {
      config.resolve = config.resolve ?? {};
      config.resolve.alias = {
        ...(config.resolve.alias ?? {}),
        "pg-native": false,
      };
      if (nextRuntime === "edge") {
        // The edge compile of instrumentation.ts follows the node-only import
        // into catalog-sync-startup and its pg dependency, which cannot
        // resolve node builtins such as util/types. Swap in the stub there
        // only: the Node.js server compile must keep the real module because
        // /api/health reads its startup sync state.
        // Next 16.3 hands webpack the tsconfig-resolved absolute path for
        // "@/lib/..." imports, so keep both spellings.
        const catalogSyncStartupSource = `${process.cwd()}/src/lib/catalog-sync-startup`;
        config.resolve.alias = {
          ...config.resolve.alias,
          "@/lib/catalog-sync-startup$": catalogSyncStartupStub,
          "@/lib/catalog-sync-startup.ts$": catalogSyncStartupStub,
          [`${catalogSyncStartupSource}$`]: catalogSyncStartupStub,
          [`${catalogSyncStartupSource}.ts$`]: catalogSyncStartupStub,
        };
      }
      config.resolve.fallback = {
        ...(config.resolve.fallback ?? {}),
        crypto: false,
        dns: false,
        fs: false,
        "fs/promises": false,
        module: false,
        net: false,
        os: false,
        path: false,
        process: false,
        stream: false,
        string_decoder: false,
        tls: false,
        url: false,
      };
      config.plugins = config.plugins ?? [];
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(
          /^node:/,
          (resource: { request: string }) => {
            resource.request = resource.request.replace(/^node:/, "");
          }
        )
      );
    }
    return config;
  },
  // Image optimization configuration
  images: {
    // Enable image optimization
    unoptimized: false,
    // Image formats to generate
    formats: ["image/avif", "image/webp"],
    // Device sizes for responsive images
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048],
    // Icon sizes for smaller images
    imageSizes: [16, 32, 48, 64, 96, 128, 256],
    // Remote patterns for external images (e.g., user avatars from OAuth)
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.googleusercontent.com",
      },
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
      },
      {
        protocol: "https",
        hostname: "lh3.googleusercontent.com",
      },
    ],
  },
  // Compression
  compress: true,
  // Powered by header (disable for security)
  poweredByHeader: false,
  // Strict mode for React
  reactStrictMode: true,
};

export default withNextIntl(nextConfig);
