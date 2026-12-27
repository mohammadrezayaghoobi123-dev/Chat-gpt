import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./registry-terminal-attestor/wrangler.test.toml" },
    }),
  ],
  test: {
    include: ["registry-terminal-attestor/cloudflare-test/**/*.test.js"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    fileParallelism: false,
  },
});
