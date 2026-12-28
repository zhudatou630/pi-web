# Design language: paper, ink, pixel

What Pi Web looks like and why. [UI conventions](ui.md) says how each surface behaves; when the two disagree about looks, this file wins.

The lineage is Omarchy's own apps: one window, flat, square, driven by type rather than decoration. The signature is ours: the pixel wordmark, and state drawn in the same square pixels.

## Six rules

1. **One sheet of paper.** Sidebar, chat, file panel, menus and dialogs all sit on `--bg`. Nothing is separated by a different gray or by a shadow.
2. **Lines make the structure.** Panes meet at a 1px `--border` hairline that runs the full height. Top bars share one height and carry no line, so nothing crosses the vertical ones: the ink underline of the chosen tab is the only mark there, and content scrolled under a bar fades out over 16px. A layer that floats over content is framed in the darker `--border-strong`.
3. **Square.** `--ui-radius` is 0 and is the only radius. Circles are only for things that turn (spinners).
4. **Ink ranks, color reports.** Hierarchy comes from `--text`, `--text-muted`, `--text-dim`. Chrome (selection, focus, checks, switches, matches, meters) is ink. Color is only for:
   - state: unread `--accent`, waiting `--warning`, error `--danger`, success `--success`;
   - diffs and Git status;
   - links in prose, and code or terminal output;
   - data: usage charts are steps of `--accent`.
5. **Across is underlined, down is filled.** A choice in a horizontal set (chat tabs, panel views, file tabs, Source/Preview/Diff, segmented settings) is `--text` with a 1px ink underline at the bottom of its bar; the others are `--text-muted`, and hover only brightens the text. A choice in a vertical list (sessions, files, settings nav) is a full-row `--bg-selected` block; hover is `--bg-hover`. Menus mark the current choice with an ink check and keep the fill for the pointer or keyboard cursor. Never underline and fill together. An underline is as wide as its words where nothing else sets the width, and only ever means “chosen”: data bars are blocks beside their label (8px or taller), never a line under it. Rows of a data table are not choices: hover brightens their text.
6. **State is a pixel.** A mark without text (session state, unsent draft, disconnected watch) is a 6px square, on whole pixels, the wordmark's own unit. The context ring is square too: 2px, filling clockwise from the top. Color and breathing carry the meaning. A badge with a number or letter keeps its size and only loses its corners.

## Tokens

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg` | `#ffffff` | `#1c1c1c` | The paper: every surface, floating ones included |
| `--bg-well` | `#f5f5f5` | `#262626` | A ground *inside* the paper: code, logs, tool cards, tags, your own message, disabled fields. Never a pane |
| `--bg-hover` / `--bg-selected` | `#f0f0f0` / `#e6e6e6` | `#2c2c2c` / `#333333` | Row and icon-button fills; count badges |
| `--diff-added` / `--diff-removed` | 10% `--success` / `--danger` on `--bg` | same | Changed lines of a diff |
| `--border` | `#e5e5e5` | `#333333` | Hairlines, fields, cards at rest |
| `--border-strong` | `#b4b4b4` | `#5c5c5c` | Frames of floating layers; hovered fields and composer |
| `--text`, `--text-muted`, `--text-dim` | | | Three tiers of ink; no other grays |
| `--ui-radius` | `0px` | | Every corner |
| `--workspace-header-height` / `--toolbar-height` | 34px / 30px | (phones 40px / 36px) | Top bars / the bar inside a panel (Notes, file viewer) |

## States

- **Focus is not selection.** A field or the composer turns its 1px frame to `--text`, on touch and in bash mode too. Anything else gets a 2px `--text` outline on `:focus-visible`, drawn inward (`outline-offset: -2px`) wherever a scroller or full-height tab would clip it.
- **Taking color away must not take the state away.** A search match in text that is already ink is underlined (inside a document, where links are underlined, it gets a light ground); the current match is inverted (`--text` ground, `--bg` text). A latched control (terminal Ctrl/Alt) is inverted too.
- **Three fills, all opaque**, each one step further from the paper, in both modes: well, hover, selected. A control or sticky head lying over content can use them as they are.
- **No mixed grays.** Do not `color-mix` ink, borders or fills into a new gray. Exempt: chart steps, veils over pixels or a pane (image edges, drop zones), text-search grounds, and the idle mark, which lies on every fill.
- A split pane that is not focused shows its tab in `--text` without the underline; a previewed tab stays `--text-muted`, underlined when current.

Removed, do not bring back: `--bg-panel`, `--bg-subtle`, `--user-bg`, `--tool-bg`, `--ui-chip-bg`, `--bg-elevated`, `--ui-radius-sm/md/lg/xl`, `--ui-shadow-*`, `--segmented-*`, `--accent-hover`.

## Diffs

One look for the file panel and the chat's steps (`components/DiffRows.tsx`); the saved export uses the same grounds.

- A changed line is one flat band, numbers included, on `--diff-added` / `--diff-removed`, with a colored `+` / `-`. No bar at the edge: ground and sign already say it.
- Where lines were left out: a `--bg-well` row with their number in dim UI type, then the enclosing function when git names it. Never the raw `@@` range; the line numbers carry it.
- Unified view keeps a change block together: all removed lines, then all added ones. The missing side of a split row is `--bg-well`.

## Controls

Native controls are drawn once, in `app/globals.css`: checkbox, search clear, `<summary>` chevron, text selection. Use the plain element; do not restyle it per page. A checkbox is 13px, a size to hit; only one in prose (a task list) scales with its text, as part of the line.

## Motion

Motion answers the hand; it does not decorate.

- Two durations: `--motion-fast` (120ms) for color, press, menus and everything that leaves; `--motion-base` (180ms) for what enters or moves: panels, notices, drawers. One curve for movement, `--ease-out`; it starts at once and settles without a bounce. Nothing overshoots.
- What a key opens many times a day just appears: `/` and `@` completion, session search. So does what replaces the whole view: a tab, a theme.
- A press darkens the fill one step (`--bg-selected`); nothing scales.
- The only loop is breathing, 1.6s, and it means “running”. Spinners turn only where a control is busy.
- With reduced motion, movement goes; color fades and breathing stay, since breathing is a state.

## Icons

- Square caps, mitered joins (`SvgFrame` in `components/Icons.tsx` sets both), no `rx`. A square cap turns a zero-length dash into a pixel.
- What is a box is drawn with corners: folder, sheet, bin, tray, book, bubble, elbow arrows and branch lines. Nodes, slider knobs and the dots of “more” are squares.
- What is round stays round: lens, clock, globe, eye, sun and moon, refresh, spinner. Brand marks are never redrawn.

## Adding something

- Reach for a word before an icon, a line before a box, space before a line.
- One frame at most between the paper and the content; inside it use rows, wells and hairlines.
- If it needs a color, name the state it reports. If it has none, use ink.
- A new token needs two unrelated users.
