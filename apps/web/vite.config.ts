import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig, normalizePath } from 'vite';
import vue from '@vitejs/plugin-vue';
import { viteStaticCopy } from 'vite-plugin-static-copy';

const require = createRequire(import.meta.url);

function resolveCesiumBuildDir(): string {
  const pkgPath = require.resolve('cesium/package.json');
  return normalizePath(path.join(path.dirname(pkgPath), 'Build/Cesium'));
}

const cesiumBuildDir = resolveCesiumBuildDir();

export default defineConfig({
  plugins: [
    vue(),
    viteStaticCopy({
      targets: [
        { src: `${cesiumBuildDir}/Workers`, dest: 'cesium' },
        { src: `${cesiumBuildDir}/ThirdParty`, dest: 'cesium' },
        { src: `${cesiumBuildDir}/Assets`, dest: 'cesium' },
        { src: `${cesiumBuildDir}/Widgets`, dest: 'cesium' },
      ],
    }),
  ],
  define: {
    CESIUM_BASE_URL: JSON.stringify('/cesium/'),
  },
  optimizeDeps: {
    exclude: ['@open-wayline/worker'],
  },
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    host: true,
  },
  preview: {
    port: 4173,
    host: true,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4500,
    rollupOptions: {
      output: {
        manualChunks: {
          cesium: ['cesium'],
        },
      },
    },
  },
});
