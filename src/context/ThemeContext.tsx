import { savePreference } from '../lib/preferences';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

export type Theme = 'light' | 'dark';

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const STORAGE_KEY = 'zerodrop-theme';

function readSavedTheme(): Theme | null {
  if (typeof window === 'undefined') return null;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}

function getInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  const saved = readSavedTheme();
  if (saved) return saved;
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(getInitialTheme);
  const lastPersistedRef = useRef<Theme | null>(readSavedTheme());
  const userChangedRef = useRef(false);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#0B0C0F' : '#FAFAFB');
    }
    try {
      const androidBridge = (
        window as Window & {
          ZeroDropAndroid?: { setSystemBarTheme?: (isDark: boolean) => void };
        }
      ).ZeroDropAndroid;
      androidBridge?.setSystemBarTheme?.(theme === 'dark');
    } catch {
      // Ignore bridge errors on web/desktop
    }
    const shouldPersistDesktopTheme = userChangedRef.current || lastPersistedRef.current !== null;
    try {
      window.zeroDropDesktop?.setTheme?.(theme, shouldPersistDesktopTheme);
    } catch {
      // Ignore bridge errors on web/mobile
    }
    if (userChangedRef.current && lastPersistedRef.current !== theme) {
      userChangedRef.current = false;
      lastPersistedRef.current = theme;
      try {
        savePreference(STORAGE_KEY, theme);
      } catch {
        // Ignore storage quota errors
      }
    }
  }, [theme]);

  const setTheme = useCallback(
    (next: Theme) => {
      userChangedRef.current = true;
      if (next === theme && lastPersistedRef.current !== next) {
        userChangedRef.current = false;
        lastPersistedRef.current = next;
        try {
          window.zeroDropDesktop?.setTheme?.(next, true);
          savePreference(STORAGE_KEY, next);
        } catch {
          // Ignore storage quota errors
        }
        return;
      }
      setThemeState(next);
    },
    [theme]
  );

  const toggleTheme = useCallback(() => {
    userChangedRef.current = true;
    setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}
