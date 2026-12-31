export type SplitDiffCellType = "context" | "removed" | "added" | "empty";

export interface SplitDiffCell {
  lineNo: number | null;
  text: string;
  type: SplitDiffCellType;
}

export type SplitDiffRow =
  | { type: "hunk"; text: string; skippedLines?: number | null; /** The enclosing function, as git prints it after the ranges; only where it changes. */ context?: string; noteSide?: "old" | "new" | "both" }
  | { type: "line"; left: SplitDiffCell; right: SplitDiffCell };

export interface SplitDiffFile {
  oldPath?: string;
  newPath?: string;
  rows: SplitDiffRow[];
}

interface PendingChangeLine {
  lineNo: number;
  text: string;
}

export function parseUnifiedPatch(text: string): SplitDiffFile[] | null {
  const files: SplitDiffFile[] = [];
  let current: SplitDiffFile | null = null;
  let pendingOldPath: string | undefined;
  let oldLineNo = 0;
  let newLineNo = 0;
  // Lines still expected in the current hunk body, from the @@ header counts.
  // While either is positive we are inside a hunk, where a line starting with
  // "--- "/"+++ " is a removed/added content line (e.g. "-- x"/"++ x"), not a
  // file header — checking for headers there splits one file into bogus extras.
  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;
  let previousEnd: { old: number; new: number } | null = null;
  let previousContext = "";
  let removed: PendingChangeLine[] = [];
  let added: PendingChangeLine[] = [];
  let changeNotes: { text: string; side: "old" | "new" | "both" }[] = [];
  let lastLineSide: "old" | "new" | "both" = "both";

  const emptyCell = (): SplitDiffCell => ({ lineNo: null, text: "", type: "empty" });
  const flushChanges = () => {
    if (!current) {
      removed = [];
      added = [];
      changeNotes = [];
      return;
    }
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i++) {
      const left = removed[i]
        ? { lineNo: removed[i].lineNo, text: removed[i].text, type: "removed" as const }
        : emptyCell();
      const right = added[i]
        ? { lineNo: added[i].lineNo, text: added[i].text, type: "added" as const }
        : emptyCell();
      current.rows.push({ type: "line", left, right });
    }
    for (const note of changeNotes) current.rows.push({ type: "hunk", text: note.text, noteSide: note.side });
    removed = [];
    added = [];
    changeNotes = [];
  };

  // Without the final line break, so the empty string after it is no line.
  for (const line of text.replace(/\r?\n$/, "").split(/\r?\n/)) {
    const insideHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;

    // File headers only appear between hunks, never inside a hunk body.
    if (!insideHunk) {
      if (line.startsWith("--- ")) {
        flushChanges();
        pendingOldPath = cleanPatchPath(line.slice(4));
        continue;
      }

      if (line.startsWith("+++ ")) {
        flushChanges();
        current = { ...patchPaths(pendingOldPath, cleanPatchPath(line.slice(4))), rows: [] };
        files.push(current);
        previousEnd = null;
        previousContext = "";
        continue;
      }
    }

    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      if (!current) {
        current = { rows: [] };
        files.push(current);
      }
      flushChanges();
      oldLineNo = Number(hunk[1]);
      newLineNo = Number(hunk[3]);
      hunkOldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      hunkNewRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
      const named = line.slice(hunk[0].length).trim();
      // Named once: hunks in the same function follow each other.
      const context = named !== previousContext && named;
      previousContext = named;
      const oldStart = oldLineNo + (hunkOldRemaining === 0 ? 1 : 0);
      const newStart = newLineNo + (hunkNewRemaining === 0 ? 1 : 0);
      const oldGap = previousEnd ? oldStart - previousEnd.old : 0;
      const newGap = previousEnd ? newStart - previousEnd.new : 0;
      current.rows.push({ type: "hunk", text: line, ...(oldGap > 0 || newGap > 0
        ? { skippedLines: oldGap === newGap ? oldGap : null } : {}), ...(context ? { context } : {}) });
      previousEnd = { old: oldStart + hunkOldRemaining, new: newStart + hunkNewRemaining };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("\\ ")) {
      if (removed.length > 0 || added.length > 0) changeNotes.push({ text: line, side: lastLineSide });
      else current.rows.push({ type: "hunk", text: line, noteSide: lastLineSide });
      continue;
    }

    const prefix = line[0];
    const content = line.slice(1);

    // Git omits a blank context line's leading space under `diff.suppressBlankEmpty`.
    const blankContext = line === "" && hunkOldRemaining > 0 && hunkNewRemaining > 0;

    if (prefix === " " || blankContext) {
      flushChanges();
      current.rows.push({
        type: "line",
        left: { lineNo: oldLineNo++, text: content, type: "context" },
        right: { lineNo: newLineNo++, text: content, type: "context" },
      });
      lastLineSide = "both";
      if (hunkOldRemaining > 0) hunkOldRemaining--;
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (prefix === "-") {
      removed.push({ lineNo: oldLineNo++, text: content });
      lastLineSide = "old";
      if (hunkOldRemaining > 0) hunkOldRemaining--;
    } else if (prefix === "+") {
      added.push({ lineNo: newLineNo++, text: content });
      lastLineSide = "new";
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (line !== "") {
      flushChanges();
      lastLineSide = "both";
      current.rows.push({ type: "hunk", text: line });
    }
  }

  flushChanges();

  const parsed = files.filter((file) => file.rows.some((row) => row.type === "line"));
  return parsed.length > 0 ? parsed : null;
}

