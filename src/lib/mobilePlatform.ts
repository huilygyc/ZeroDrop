import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';

/**
 * Returns true ONLY on mobile platforms:
 * - Always true inside Capacitor Android / iOS native apps (even on tablets/landscape)
 * - Always false inside Electron Desktop apps (Windows / macOS / Linux)
 * - True on mobile phone web browsers (viewport <= 767px)
 */
type AndroidWindow = Window & { ZeroDropAndroid?: unknown };

export function isMobilePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.zeroDropDesktop?.isDesktop) return false;
  if (Capacitor.isNativePlatform() || Boolean((window as AndroidWindow).ZeroDropAndroid)) return true;
  return window.matchMedia('(max-width: 767px)').matches;
}

export function useIsMobilePlatform(): boolean {
  const [mobile, setMobile] = useState<boolean>(isMobilePlatform);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.zeroDropDesktop?.isDesktop) {
      setMobile(false);
      return;
    }
    if (Capacitor.isNativePlatform() || Boolean((window as AndroidWindow).ZeroDropAndroid)) {
      setMobile(true);
      return;
    }
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setMobile(mq.matches);
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener?.(sync);
    return () => mq.removeListener?.(sync);
  }, []);

  return mobile;
}
