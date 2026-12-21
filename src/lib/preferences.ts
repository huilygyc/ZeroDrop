export function savePreference(key: string, value: string): void {
  // Write localStorage first so browser quota limits fail cleanly before touching Electron disk config.
  let prev: string | null = null;
  let hadPrev = false;
  try {
    prev = localStorage.getItem(key);
    hadPrev = prev !== null;
  } catch {
    // Ignore read failure; setItem below will surface storage errors.
  }
  localStorage.setItem(key, value);
  if (window.zeroDropDesktop?.savePreference?.(key, value) === false) {
    try {
      if (hadPrev && prev !== null) localStorage.setItem(key, prev);
      else localStorage.removeItem(key);
    } catch {
      // Ignore rollback errors.
    }
    throw new Error('PREFERENCE_WRITE_FAILED');
  }
}