/** A new or deleted file: one of two columns would be empty. An edit has context on both sides. */
export function isOneSidedDiff(rows: readonly SplitDiffRow[]): boolean {
  return (["left", "right"] as const).some((side) => rows.every((row) => row.type !== "line" || row[side].type === "empty"));
}

export type UnifiedDiffRow =
  | Extract<SplitDiffRow, { type: "hunk" }>
  | { type: "line"; cell: SplitDiffCell; oldLineNo: number | null; newLineNo: number | null };

/** Keep whole change blocks in patch order, rather than interleaving paired replacements. */
export function unifiedDiffRows(rows: SplitDiffRow[]): UnifiedDiffRow[] {
  const result: UnifiedDiffRow[] = [];
  let removed: UnifiedDiffRow[] = [];
  let oldNotes: UnifiedDiffRow[] = [];
  let added: UnifiedDiffRow[] = [];
  let newNotes: UnifiedDiffRow[] = [];
  const flush = () => {
    for (const row of removed) result.push(row);
    for (const row of oldNotes) result.push(row);
    for (const row of added) result.push(row);
    for (const row of newNotes) result.push(row);
    removed = [];
    oldNotes = [];
    added = [];
    newNotes = [];
  };
  for (const row of rows) {
    if (row.type === "hunk" && (row.noteSide === "old" || row.noteSide === "new")) {
      if (row.noteSide === "old") oldNotes.push(row);
      else newNotes.push(row);
    } else if (row.type === "hunk") {
      flush();
      result.push(row);
    } else if (row.left.type === "context" || row.right.type === "context") {
      flush();
      result.push({
        type: "line",
        cell: row.right.type === "context" ? row.right : row.left,
        oldLineNo: row.left.lineNo,
        newLineNo: row.right.lineNo,
      });
    } else {
      if (row.left.type !== "empty") removed.push({ type: "line", cell: row.left, oldLineNo: row.left.lineNo, newLineNo: null });
      if (row.right.type !== "empty") added.push({ type: "line", cell: row.right, oldLineNo: null, newLineNo: row.right.lineNo });
    }
  }
  flush();
  return result;
}

/**
 * `/dev/null` is no path. Git's `a/` and `b/` go only when both sides fit that form: pi's own
 * `edit` patches carry real paths, where `a/foo.ts` on both sides is a folder named `a`.
 */
function patchPaths(oldPath: string | undefined, newPath: string): Pick<SplitDiffFile, "oldPath" | "newPath"> {
  const isGit = (oldPath === "/dev/null" || oldPath?.startsWith("a/")) && (newPath === "/dev/null" || newPath.startsWith("b/"));
  const clean = (path: string | undefined) => (path === "/dev/null" ? undefined : isGit ? path?.slice(2) : path);
  return { oldPath: clean(oldPath), newPath: clean(newPath) };
}

const C_ESCAPES: Record<string, string> = {
  '"': '"', "\\": "\\", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
};
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function cleanPatchPath(path: string): string {
  const quoted = path.match(/^\s*"((?:[^"\\]|\\.)*)"(?:\t.*|\s*)$/)?.[1];
  if (quoted === undefined) return path.split("\t", 1)[0].trim();
  // Git quotes UTF-8 bytes, not code points. Decode adjacent octets together.
  return quoted.replace(/(?:\\[0-3][0-7]{2})+|\\["\\abtnvfr]/g, (escape) => {
    if (escape.length === 2) return C_ESCAPES[escape[1]];
    return utf8.decode(Uint8Array.from(escape.slice(1).split("\\"), (byte) => parseInt(byte, 8)));
  });
}
