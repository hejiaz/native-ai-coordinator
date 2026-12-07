import { builtinModules } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    emptyOutDir: false,
    outDir: '.vite/build',
    sourcemap: true,
    lib: {
      entry: resolve('main/coordinator-worker.ts'),
      formats: ['cjs'],
      fileName: () => 'coordinator-worker.cjs',
    },
    rollupOptions: {
      external: ['electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)],
    },
  },
});
