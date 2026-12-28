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
  // Recover cleanly from version-skew lazy chunk 404s after a new web deployment (10s loop guard)
  window.addEventListener('vite:preloadError', (event) => {
    try {
      const key = 'zerodrop-preload-reload-at';
      const prev = Number(sessionStorage.getItem(key) || '0');
      if (!prev || Date.now() - prev > 10_000) {
        event.preventDefault();
        sessionStorage.setItem(key, String(Date.now()));
        window.location.reload();
      }
    } catch {
      // ignore storage errors
    }
  });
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
