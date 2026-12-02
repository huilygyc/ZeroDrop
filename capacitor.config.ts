import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.zerodrop.mobile',
  appName: 'ZeroDrop',
  webDir: 'dist',
  backgroundColor: '#0B0C0F',
  server: {
    androidScheme: 'https',
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    backgroundColor: '#0B0C0F',
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SystemBars: {
      // MainActivity owns unified edge-to-edge + IME padding so DecorView and content never double-pad the keyboard
      insetsHandling: 'disable',
    },
  },
};

export default config;
