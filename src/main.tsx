import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { registerSW } from 'virtual:pwa-register';
import { ThemeProvider } from './context/ThemeContext';
import { LanguageProvider } from './i18n/LanguageContext';
import App from './App';
import './index.css';

// Register PWA service worker for Web browser offline mode only
// (Electron desktop & Capacitor Android already bundle all assets locally)
const isNativeContainer =
  Boolean(window.zeroDropDesktop?.isDesktop) || Capacitor.isNativePlatform();

if (!isNativeContainer) {
  registerSW({ immediate: true });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <LanguageProvider>
        <App />
      </LanguageProvider>
    </ThemeProvider>
  </StrictMode>
);

(window as Window & { __ZERODROP_MOUNTED__?: boolean }).__ZERODROP_MOUNTED__ = true;
