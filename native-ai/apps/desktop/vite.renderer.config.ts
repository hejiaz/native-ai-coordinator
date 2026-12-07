import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    alias: [{ find: /^@native-ai\/shared$/, replacement: '@native-ai/shared/browser' }],
  },
  build: { outDir: '.vite/renderer/main_window', emptyOutDir: true },
});
