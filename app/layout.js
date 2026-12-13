import '@fontsource/literata/400.css';
import '@fontsource/literata/700.css';
import '@fontsource/merriweather/400.css';
import '@fontsource/merriweather/700.css';
import '@fontsource/lora/400.css';
import '@fontsource/lora/700.css';
import '@fontsource/source-serif-4/400.css';
import '@fontsource/source-serif-4/700.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/700.css';
import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import 'pdfjs-dist/web/pdf_viewer.css';
import '../client/style.css';

import { cookies } from 'next/headers';
import { SESSION_COOKIE, sessionValid } from '../lib/auth.js';
import { settings } from '../lib/db.js';

export const metadata = {
  title: 'Book Reader',
  robots: { index: false, follow: false },
};

export const viewport = { width: 'device-width', initialScale: 1 };

const THEMES = new Set(['light', 'sepia', 'gray', 'dark', 'black']);

export default async function RootLayout({ children }) {
  // render the saved theme on the server so the page doesn't flash white
  let theme = 'light';
  try {
    if (await sessionValid((await cookies()).get(SESSION_COOKIE)?.value)) {
      const s = await settings.get();
      if (THEMES.has(s?.theme)) theme = s.theme;
    }
  } catch { /* database down: default theme */ }

  return (
    <html lang="en" data-theme={theme} suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
