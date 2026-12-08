import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['**/*.d.ts'],
      // Set just under the values measured on main when the gate was added
      // (93.91% lines / 87.78% branches), so it catches regressions without
      // failing on the code as it stands.
      thresholds: {
        lines: 92,
        branches: 86,
      },
    },
  },
});
