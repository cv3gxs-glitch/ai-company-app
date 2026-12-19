import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    target: 'es2020',
    rollupOptions: {
      output: {
        // 大塊分開：vendor/i18n/pdf 各自成 chunk，首屏與快取都好一點
        // （i18n 真正懶載入列 deferred，這裡先分包不改載入行為）
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('pdfjs') || id.includes('pdf.js')) return 'vendor-pdf';
          if (id.includes('/src/lib/i18n/')) return 'i18n';
          return undefined;
        },
      },
    },
  },
});
