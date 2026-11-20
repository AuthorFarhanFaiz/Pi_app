import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['SOURCE-CODE/**', 'node_modules/**', 'dist/**'],
  },
});
