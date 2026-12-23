import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Waits run 100 times faster under test. The timeout doesn't: it has to
      // be long enough that a busy laptop isn't mistaken for an outage.
      miniflare: { bindings: { TIME_SCALE: "0.01", TIMEOUT_MS: "2000", ALLOWED_HOSTS: "hooks.example.com" } },
    }),
  ],
  test: { testTimeout: 15_000 },
});
