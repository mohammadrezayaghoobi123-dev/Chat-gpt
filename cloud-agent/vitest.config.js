import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.toml" }
    })
  ],
  test: {
    include: ["test/runtime.test.js", "test/budget.runtime.test.js", "test/principal.runtime.test.js", "test/replay-registry.runtime.test.js", "test/replay-receipt.runtime.test.js"],
    testTimeout: 15_000,
    hookTimeout: 15_000
  }
});
