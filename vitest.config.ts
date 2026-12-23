import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Every wait in the engine runs 100 times faster under test.
      miniflare: { bindings: { TIME_SCALE: "0.01", ALLOWED_HOSTS: "hooks.example.com" } },
    }),
  ],
});
