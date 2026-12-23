import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  output: "standalone",
  // AGENTS.md is maintained by hand; keep `next dev` from rewriting it
  agentRules: false,
  turbopack: {
    resolveAlias: {
      "@youtube-core": path.resolve(
        __dirname,
        "packages/youtube-learning-path/src/core"
      ),
    },
  },
};

export default nextConfig;
