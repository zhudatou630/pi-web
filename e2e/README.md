# Browser regression tests

```sh
npm ci
npx playwright install chromium
npm run test:e2e
```

By default, the script starts and stops its own Turbopack dev server on an
available loopback port. Run it in a checkout without an active dev server;
Next.js shares `.next/dev/lock` within a checkout. Fixtures live in a temporary
`PI_CODING_AGENT_DIR` removed on completion. No model credentials or existing
Pi sessions are needed.

Coverage:

- [`run.mjs`](run.mjs): A 5,000-message session loads the last 200 entries by
  default; older pages default to 200 too. An explicit `?tail=50` returns 50
  entries, while the browser mounts a separate 50-group window. Desktop and
  mobile scrolling load consecutive older pages without gaps or duplicates;
  a small session tests paging through the root. The suite also checks branch
  context, cancellation of pending pagination on a branch switch, outline jumps
  across compaction, and reading positions and expanded steps across chat tabs.
- The same runner checks bounded history responses, no browser errors, Markdown,
  code, tool cards, lazy thinking details and HTML Preview source chunks, and
  rejection of unknown sessions and paths outside allowed roots. It also checks
  extension dialog keyboard navigation, Esc cancellation, draft preservation
  on collapse/expand, countdown display, and server-side expiry.
- [`sidebar-folder-groups.mjs`](sidebar-folder-groups.mjs): Create and remove
  groups without rewriting sessions, sync across browser contexts, pick up new
  tasks, and retain groups across reloads.
- [`chat-appearance.mjs`](chat-appearance.mjs): Width and font settings persist
  and reset independently, drafts resize, short settings panels keep language
  options reachable, and table fit and code wrap preserve the reading anchor.
- [`terminal.mjs`](terminal.mjs) (separate `npm run test:terminal`): Real-shell
  lifecycle, refresh and reconnect, and workspace isolation. The script still
  targets the old “Open workspace terminal” entry and in-panel status selectors;
  it needs updating for the file panel’s “+ › Terminal” entry and header status.

Model prompts and live model streaming are outside `test:e2e`. Failure
artifacts go under `test-results/e2e/` (server log and, when available, a
screenshot and trace). Open a trace with
`npx playwright show-trace test-results/e2e/trace.zip`.
