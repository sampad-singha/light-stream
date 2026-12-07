import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolves the path aliases declared in tsconfig.json, including the ones
  // added by `nest g library`. Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    // The edge Worker is its own package with its own runner (edge/cloudflare-worker);
    // the shared edge rules (edge/shared) also run here, under Node.
    exclude: ['**/node_modules/**', 'dist/**', 'edge/cloudflare-worker/**'],
  },
});
