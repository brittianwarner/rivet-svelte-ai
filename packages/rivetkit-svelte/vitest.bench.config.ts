import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [
    svelte({
      dynamicCompileOptions() {
        return { generate: "client", dev: false };
      },
    }),
  ],
  resolve: {
    conditions: ["browser"],
  },
  ssr: {
    resolve: {
      conditions: ["browser"],
    },
  },
  test: {
    environment: "node",
    server: {
      deps: {
        inline: ["esm-env"],
      },
    },
    benchmark: {
      include: ["src/lib/__bench__/**/*.bench.ts"],
    },
  },
});
