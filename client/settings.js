// Reading settings, saved on the server. (Fonts are loaded in app/layout.js.)
import { saveSettingsRemote } from './db.js';

export const FONTS = [
  { id: 'literata', label: 'Literata (book serif)', css: "'Literata', Georgia, serif" },
  { id: 'merriweather', label: 'Merriweather', css: "'Merriweather', Georgia, serif" },
  { id: 'lora', label: 'Lora', css: "'Lora', Georgia, serif" },
  { id: 'source-serif', label: 'Source Serif', css: "'Source Serif 4', Georgia, serif" },
  { id: 'georgia', label: 'Georgia', css: 'Georgia, serif' },
  { id: 'inter', label: 'Inter (sans)', css: "'Inter', system-ui, sans-serif" },
  { id: 'atkinson', label: 'Atkinson Hyperlegible', css: "'Atkinson Hyperlegible', system-ui, sans-serif" },
  { id: 'system', label: 'System sans', css: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif' },
];

const DEFAULTS = {
  theme: 'light',
  lastLightTheme: 'light',
  lastDarkTheme: 'dark',
  font: 'literata',
  fontSize: 19,
  lineHeight: 1.7,
  width: 720,
  align: 'left',
  layout: 'scroll',
  mode: 'text',
  voice: 'natural',      // natural | recording | system
  voiceGender: 'female', // female | male
};

// Server copy (passed in by app/reader.js) wins. Settings from the older
// browser-only version are used once if the server has none yet.
const OLD_KEY = 'bookreader.settings';
const fromServer = window.__BOOKREADER_SETTINGS__;
const fromBrowser = fromServer ? null : JSON.parse(localStorage.getItem(OLD_KEY) || 'null');
export const settings = { ...DEFAULTS, ...(fromServer || fromBrowser || {}) };

export const isDarkTheme = (t) => t === 'dark' || t === 'black' || t === 'gray';

let saveTimer;
/** Save to the server (debounced, so dragging a slider doesn't send dozens of requests). */
export function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveSettingsRemote({ ...settings }).catch(() => {}), 400);
}
// don't lose a change made just before closing the tab
window.addEventListener('pagehide', () => {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveSettingsRemote({ ...settings }).catch(() => {}); }
});
if (!fromServer && fromBrowser) saveSettings(); // carry old browser settings over to the server

export function applySettings() {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.dataset.align = settings.align;
  root.dataset.layout = settings.layout;
  const font = FONTS.find((f) => f.id === settings.font) || FONTS[0];
  root.style.setProperty('--reader-font', font.css);
  root.style.setProperty('--reader-size', `${settings.fontSize}px`);
  root.style.setProperty('--reader-line', settings.lineHeight);
  root.style.setProperty('--reader-width', `${settings.width}px`);
}

export function setTheme(theme) {
  settings.theme = theme;
  if (isDarkTheme(theme)) settings.lastDarkTheme = theme;
  else settings.lastLightTheme = theme;
  saveSettings();
  applySettings();
}

export function toggleDark() {
  setTheme(isDarkTheme(settings.theme) ? settings.lastLightTheme : settings.lastDarkTheme);
}
