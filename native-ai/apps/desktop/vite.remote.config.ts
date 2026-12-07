import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** Browser bundle for the opt-in phone remote, served by the desktop's loopback remote server. */
export default defineConfig({
  root: fileURLToPath(new URL('./renderer/remote', import.meta.url)),
  base: './',
  plugins: [react()],
  resolve: {
    alias: [{ find: /^@native-ai\/shared$/, replacement: '@native-ai/shared/browser' }],
  },
  build: {
    outDir: fileURLToPath(new URL('./.vite/renderer/remote_control', import.meta.url)),
    emptyOutDir: true,
  },
});
