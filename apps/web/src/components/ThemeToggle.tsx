import { useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { getTheme, setTheme, type Theme } from '../theme';

/** Light/dark toggle. Applies at once and remembers the choice (see theme.ts and the inline script in index.html). */
export function ThemeToggle({ labeled = false }: { labeled?: boolean }) {
  const [theme, setLocal] = useState<Theme>(getTheme);

  function toggle() {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setLocal(next);
  }

  return (
    <button
      type="button"
      className={labeled ? '' : 'icon-button'}
      onClick={toggle}
      title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
    >
      {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      {labeled && <span>{theme === 'dark' ? 'Dark' : 'Light'}</span>}
    </button>
  );
}
