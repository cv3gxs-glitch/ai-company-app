import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.cubelv.aicompany',
  appName: 'AI智能公司',
  webDir: 'dist',
  plugins: {
    // 走原生 HTTP：一般網站沒有 CORS 標頭，用瀏覽器的 fetch 會被抓下來，
    // 打開這個之後 requests 由原生層發出，查網頁、抓 RSS、搜圖才做得到。
    CapacitorHttp: {
      enabled: true,
    },
  },
  android: {
    backgroundColor: '#0b0b0c',
  },
  ios: {
    backgroundColor: '#0b0b0c',
  },
};

export default config;
