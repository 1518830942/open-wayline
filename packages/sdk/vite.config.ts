import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const currentDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  build: {
    outDir: resolve(currentDir, 'dist'),
    emptyOutDir: false,
    sourcemap: true,
    lib: {
      entry: resolve(currentDir, 'src/index.ts'),
      name: 'OpenWayline',
      formats: ['es', 'umd'],
      fileName: (format) =>
        format === 'umd' ? 'open-wayline-sdk.umd.js' : 'open-wayline-sdk.es.js',
    },
  },
});
