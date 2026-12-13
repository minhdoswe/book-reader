'use client';

import { useEffect } from 'react';
import { MARKUP } from '../client/markup.js';

// The reader is a DOM-driven app (PDF.js canvases, text selection, highlights).
// React renders its markup once; client/main.js takes over from there.
export default function Reader({ initialSettings }) {
  useEffect(() => {
    window.__BOOKREADER_SETTINGS__ = initialSettings;
    import('../client/main.js'); // runs once; the module is cached on re-mount
  }, [initialSettings]);

  return <div id="app-root" dangerouslySetInnerHTML={{ __html: MARKUP }} />;
}
