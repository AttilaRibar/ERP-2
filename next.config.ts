import type { NextConfig } from "next";

/**
 * Upper limit for one request body. Server Actions carry whole budget imports
 * (thousands of items), original Excel files (max. 50 MB each, see
 * server/actions/version-files.ts) and feedback screenshots. The default 1 MB
 * would make large imports fail.
 *
 * The proxy (proxy.ts) buffers request bodies only up to
 * `proxyClientMaxBodySize` and silently truncates anything above it, so the
 * two limits must stay equal.
 */
const MAX_REQUEST_BODY = "60mb";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      bodySizeLimit: MAX_REQUEST_BODY,
    },
    proxyClientMaxBodySize: MAX_REQUEST_BODY,
  },
};

export default nextConfig;
