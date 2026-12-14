import { defineConfig } from 'vite';

/**
 * Vite config for the factory app (task P10.01). The dev server
 * proxies `/api` to a Cutroom server so the shell can run before
 * `cutroom serve` serves the built bundle itself; the target is an
 * environment value named by `CUTROOM_SERVER_URL`, never hard-coded
 * to a host. JSX needs no plugin: Vite's esbuild transform compiles
 * it with the automatic runtime.
 */
// Vite loads its config from the default export; application code
// still uses named exports only.
// eslint-disable-next-line import-x/no-default-export
export default defineConfig({
  build: { outDir: 'dist' },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.CUTROOM_SERVER_URL ?? 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
});
