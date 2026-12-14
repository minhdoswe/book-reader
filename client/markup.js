// HTML for the reader app. Rendered once by app/reader.js; client/main.js then
// drives it directly (it is not re-rendered by React).
export const MARKUP = /* html */ `
  <!-- LIBRARY -->
  <section id="library" class="screen">
    <header class="topbar">
      <h1 class="brand">📖 Book Reader</h1>
      <div class="spacer"></div>
      <button class="icon-btn" data-action="toggle-dark" title="Toggle dark / light mode">🌓</button>
      <button class="btn" data-action="logout" title="Sign out on this device">Sign out</button>
    </header>
    <main class="library-main">
      <label id="dropzone" class="dropzone">
        <input id="file-input" type="file" accept="application/pdf,.pdf" multiple hidden />
        <div class="dz-icon">＋</div>
        <div class="dz-title">Import a PDF</div>
        <div class="dz-sub">Click to choose a file, or drop it here</div>
      </label>
      <h2 class="section-title" id="shelf-title" hidden>Your books</h2>
      <div id="shelf" class="shelf"></div>
    </main>
  </section>

  <!-- READER -->
  <section id="reader" class="screen" hidden>
    <header class="topbar">
      <button class="icon-btn" data-action="back" title="Back to library">←</button>
      <div class="book-title" id="book-title"></div>
      <div class="spacer"></div>
      <div class="seg" id="mode-seg" title="View mode">
        <button data-mode="text" class="active">Text</button>
        <button data-mode="original">Original</button>
      </div>
      <button class="icon-btn" data-action="contents" title="Contents: chapters and sections">☰</button>
      <button class="icon-btn" data-action="highlights" title="My highlights">🖍</button>
      <button class="icon-btn" data-action="settings" title="Font &amp; reading style">Aa</button>
      <button class="icon-btn" data-action="toggle-dark" title="Toggle dark / light mode">🌓</button>
    </header>

    <div id="viewport" class="viewport">
      <article id="text-view" class="text-view"></article>
      <div id="page-view" class="page-view" hidden></div>
    </div>

    <footer class="bottombar">
      <button class="icon-btn" data-action="prev" title="Previous page">‹</button>
      <div class="page-info">
        Page <input id="page-input" type="number" min="1" value="1" /> / <span id="page-count">–</span>
      </div>
      <button class="icon-btn" data-action="next" title="Next page">›</button>
      <div class="progress"><div id="progress-bar"></div></div>
      <span id="load-status" class="load-status"></span>
    </footer>

    <!-- Settings panel -->
    <aside id="settings-panel" class="panel" hidden>
      <div class="panel-head">
        <h3>Reading style</h3>
        <button class="icon-btn" data-action="close-panel">✕</button>
      </div>

      <div class="field">
        <label>Theme</label>
        <div class="theme-swatches" id="theme-swatches">
          <button data-theme="light" class="sw sw-light" title="Light">Aa</button>
          <button data-theme="sepia" class="sw sw-sepia" title="Sepia">Aa</button>
          <button data-theme="gray" class="sw sw-gray" title="Gray">Aa</button>
          <button data-theme="dark" class="sw sw-dark" title="Dark">Aa</button>
          <button data-theme="black" class="sw sw-black" title="Black (OLED)">Aa</button>
        </div>
      </div>

      <div class="field">
        <label for="font-select">Font</label>
        <select id="font-select"></select>
      </div>

      <div class="field">
        <label>Font size <span id="font-size-val"></span></label>
        <input id="font-size" type="range" min="12" max="32" step="1" />
      </div>

      <div class="field">
        <label>Line spacing <span id="line-height-val"></span></label>
        <input id="line-height" type="range" min="1.2" max="2.4" step="0.1" />
      </div>

      <div class="field">
        <label>Page width <span id="width-val"></span></label>
        <input id="text-width" type="range" min="480" max="1100" step="20" />
      </div>

      <div class="field">
        <label>Alignment</label>
        <div class="seg" id="align-seg">
          <button data-align="left">Left</button>
          <button data-align="justify">Justify</button>
        </div>
      </div>

      <div class="field">
        <label>Layout</label>
        <div class="seg" id="layout-seg">
          <button data-layout="scroll">Scroll</button>
          <button data-layout="paged">One page at a time</button>
        </div>
      </div>

      <div class="field">
        <label for="voice-select">Pronunciation voice</label>
        <select id="voice-select">
          <option value="natural">Natural AI voice (clearest)</option>
          <option value="recording">Dictionary recordings first</option>
          <option value="system">Computer's built-in voice</option>
        </select>
        <div class="seg" id="gender-seg">
          <button data-gender="female">Female</button>
          <button data-gender="male">Male</button>
        </div>
      </div>

      <p class="hint">Font, size and spacing apply to <b>Text</b> mode. <b>Original</b> mode shows the PDF exactly as printed (dark themes invert it).</p>
    </aside>

    <!-- Contents panel -->
    <aside id="contents-panel" class="panel" hidden>
      <div class="panel-head">
        <h3>Contents</h3>
        <button class="icon-btn" data-action="close-panel">✕</button>
      </div>
      <input id="toc-filter" class="toc-filter" type="search" placeholder="Find a chapter…" autocomplete="off" />
      <div id="toc-source" class="toc-source" hidden></div>
      <nav id="toc-list" class="toc-list"></nav>
    </aside>

    <!-- Highlights panel -->
    <aside id="highlights-panel" class="panel" hidden>
      <div class="panel-head">
        <h3>Highlights</h3>
        <button class="icon-btn" data-action="close-panel">✕</button>
      </div>
      <div id="hl-list" class="hl-list"></div>
    </aside>
  </section>

  <!-- Right-click menu -->
  <div id="ctx-menu" class="ctx-menu" hidden>
    <button data-cmd="translate">🔎 Translate (define)</button>
    <div class="ctx-colors" data-group="highlight">
      <span>Highlight</span>
      <button data-cmd="hl" data-color="yellow" class="dot c-yellow" title="Yellow"></button>
      <button data-cmd="hl" data-color="green" class="dot c-green" title="Green"></button>
      <button data-cmd="hl" data-color="blue" class="dot c-blue" title="Blue"></button>
      <button data-cmd="hl" data-color="pink" class="dot c-pink" title="Pink"></button>
    </div>
    <button data-cmd="unhl">🧽 Remove highlight</button>
    <button data-cmd="copy">📋 Copy</button>
  </div>

  <!-- Dictionary popup -->
  <div id="dict-popup" class="dict-popup" hidden>
    <div class="dict-head">
      <div class="dict-word" id="dict-word"></div>
      <button class="icon-btn" data-action="close-dict">✕</button>
    </div>
    <div id="dict-body" class="dict-body"></div>
  </div>

  <div id="toast" class="toast" hidden></div>
`;
