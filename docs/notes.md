# Notes

Global quick notes and snippets shared by every client of one Pi Web server. Deliberately light: no agent access (no tool, no context, no pin), no projects, folders, search or filters.

## Data
- `~/.pi/agent/pi-web/notes.json` (`lib/notes-store.ts`, locked + atomic like the sidebar state; a corrupt file is never overwritten). `{ version: 1, notes: [{ id, text, kind, tag, createdAt, updatedAt }] }`.
- `kind` is `"note"` (quick note) or `"phrase"` (snippet). `tag` is at most one string (trimmed, inner whitespace collapsed, ≤ 24 characters) or null. One tag, not many: grouping by tag then never lists a note twice.
- Tags have no table of their own: a tag exists while a note uses it. Notes and snippets share the tag vocabulary; each list shows only the tags it uses.
- A note is plain Markdown. Its first non-empty line is the title, with heading, list and task prefixes stripped. Todos support `-`, `*`, `+` and ordered lists with `[ ]`, `[x]` or `[X]`, including blockquoted items; fenced code is skipped (`lib/note-text.ts`).
- Limits: 64 KB per note (413), 1000 notes (409). Empty notes cannot be created.
- API: `GET/POST /api/notes`, `PATCH/DELETE /api/notes/[id]`, `PATCH /api/notes/tags { from, to }` (rename on every note; onto an existing tag it merges).

## Concurrency
- A text PATCH carries `baseUpdatedAt`; if another client saved since, the server answers `409 { note }` and writes nothing. The editor then offers "Load new version" / "Keep mine" (the latter re-saves on top of the server version). Never overwrite silently.
- `updatedAt` is strictly increasing and moves only with the text: kind, tag and tag renames never conflict with an edit elsewhere.
- Clients load once per page (`hooks/useNotes.ts`, one copy shared by the view and every composer) and again on `visibilitychange`→visible and `online`. No SSE or polling. The store holds server snapshots only; a GET that overlapped a local write is fetched again.
- Unsaved text lives in `drafts` (`{ base, text }` per note, page memory), shown by lists and resumed by a reopened editor with its base, so its save still conflicts. A finished save clears only the draft it sent and moves a newer draft on the same base onto the result (`settleNoteDraft`).
- The editor saves 600 ms after typing stops, on blur, on leaving (unmount) and on a hidden page (`keepalive`, best effort). Saves run one at a time. Back waits for the save and stays put on failure or conflict (the error / conflict line says why); while it runs the text is read-only.
- A new note is created by its first non-empty save; going back from an empty one leaves nothing. Emptying an existing note then going back deletes it with `?baseUpdatedAt=`, so a version saved elsewhere since is kept (409, conflict line).
- A note deleted elsewhere while this editor holds unsaved text stays open and is saved as a new note; until then its draft stays listed.
- Known limit: drafts are page memory. Text whose save failed or conflicted, or of a new note not created yet, is lost on reload; the open editor makes the browser ask first.

## UI
- The file panel's third fixed view, `Changes | Files | Notes`, also in `⋯`'s panel shortcuts. Unlike the other two it follows no cwd, project or session.
- List toolbar: the kind switch `Notes | Snippets` (remembered per device) and a text button labeled "New note" or "New snippet". No quick-entry field.
- Rows show the title (`--text-muted`, `.fade-clip`) and time, with a second line only for more text or todos (`1/3 · preview`). The trailing Insert (snippets) or Copy (notes) and `⋯` appear on fine-pointer hover; touch keeps the first action and opens the menu by long press.
- Right-click or long press opens the row menu at the pointer; `⋯` opens it underneath with right edges aligned. Actions: Insert into message, Copy, Make snippet / Make note, Delete.
- Deleting a note uses an inline menu confirmation, not a modal: prompt, note title, Cancel / Delete. This applies to both the row and editor menus.
- Groups appear only if the list has a tagged item: tags by name, "Untagged" last, newest edit first within each group. Fold state is remembered per device; a folded head shows its count. A tag head's `⋯` opens an inline Rename tag field; merging into an existing tag requires a confirmation modal.
- Todos stay plain Markdown in a plain textarea (no rich editor). The editor's checklist button turns the caret's line, or every selected line, into `- [ ] ` items, or back when all are items; Enter at the end of an item starts the next, Enter on an empty item ends the list (`toggleTaskLines` / `continueTaskOnEnter` in `lib/note-text.ts`, applied through the native edit so Undo works). Ticking happens in Read.
- Editor toolbar: back, tag menu ("Add tag" or the tag: find, pick, create, No tag), time, Checklist (edit mode), Read/Edit, Insert (snippets), Copy and `⋯` (the row menu, acting on the text shown).
- Edit is a borderless textarea in the 13px prose tier. Read uses `MarkdownBody` with clickable task checkboxes that save immediately. `onToggleTask` gets the item's offset in the raw text, before normalization, so code blocks or quotes do not shift which line `toggleNoteTaskAt` writes. There is no "saved" indicator; only failures show, with Retry.
- Insert goes to the focused composer (`insertText`); a panel covering the chat (phone, overlay widths) closes.
- Composer: `+` opens a menu when image generation or any snippet exists; "Snippets ›" lists titles grouped by tag (headings only when some snippet is tagged) and inserts the full text at the caret.
