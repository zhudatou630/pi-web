# Workspace Terminals

Open **Terminal** from the right panel’s `+` menu (panel cwd) or the chat
top bar’s `⋯` menu (chat cwd). These open or show the `cwd`'s first terminal
tab. The terminal header's `+` (New terminal in this folder) opens another
shell in the same `cwd`, in a tab labelled "name (2)", "name (3)" and so on:
the lowest number free in that `cwd`, fixed for the tab's life (Restart keeps
it) and saved with the tabs, so a refresh reconnects each tab to its own PTY.
Every open terminal holds an SSE stream; over HTTP/1.1 many of them compete
for the browser's six connections per host. Terminals stay mounted until closed, even across project switches; the
active and a few recent file viewers stay mounted via `mountedFileTabIds`.

## Lifecycle

- Each new tab generates a random terminal ID before creation. Creation with
  the same ID and cwd is idempotent, including React Strict Mode's repeated
  effects. An existing ID cannot be reused for another cwd.
  `POST /api/terminal` requires an existing directory within the resolved
  allowed roots and returns `400` with `reason: "cwd-missing"` if it is gone.
- `sessionStorage` retains terminal IDs, cwds, numbers, and the active terminal layout
  across refresh. Restored tabs first check the existing server instance and
  never silently start replacement processes after expiry or server restart.
- The shell is `$SHELL -l`; on Windows it is PowerShell as pi's powershell tool
  finds it (`getPowerShellConfig()`: pwsh 7, then Windows PowerShell), and
  `ComSpec` only without either. No setting: type `cmd` or `bash` in the tab.
  `shellEnvironment()` filters server-only and sensitive environment variables
  (including `PI_WEB_PASSWORD`), sets terminal color capabilities, and defaults
  to `LANG=C.UTF-8` when no locale is set.
- A new PTY gets a 120-second connection lease. Subscribing cancels expiry;
  the last subscriber leaving starts a new 120-second grace period. This also
  collects creations that never establish their initial connection.
- When the grace period ends, a shell still running a program in the
  foreground (dev server, build) is kept and checked again every 120 seconds;
  it expires at the first check that finds it back at its prompt. The check
  compares the terminal's foreground process group with the shell's pid:
  Linux reads `tpgid` (field 8, parsed after the last `)` of comm) from
  `/proc/<pid>/stat`, macOS and other Unixes run `ps -o tpgid= -p <pid>`.
  Windows has no check and expires after the grace period as before.
