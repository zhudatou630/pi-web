// The syntax of an @ token that names a path: which tokens list a directory
// instead of filtering the project index, and how such a token splits into
// the prefix every entry is displayed under and the segment begun. Pure
// string work with nothing from Node, so the composer and the server's
// lib/path-listing.ts read the same token the same way.

const WINDOWS_ABSOLUTE_RE = /^[a-zA-Z]:[\\/]/;
const UNC_RE = /^\\\\/;
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

/** `C:\`, `C:/`, `\\host\share`: a backslash separates inside these only. */
export function isWindowsPathSyntax(value: string): boolean {
  return WINDOWS_ABSOLUTE_RE.test(value) || UNC_RE.test(value);
}

/**
 * True for an @ token that names a directory to list instead of a query for
 * the project index: a path from the filesystem root, home, a Windows drive or
 * UNC share, or one with an explicit `.`/`..` segment. `./src/` shows what is
 * on disk where `src/` shows the index. Elsewhere a backslash is part of a
 * name, so `..\x` is a query.
 */
export function isOutsideCwdPathQuery(query: string): boolean {
  if (query === "~" || query.startsWith("~/")) return true;
  if (query.startsWith("/") || isWindowsPathSyntax(query)) return true;
  return DOT_SEGMENT_RE.test(query);
}

/** Index of the last separator; a backslash counts only inside a Windows-style path. */
export function lastPathSeparator(value: string): number {
  const slash = value.lastIndexOf("/");
  return isWindowsPathSyntax(value) ? Math.max(slash, value.lastIndexOf("\\")) : slash;
}

export interface AtPathPrefix {
  /** Prefix every entry is displayed under, separator included. */
  displayBase: string;
  /** The part of the last segment already typed. */
  namePrefix: string;
}

/**
 * "~/Dev/ap" lists under "~/Dev/" what matches "ap". "~", "." and ".." name a
 * directory of their own. Null for a token without a directory part ("src").
 */
export function splitAtPath(raw: string): AtPathPrefix | null {
  if (raw === "~") return { displayBase: "~/", namePrefix: "" };
  if (raw === ".") return { displayBase: "./", namePrefix: "" };
  if (raw === "..") return { displayBase: "../", namePrefix: "" };
  const separator = lastPathSeparator(raw);
  if (separator < 0) return null;
  return { displayBase: raw.slice(0, separator + 1), namePrefix: raw.slice(separator + 1) };
}
