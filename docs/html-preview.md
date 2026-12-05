# HTML Preview

The file viewer's Preview of an `.html`/`.htm` file renders the page like a
browser opening it from disk: images, stylesheets, classic scripts, fonts and
media it references by relative path load from the project, `../` included.

## How it works

1. On a fresh open the viewer reads one source chunk for the file version and size,
   then asks `POST /api/html-preview { path }` for a URL; it does not wait for
   the remaining source chunks. The requested path must be inside an allowed
   root (`lib/file-access.ts`) both lexically (without `..` segments) and after
   resolving symlinks.
2. The server picks the grant root (`chooseHtmlPreviewRoot`, `lib/html-preview.ts`):
   the git checkout holding the file when an allowed root covers it, otherwise
   the narrowest allowed root holding it. Never wider than an allowed root;
   the resolved file must also stay within this same grant root.
3. It returns `/api/html-preview/<token>/<path relative to the root>`, built
   from the file's real directory plus the name it was opened by (a symlinked
   page keeps its name and relative files, as from `file://`). The iframe
   loads that URL (`sandbox="allow-scripts"`), so relative references resolve
   under the same token. A new file version issues a new URL and reloads.
4. `GET /api/html-preview/<token>/...` serves any file under the root
   (`app/api/html-preview/[token]/[...path]/route.ts`). HTML is decoded as UTF-8
   only (unlike Source, no UTF-16 BOM support) and gets the storage polyfill
   (`lib/html-sandbox-polyfill.ts`); everything else streams with ranges.
   Both use `Cache-Control: no-cache, no-transform` so Next does not compress
   the preview or change the bytes served for a range.

Any non-2xx grant response or network error falls back to inline `srcdoc`
without relative files. This includes `403` for files reachable only through
a session reference or symlinks that escape the chosen grant root.

## Security model

- The document always runs in an opaque origin: the iframe sandbox has no
  `allow-same-origin`, and every response carries `Content-Security-Policy:
  sandbox allow-scripts`, so opening the URL top-level is sandboxed too. It can
  never call Pi Web's other APIs with the user's cookie.
- Its subresource loads are therefore cross-site and carry no SameSite cookie.
  `isHtmlPreviewAssetRequest()` (`lib/request-security.ts`) lets GET on
  token paths past the cross-site check and `proxy.ts` past the password
  check; the Host check still applies. The 32-character random token is the
  authority. It was issued to a same-origin, signed-in request.
- No CORS headers: the page may embed project files but never read their bytes
  (`fetch`/XHR of a local JSON file fails, as from `file://`). Adding CORS
  would let a malicious page in a repo read and exfiltrate the project. Fonts
  are the one exception (`Access-Control-Allow-Origin: *`): `@font-face` loads
  require CORS and font bytes hold no secrets.
- Each request checks the resolved target against the root as issued (a real
  path), never re-resolving the root.
- `Referrer-Policy: no-referrer` keeps the token out of requests to other
  sites. The page's own script can still read its URL. A leaked token lets
  someone who can reach this Pi Web host read files under that root until the
  grant expires.
- Grants live in memory (`globalThis`), expire after an idle hour (each request
  renews), and are capped at 256 (least recently used dropped). A server
  restart invalidates them; reopening the preview issues a new one.
- Unknown extensions are `application/octet-stream` with `nosniff`, so no
  project file can be executed as a script or stylesheet by mistake.

## Limitations

- Module scripts (`<script type="module" src>`, `import`) always load in CORS
  mode, so local ones fail; classic `<script src>` works. Enabling them would
  make the project's JS sources readable by the page.
- HTML over 10 MiB initially opens in Source with Preview hidden. Load all in
  Source to enable inline preview without relative assets.
- Root-absolute references (`/img/x.png`) point at Pi Web, not the project.
- Directory URLs do not serve `index.html`.
- Pi Web sets `X-Frame-Options: SAMEORIGIN` globally, so an HTML preview that
  frames another project HTML file in a nested iframe is blocked.
- If only a relative asset changes, reload by switching Source → Preview,
  reopening the tab, or reloading the frame from the browser context menu.
