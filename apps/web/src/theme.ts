export type Theme = 'light' | 'dark';
const KEY = 'inkwell.theme';

function systemTheme(): Theme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function getTheme(): Theme {
  const stored = localStorage.getItem(KEY);
  return stored === 'light' || stored === 'dark' ? stored : systemTheme();
}

export function setTheme(theme: Theme): void {
  localStorage.setItem(KEY, theme);
  document.documentElement.setAttribute('data-theme', theme);
}

/** Applies the stored (or system) theme immediately; see the inline script in index.html for the pre-paint version. */
export function applyStoredTheme(): void {
  document.documentElement.setAttribute('data-theme', getTheme());
}
