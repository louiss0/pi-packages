// vitest.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",

    include: ["shared/**/*.test.ts", "test/**/*.test.ts"],

    exclude: ["node_modules", "dist", ".idea", ".git"],

    globals: true,

    clearMocks: true,
    restoreMocks: true,
    mockReset: true,

    watch: false,

    coverage: {
      provider: "v8",

      reportsDirectory: "../../coverage/pi-completion-carapace",

      reporter: ["text", "html"],

      include: ["extensions/**/*.ts", "shared/**/*.ts"],

      thresholds: {
        lines: 90,
        branches: 90,
      },

      exclude: ["**/*.test.ts", "**/*.d.ts"],
    },
  },
});
