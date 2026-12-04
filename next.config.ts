import path from "node:path";

import type { NextConfig } from "next";

// Pin the project root so Next doesn't pick up a stray lockfile higher up
// the tree (same fix as lchs-web-app).
const projectRoot = path.join(__dirname);

const nextConfig: NextConfig = {
  turbopack: { root: projectRoot },
  outputFileTracingRoot: projectRoot,
};

export default nextConfig;
