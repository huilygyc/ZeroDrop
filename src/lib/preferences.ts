export function savePreference(key: string, value: string) {
  if (window.zeroDropDesktop?.savePreference?.(key, value) === false) throw Error('PREFERENCE_WRITE_FAILED');
  localStorage.setItem(key, value);
}
