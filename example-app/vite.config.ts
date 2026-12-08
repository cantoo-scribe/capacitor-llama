import { defineConfig } from 'vite';

export default defineConfig({
  root: './src',
  // .env files live in example-app/, next to this config (envDir is relative to root).
  envDir: '..',
  build: {
    outDir: '../dist',
    minify: false,
    emptyOutDir: true,
  },
});
