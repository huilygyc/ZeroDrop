import { savePreference } from '../lib/preferences';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { translations, type Locale } from './locales';

interface LanguageContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  t: typeof translations.en;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

const STORAGE_KEY = 'zerodrop-locale';

function readSavedLocale(): Locale | null {
  if (typeof window === 'undefined') return null;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'en' || saved === 'zh' ? saved : null;
  } catch {
    return null;
  }
}

function getInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'en';
  const saved = readSavedLocale();
  if (saved) return saved;
  // Auto-detect Chinese device/browser language; default to English for global audience
  const navLang = (
    navigator.language ||
    (Array.isArray(navigator.languages) ? navigator.languages[0] : '') ||
    ''
  ).toLowerCase();
  return navLang.startsWith('zh') ? 'zh' : 'en';
}

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(getInitialLocale);
  const lastPersistedRef = useRef<Locale | null>(readSavedLocale());
  const userChangedRef = useRef(false);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    if (userChangedRef.current && lastPersistedRef.current !== locale) {
      userChangedRef.current = false;
      lastPersistedRef.current = locale;
      try {
        savePreference(STORAGE_KEY, locale);
      } catch {
        // ignore
      }
    }
  }, [locale]);

  const setLocale = useCallback(
    (next: Locale) => {
      userChangedRef.current = true;
      if (next === locale && lastPersistedRef.current !== next) {
        userChangedRef.current = false;
        lastPersistedRef.current = next;
        try {
          savePreference(STORAGE_KEY, next);
        } catch {
          // ignore
        }
        return;
      }
      setLocaleState(next);
    },
    [locale]
  );

  const toggleLocale = useCallback(() => {
    userChangedRef.current = true;
    setLocaleState((prev) => (prev === 'en' ? 'zh' : 'en'));
  }, []);
  const t = translations[locale] as unknown as typeof translations.en;

  return (
    <LanguageContext.Provider value={{ locale, setLocale, toggleLocale, t }}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useLanguage(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) throw new Error('useLanguage must be used within LanguageProvider');
  return ctx;
}
