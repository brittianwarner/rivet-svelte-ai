import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [svelte()],
        resolve: {
          conditions: ["browser"],
        },
        test: {
          name: "client",
          environment: "jsdom",
          include: [
            "src/lib/__tests__/**/*.test.ts",
            "src/lib/__tests__/**/*.svelte.test.ts",
          ],
          exclude: [
            "src/lib/__tests__/**/*.ssr.test.ts",
            "src/lib/__tests__/**/*.ssr.svelte.test.ts",
          ],
        },
      },
      {
        plugins: [
          svelte({
            compilerOptions: {
              experimental: {
                async: true,
              },
            },
          }),
        ],
        test: {
          name: "ssr",
          environment: "node",
          include: [
            "src/lib/__tests__/**/*.ssr.test.ts",
            "src/lib/__tests__/**/*.ssr.svelte.test.ts",
          ],
        },
      },
    ],
  },
});
