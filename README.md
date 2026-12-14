# Book Reader

A private PDF reader. Import PDFs, read them in your own font and theme, highlight text, and right-click a word for an English definition with UK/US pronunciation.

Everything is stored on the server: the PDF files, reading position, highlights, extracted text and all settings. Log in from any device and continue where you left off. One password protects it. **3 wrong passwords and that IP address is banned forever.**

Built with Next.js (App Router) and PostgreSQL.

## Run it on your computer (development)

Requires Node.js 22.9+ and Docker (for PostgreSQL).

```bash
npm install
docker compose up -d db     # starts PostgreSQL on localhost:5433
npm run dev                 # http://localhost:5173
```

Settings live in `.env` (see `.env.example`). The login password is `APP_PASSWORD` in that file.

Books saved by the older browser-only version of the app are offered for upload to the server the first time you log in. This works when the app runs at the same address as before (http://localhost:5173).

## Deploy to a server

On any Linux server with Docker:

1. Copy the project to the server.
2. Create `.env`:
   ```bash
   APP_PASSWORD=<a long random password>
   POSTGRES_PASSWORD=<another random password>
   DOMAIN=books.example.com      # point this domain's DNS at the server first
   ```
3. Start it:
   ```bash
   docker compose up -d --build
   ```

That runs three containers:

| Service | What it does |
|---|---|
| `caddy` | Public entry point on ports 80/443. Gets a free HTTPS certificate for `DOMAIN` automatically |
| `app` | Next.js app + API (not exposed directly) |
| `db` | PostgreSQL 17 |

Data is kept in Docker volumes: `pgdata` (database) and `books` (PDF files). Back up both.

Without a domain, leave `DOMAIN` out and the site is served over plain HTTP on port 80. Only do that on a private network, because the password would travel unencrypted.

## Security

- **One password** (`APP_PASSWORD`). After logging in, a device stays signed in for 90 days (`SESSION_DAYS`). The session cookie is HttpOnly and SameSite=Strict, and is marked Secure when served over HTTPS.
- **Permanent IP ban** after 3 wrong passwords (`MAX_FAILED_ATTEMPTS`). The ban is stored in the `banned_ips` table. A banned address gets `403 Forbidden` for everything. Each wrong guess is also delayed by 0.8 s.
- **Real client IP**: `server.mjs` reads the IP from the network connection, or from the reverse proxy when `TRUST_PROXY` says one is in front (docker compose sets `1` for Caddy). Faked `X-Forwarded-For` headers are ignored, so a ban can't be dodged. IPv6 addresses are banned as their whole /64 network.
- If you put another proxy in front (e.g. Cloudflare → Caddy → app), set `TRUST_PROXY` to the number of proxies, or bans may hit the proxy instead of the visitor.

### If you lock yourself out

```bash
npm run admin -- bans                 # list banned IPs
npm run admin -- unban 203.0.113.7    # remove a ban
npm run admin -- failed               # IPs with wrong attempts, not yet banned
npm run admin -- logout-all           # sign out every device
```

With docker compose, run the same commands inside the app container:

```bash
docker compose exec app node scripts/admin.mjs bans
docker compose exec app node scripts/admin.mjs unban 203.0.113.7
```

## How it's built

```
server.mjs          custom server: real client IP, IP-ban check, then hands over to Next.js
app/                Next.js App Router
  page.js           login screen or the reader, depending on the session
  login.js          login form (React)
  reader.js         mounts the reader (client component)
  api/              REST API: login, logout, books, files, covers, text, highlights, settings
lib/                server code: config, PostgreSQL (pg), auth (sessions, bans)
client/             the reader running in the browser: PDF.js, reflow, highlights, dictionary, voice
public/tts.worker.js  natural-voice worker (Kokoro)
scripts/            admin commands; copy-vendor (copies PDF.js/Kokoro workers into public/vendor)
```

PDF files are stored on disk (`DATA_DIR`, `/data` in Docker). Everything else is in PostgreSQL: `books`, `highlights`, `text_cache`, `settings`, `sessions`, `failed_logins`, `banned_ips`.

## Using it

- **Import**: click "Import a PDF" or drop files onto the page.
- **Text / Original**: *Text* reflows the PDF so font, size and spacing can change. *Original* shows the real pages.
- **Aa**: theme (Light, Sepia, Gray, Dark, Black), font, size, line spacing, width, alignment, scroll or one-page layout, pronunciation voice.
- **🌓** switches between light and dark.
- **Select text, then right-click**: *Translate (define)*, *Highlight* (4 colours), *Remove highlight*, *Copy*.
- **On a phone or tablet**: long-press a word (drag the handles to select more) and lift your finger; the same menu appears under the selection. Tap a highlight to recolour or remove it.
- **☰ Contents** lists the book's chapters and sections. Click one to go to it; "Find a chapter…" filters the list. Entries on the book's own contents page, and links inside the PDF, can be clicked too.
- **DeepSeek table of contents** (optional): put `DEEPSEEK_API_KEY=…` in `.env` and restart the app. The first time a book's text is ready (right after an upload), the server sends DeepSeek the book's headings, its printed contents pages and its bookmarks (not the whole text) and saves the table of contents it writes. *Rebuild* in the Contents panel asks again. Without a key the list comes from the PDF's bookmarks, its printed contents page or the headings found in the text.
- **🖍** lists all highlights. Click one to jump to it.
- **Keyboard**: ← / → change page, `d` defines the selection, `h` highlights it yellow, `Esc` closes popups.

### Dictionary and pronunciation

Definitions come from [freedictionaryapi.com](https://freedictionaryapi.com) (Wiktionary data), with [dictionaryapi.dev](https://dictionaryapi.dev) as backup. Inflected words show their base word ("went" → *go*), and rare or old meanings are under "More meanings". Each card links to Cambridge Dictionary.

The 🔊 buttons use [Kokoro](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX), a natural AI voice that runs in the browser. It downloads about 90 MB the first time, which the browser then keeps. 🐢 *slow* says the word slowly.
