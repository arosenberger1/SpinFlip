import { loadSetting, saveSetting } from './storage'

export type Theme = 'dark' | 'light'

/** Per-browser choice; index.html reads the same key before first paint. */
export const THEME_KEY = 'spinflip.theme'

export function loadTheme(): Theme {
  return loadSetting(THEME_KEY) === 'light' ? 'light' : 'dark'
}

/** Switch the page's theme (`<html data-theme>`) and remember it. Dark is the default. */
export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  saveSetting(THEME_KEY, theme === 'light' ? 'light' : null)
}
