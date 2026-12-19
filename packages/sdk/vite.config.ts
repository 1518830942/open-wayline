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
      formats: ['es', 'cjs', 'umd'],
      fileName: (format) => {
        if (format === 'umd') return 'open-wayline-sdk.umd.js';
        if (format === 'cjs') return 'open-wayline-sdk.cjs';
        return 'open-wayline-sdk.es.js';
      },
    },
  },
});
