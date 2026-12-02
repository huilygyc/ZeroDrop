/**
 * Global LIFO back-button interceptor stack for Android hardware/gesture back navigation.
 * Syncs synchronously with MainActivity.java (`window.ZeroDropAndroid.setHasBackTarget`)
 * so Android 13-16 predictive back never races or exits the app prematurely.
 */

type BackInterceptor = () => boolean;

const stack: BackInterceptor[] = [];

interface AndroidNativeBridge {
  setSystemBarTheme?: (isDark: boolean) => void;
  setHasBackTarget?: (hasTarget: boolean) => void;
}

function getAndroidBridge(): AndroidNativeBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { ZeroDropAndroid?: AndroidNativeBridge }).ZeroDropAndroid;
}

function syncNativeState(): void {
  try {
    getAndroidBridge()?.setHasBackTarget?.(stack.length > 0);
  } catch {
    // ignore on web/desktop
  }
}

export function handleGlobalBack(): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    try {
      if (stack[i]()) {
        syncNativeState();
        return true;
      }
    } catch {
      // continue down stack
    }
  }
  syncNativeState();
  return false;
}

export function registerBackHandler(handler: BackInterceptor): () => void {
  stack.push(handler);
  syncNativeState();
  return () => {
    const idx = stack.lastIndexOf(handler);
    if (idx >= 0) stack.splice(idx, 1);
    syncNativeState();
  };
}

// Expose stable global hook invoked by Android MainActivity.java
if (typeof window !== 'undefined') {
  (window as Window & { __ZERODROP_HANDLE_BACK__?: () => boolean }).__ZERODROP_HANDLE_BACK__ =
    handleGlobalBack;
}