- Only a foreground program counts. Background (`cmd &`) and stopped (Ctrl+Z)
  jobs, and helpers a prompt theme leaves beside an idle prompt
  (powerlevel10k's `gitstatusd`), do not keep the terminal, or such a shell
  would never expire. A closed browser tab's terminal IDs leave with its
  `sessionStorage`, so a kept program runs until it ends or Pi Web stops.
- Hiding a panel, switching tabs, and unmounting a component only disconnect
  clients. Explicitly terminating a tab waits for creation and in-flight input
  before deleting the PTY. Restart waits for termination before creating a new
  ID. Failed termination leaves the tab available to retry.
- A shell exit closes the SSE stream and retains its output and exit code in
  the browser. Unobserved server records expire after the same grace period.
  Any unexited PTY blocks in-app updates (`409` from `/api/app-update`).
- On Unix, explicit termination and expiry signal the shell, escalating to SIGKILL after
  two seconds if it ignores SIGHUP. Server shutdown force-kills shells immediately.
  Windows always uses node-pty's no-argument `kill()` with no escalation timer:
  it already closes the console processes and rejects any signal (even asynchronously).

## Input

Keep xterm's `screenReaderMode` off: with it on, xterm drops text an IME commits
as `insertText` (xtermjs/xterm.js#3679), which is how Chinese IMEs type `，。！？`.
The cost is that screen readers cannot read terminal output.

## Transport

Output events carry a monotonically increasing UTF-16 offset in SSE `id`.
Reconnections use `Last-Event-ID` (or `after` on an explicit reconnect) and send
only the missing suffix. The server keeps at most 128 KiB of UTF-16 code units;
an older cursor triggers a terminal reset and bounded history replay. This is
bounded output history, not a serialized full-screen terminal snapshot. Slow
SSE consumers are disconnected once their response queue fills. The server
sends heartbeats every 30 s; the client reconnects after 75 s of silence.

While xterm parses the first snapshot of a panel attaching to a running shell (restored tab, explicit reconnect), its query replies are not sent to the shell: another page may have answered them already. A new shell's first output (fish 4.1+ waits for its Device Attributes reply) and every catch-up after this panel has a cursor, output it never saw, are answered. A paste carrying `ESC[200~`/`ESC[201~` is pasted without them, since one would end the bracketed paste.

Input and resizes are serialized. Pending adjacent input is batched so remote
connections do not require one round trip per keystroke; large pastes are split
without splitting Unicode characters. Failed input is not retried because its
delivery may be ambiguous. Reconnect attaches to the same process with a fresh
writer; restart explicitly replaces the process.

## Native dependency

Pi Web pins `node-pty` to `1.2.0-beta.15`, with prebuilt binaries for Linux
x64 and ARM64. The defensive `bin/prepare-terminal.js` postinstall ensures
the macOS `spawn-helper` is executable, including in npm installations.
Native loading is deferred to terminal creation, so a failed load returns
a JSON error with repair instructions. Empty or non-JSON API errors show
the HTTP status and direct users to the server log.

If a native binary cannot load, run
`npm rebuild node-pty --build-from-source --ignore-scripts=false --foreground-scripts` from the
installation directory (for npx, the cache directory containing `node_modules`).
On Debian/Ubuntu, install `python3` and `build-essential` first. This forces a
source build instead of reusing a missing or incompatible prebuilt binary.
Restart Pi Web after repair.

## Touch keys

The terminal autofocuses only with a fine pointer; on touch, tapping the terminal still focuses it.

A portrait touch screen (orientation from `screen.orientation`, never the viewport, which the soft keyboard reshapes) gets Termux's two key rows as the panel's last grid row, so xterm refits above them (`components/TerminalExtraKeys.tsx`, `lib/terminal-extra-keys.ts`). Keys go through `terminal.input(seq, true)` and follow xterm's application cursor mode; CTRL/ALT are one-shot and also modify the next soft-keyboard character. Buttons `preventDefault()` on pointer/mouse down so the keyboard stays up. Resizes clamp to at least 2 rows: the keyboard can fit the panel to one, and a rejected resize disables input.

On a secure page (`canReadClipboard()`: `isSecureContext` and `navigator.clipboard.readText`) the rows end in a two-row PASTE key. Its click (iOS grants clipboard reads on click, not pointerdown) reads the clipboard and pastes through `terminal.paste()` after `stripPasteMarkers()`; a dismissed iOS Paste prompt does nothing. Extension custom panels get no PASTE key.

Press-and-hold paste (`lib/terminal-touch-paste.ts`): iOS shows its Paste menu only over selectable text or an editable box, and xterm's hidden textarea is one cell at the cursor with `opacity: 0`. Where any pointer is coarse, each one-finger `touchstart` moves that textarea, 44px square, under the finger (editable, transparent text/caret/background instead of `opacity: 0`); typing, composition, a paste (after its event) or blur puts it back. A touch keeps its start target, so drags still reach the output. Every text paste is cancelled as a DOM insertion (xterm sends it from the event), so pasted text such as a password never stays in the textarea.

## Terminal appearance

The terminal has no toolbar of its own. The selected terminal tab portals its
actions (light/dark, Reconnect on error, New terminal in this folder, Restart) into the file panel's
workspace header, next to the tab bar, as the header's 30px borderless icon
buttons in app colors. A status dot (`--warning-dot` connecting, `--danger`
error/exited) appears there only while the terminal is not ready; the full cwd
is the tab's tooltip. This holds on mobile too, where the panel is full screen.

The light/dark button switches only the terminal. Switching assigns
`terminal.options.theme` on the existing xterm; it does not recreate the terminal,
reconnect SSE, restart the shell, or discard output/scrollback. The mode is
independent of the app's light/dark mode: `TERMINAL_THEMES[mode]`. The canvas is
the app's `--bg` for that mode (so it joins the selected tab seamlessly when the
modes agree) and the touch-key bar its `--bg-panel`. Each mode keeps one ANSI
palette. Terminal text, cursor and
selection never take the app accent: they only need to stay readable. The
cursor is a blinking 2px bar in the foreground color, also while unfocused;
programs such as vim still set their own shape.

The `pi-web:terminal-light` boolean in `localStorage` syncs mounted panels
and browser tabs, with a page-local fallback if storage is unavailable.
Scoped CSS variables recolor the panel and key bar; `--terminal-bg` must
match xterm’s canvas.

The terminal’s light ANSI palette is independent of the app’s current
semantic tokens. It uses greys for ANSI whites and ochres for yellows so
they stay legible on white. All 16 light ANSI colors meet WCAG’s 4.5:1
normal-text minimum (see [`terminal-theme.test.mjs`](../components/terminal-theme.test.mjs)).
The palette does not remap truecolor or program backgrounds; xterm applies
`minimumContrastRatio: 4.5` when rendering text.

## Verification

`npm test` includes the native PTY and terminal panel/theme unit checks.
`npm run test:terminal` still points to `e2e/terminal.mjs`, but the script
uses the removed sidebar entry and stale status selectors. It is not a
working browser verification until those selectors are updated.
