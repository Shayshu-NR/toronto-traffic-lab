import { defineConfig } from 'vite';

// Relative base so the built site works from any folder or static host.
export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
