/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ZeroDropDesktopBridge {
  isDesktop: boolean;
  platform: string;
  hasBundledFFmpeg: boolean;
}

declare global {
  interface Window {
    zeroDropDesktop?: ZeroDropDesktopBridge;
  }
}

export {};
