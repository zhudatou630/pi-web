# Browser Tab (Local-Service Preview)

Open **Browser** from the right panel’s `+` menu or the chat top bar’s `⋯`
menu. The address bar accepts `localhost:5173`, `127.0.0.1:3000` or a bare
`5173`. In chat Markdown, click a loopback link or inline code with an explicit
`http://` or `https://` scheme (e.g. `http://localhost:5173`). Modifier and
middle clicks keep normal browser behavior, and non-local links open normally.
The tab and its entered address survive refresh via `sessionStorage`
(`pi-web:browser-tab`).

## Detected servers

An empty browser tab (or an emptied address + Enter) offers **Detect dev
servers**. Detection is manual, with **Refresh** to rescan; results reset when
the focused chat’s cwd changes, not when switching chats in the same cwd.
Processes running inside that directory come first. **Other local services**
expands automatically if none match. Detection uses `ss` on Linux, `lsof` on
macOS and `netstat` on Windows (no process name or cwd there). A port counts
as HTTP if `HEAD /` gets any response within 1.5 s; HTTPS-only servers are not listed.

## How it reaches the service

- **Browser on the Pi Web machine** (page host is `localhost`/`127.x`/`[::1]`):
  the frame loads the address directly. No setup.
- **Remote browser** (Tailscale, LAN): the frame goes through the preview proxy,
  a second HTTP listener inside Pi Web on `127.0.0.1:$PI_WEB_PREVIEW_PORT`.
  The page loads, renders, and runs in your browser; Pi Web only relays bytes,
  including WebSockets (dev-server hot reload). The proxy accepts self-signed
  certificates from local HTTPS upstreams.

## Remote setup (once)

```bash
# Pi Web server environment (systemd unit, shell profile, or .env.development.local)
PI_WEB_PREVIEW_PORT=30144
PI_WEB_PREVIEW_URL=https://nuc.example.ts.net:10454

# Expose that port over HTTPS on the tailnet
tailscale serve --bg --https=10454 http://127.0.0.1:30144
```

Restart Pi Web after changing the variables. `PI_WEB_PREVIEW_URL` must use the
same hostname as Pi Web itself (only the port differs), and that hostname must
be allowed (`PI_WEB_ALLOWED_HOSTS`). Run one proxy port per Pi Web instance.

## Boundaries

- Targets are loopback only (`localhost`, `127.0.0.0/8`, `[::1]`); wildcard
  addresses `0.0.0.0` and `[::]` normalize to `127.0.0.1`. The proxy refuses
  to target itself.
- Pi Web instances (e.g. a dev server on another port) can be previewed, so
  their UI can be checked without exposing each port over Tailscale. Accepted
  trade-off: any previewed page can switch the target, so script running in a
  previewed page can reach a Pi Web's API (passwordless setups).
- The proxy requires Pi Web's login cookie when `PI_WEB_PASSWORD` is set, checks
  the Host header like Pi Web, and refuses cross-site requests and foreign
  `Origin`s. Pi Web's cookie is stripped before forwarding; upstream attempts to
  set it are dropped.
- Its own port gives previewed pages an origin apart from Pi Web's. Because they
  are still same-site, Pi Web's API rejects `Sec-Fetch-Site: same-site` and its
  pages send `X-Frame-Options: SAMEORIGIN`.
- Responses lose `X-Frame-Options`/`frame-ancestors` so they can be framed; the
  frame is sandboxed without top navigation and sets
  `allow="clipboard-write; fullscreen"`.

## Caching (stale CSS)

- Responses without `Cache-Control` or `Expires` get `Cache-Control: no-cache`.
  Servers like `python -m http.server` or Django's send only `Last-Modified`, and
  browsers then guess a lifetime and keep edited CSS. Revalidation costs a 304;
  explicit rules (Vite's hashed `immutable` deps) pass through.
- "Open in new window" is the hard reload: it goes through the proxy with
  `hard=1`, whose redirect sends `Clear-Site-Data: "cache"`. In-frame reload
  cannot reliably clear Chrome’s in-memory subresource cache.
- A browser on the Pi Web machine loads pages directly, so neither applies;
  use the new window and Ctrl+Shift+R.

## Fill the page

The file panel's maximize button covers the whole Pi Web page (see `docs/ui.md`, File panel); the browser tab keeps its page because only CSS changes.

## Mobile

The panel is full screen on phones. On iOS, the home-screen app (PWA) opens
new windows in Safari, which has its own cookies: with `PI_WEB_PASSWORD` set,
sign in there once.

## Limits

- One previewed address per Pi Web server at a time; opening another replaces it
  (also in a window opened with "Open in new window").
- The address bar shows the address you opened, not in-page navigation; Reload
  reopens that address (normal reload, cached files may be reused).
- Back/Forward infer frame navigation from the browser’s joint history
  (`lib/frame-history.ts`). They may miss navigation (including SPA or capped
  history) or step another frame; ambiguous loads disable the controls, and a
  brief unload prompt can catch navigation away from Pi Web where supported.
- Remote pages that call another local port directly (a hardcoded
  `http://localhost:8000` API) fail, because that request runs in your browser.
  Same-origin `/api` proxies in the dev server work.
- Redirects back from external sites (OAuth) are cross-site and refused.
