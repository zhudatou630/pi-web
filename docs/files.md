# File access and previews

## Access

`GET /api/files/<path>?type=` supports `list` (default), `kind` (directory check), `read` (text chunk or inline media/document stream), `download`, `meta`, `preview` (DOCX HTML), and `watch` (file-version SSE).

`allowedRoots` (`lib/file-access.ts`, cached for 5 s) includes session working directories, their project roots, and directories registered through `allowFileRoot()`. Root-based access checks both the requested path and the resolved path; `..` segments are refused. A valid `sessionId` can authorize a specific out-of-root file through an exact path reference in eligible session entries (`lib/session-file-references-core.ts`). This is read-only: it grants neither `list`/`kind` nor editing or other mutations.

The composer's `@` menu lists an explicit path (`./`, `../`, `~/`, absolute, Windows drive or UNC; `lib/at-path.ts`) one directory at a time through `GET /api/file-index/browse?cwd=&path=` (`lib/path-listing.ts`) instead of the project index. The cwd must pass `requireAllowedDirectory()`; the listed directory is whatever the user typed (like `/api/cwd/browse`), names only, `.git`/`.DS_Store` out, at most 200 matches with `truncated`, paths over 500 characters refused. It does not widen `/api/files`: reading a listed file still needs an allowed root.

## In-place text editing

The viewer offers Edit for regular files inside allowed roots, excluding symlink entries and `.git` paths, when the first 256 KiB chunk contains the whole file. Content must be strict UTF-8 without NUL and use uniform LF or CRLF line endings; UTF-16 is view-only.

Save sends `POST /api/files/<path>?type=write` with `{ text, base }` (LF-normalized text and the original bytes' SHA-256; 4 MiB JSON body limit). Writes serialize per file. The server reopens with `O_NOFOLLOW`, checks device/inode/size and the base hash, and returns `409` on a detected conflict. It atomically replaces the file, preserving the original BOM, line-ending style and mode. The final check and rename are not a single atomic operation against external writers.

Drafts live in page memory, follow in-app renames and moves, are dropped on deletion, and trigger a warning on page unload if dirty. A disk change detected by hash or a save conflict keeps the draft but disables Save; reload from disk or copy the draft before discarding it.

## Preview modes

- **Source:** reads 256 KiB chunks by byte offset. Load all asks for confirmation above 16 MiB. Markdown file links with `:line`, `:start-end`, `#L42` or `#L10-L20` open Source at the requested range; optional columns are ignored and at most 16 MiB more is read per reveal.
- **Markdown:** renders frontmatter and offers a heading outline; source chunks load automatically up to 4 MiB.
- **CSV/TSV:** renders a table; a truncated prefix omits its incomplete last record.
- **DOCX:** `mammoth` converts files up to 10 MiB to sandboxed HTML, with embedded images and no external file access. **PDF:** native browser preview with page-fragment links; the read route serves `application/pdf` with `nosniff`.
- **Images and media:** inline images are limited to 10 MiB; audio and video stream and pause when hidden. **HTML:** see [HTML Preview](html-preview.md) for relative assets, sandboxing and inline fallback.

### Text encoding

Source recognizes UTF-16LE/BE BOMs before binary detection; it does not infer UTF-16 without a BOM. Offsets remain bytes, and chunk boundaries preserve UTF-8 sequences and UTF-16 surrogate pairs.

### Mutable previews

Media/document URLs use page-wide increasing versions on reopen or file change, not on visibility changes, so mounted previews retain position. On watch resume or reconnect, the viewer compares the `connected` version with the previous one; only changed files get a new URL. PDF page fragments stay separate from the cache-busting query.

## Uploads

Drop files or folders on the tree root, a folder row or chat, or use the Files toolbar pickers. Chat drops and the attachment button share one path: loose images remain attachments; other entries upload to the cwd with `conflict=skip`, and each uploaded folder gets one path mention (`folder/`). Folder uploads retain nested files but skip internal dot-entries and empty folders. The explorer highlights the uploaded top-level entries.

`POST ?type=upload` takes multipart `files` and parallel `paths`; `POST ?type=upload-check` takes `{ paths }`. Paths are relative to the destination and intermediate symlinks are refused. Conflicts are per file. The browser and server enforce 100 MiB combined (101 MiB multipart body), with no separate per-file cap. Writes are asynchronous; replacements preserve mode via chmod, use an exclusive same-directory temp file and recheck that the target is regular just before rename.

## File tree mutations

Create folders from the toolbar or row menu; rename and confirm deletion from the row menu. Drag entries onto a folder or the tree root to move them. Open tabs follow moves and renames and close on deletion.

Under `/api/files/<path>`, POST `?type=mkdir` takes `{ name }` at the parent, `?type=rename` takes `{ name }` at the entry, and `?type=move` takes `{ directory }` at the entry. DELETE requires `?recursive=1` for real folders (otherwise `409`); recursive removal runs asynchronously. Same-origin mutations stay inside allowed roots and operate on symlink entries, not their targets. They refuse roots and their ancestors, `.git` segments (case-insensitive, ignoring Windows trailing dots/spaces), directories that are or directly hold a checkout, and directories holding a linked worktree of their own repo. They do not scan other deeply nested repositories or move across filesystems.

## Git status and diff

`GET /api/git/status?cwd=…` reports changes with line totals; the explorer uses `?lines=0` to skip numstat and untracked file reads. `StatusRound` coalesces overlapping requests with the same resolved cwd and line-count mode into a shared follow-up scan, not a result cache; a scan is aborted when its last waiter leaves. Full counts use four async workers with reusable 64 KiB buffers and stop at each untracked file's original size. Empty, NUL-containing, non-regular and over-preview-limit files count zero. Status preserves the explorer's symlink spelling and reports renames out of the cwd as deletions. `GET /api/git/diff?cwd=…&path=…` retrieves a single file's patch, including for deleted paths.

### Diff rendering

At 720 px of viewer content width, diffs switch from unified to paired old/new columns; a new or deleted file keeps one column. Split columns always wrap; unified view retains the user's wrap preference. The chat's steps and the file panel draw the same rows (`components/DiffRows.tsx`; looks in `docs/design.md`). Diff rows reuse Source's Prism styles and language detection (`lib/file-types.ts`), including for deleted files. Git mode/rename metadata stays plain; patches over 1,000 rows or 128 KiB fall back to plain text. Line-by-line highlighting does not track multiline syntax.

## Windows shell paths

File links and tool paths map `/d`, `/mnt/d` and `/cygdrive/d` to `D:/` only when the caller's cwd has a Windows drive letter. This uses the cwd, not the browser OS, so POSIX and UNC paths retain their meaning. Cross-drive paths, drive roots and PDF page fragments use the same resolvers.

## Session export

HTML exports use a private `mkdtemp` directory per request to avoid ownership and concurrency conflicts. The whole directory is removed in `finally`, including partial output. Markdown exports need no temp directory.
