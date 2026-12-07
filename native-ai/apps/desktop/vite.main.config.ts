import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  define: {
    NATIVE_AI_UPDATE_FEED_URL: JSON.stringify(process.env.NATIVE_AI_UPDATE_FEED_URL ?? ''),
  },
  build: {
    emptyOutDir: false,
    outDir: '.vite/build',
    sourcemap: true,
    lib: { entry: resolve('main/electron-entry.ts'), formats: ['cjs'], fileName: () => 'main.cjs' },
    rollupOptions: {
      external: ['electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    },
  },
});
