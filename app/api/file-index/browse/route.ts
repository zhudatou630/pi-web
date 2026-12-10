import { jsonError } from "@/lib/api-route";
import { NextRequest, NextResponse } from "next/server";
import { requireAllowedDirectory } from "@/lib/file-access";
import { listAtPath } from "@/lib/path-listing";

const MAX_PATH_LENGTH = 500;
/** Mid-typing prefixes name no directory yet; that is no error, just no entries. */
const UNLISTABLE_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

// GET /api/file-index/browse?cwd=/abs/session/cwd&path=../other/src
// The @ menu's explicit paths (`./`, `../`, `~/`, absolute, Windows, UNC): one
// directory's file and folder names under the typed prefix, capped at
// PATH_LISTING_LIMIT (`truncated`). The cwd must be an allowed session root,
// as for the index; the listed directory is whatever the user typed (like the
// cwd picker's /api/cwd/browse), names only. Reading a listed file still goes
// through /api/files and its allow-list.
export async function GET(req: NextRequest) {
  const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
  const raw = req.nextUrl.searchParams.get("path") ?? "";
  if (!raw) return jsonError("path is required", 400);
  // Refused rather than cut: a cut path lists another directory than typed.
  if (raw.length > MAX_PATH_LENGTH) return jsonError("path is too long", 400);
  const directory = await requireAllowedDirectory(cwd);
  if (directory instanceof Response) return directory;

  try {
    return NextResponse.json(await listAtPath(cwd, raw));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (UNLISTABLE_CODES.has(code)) return NextResponse.json({ entries: [], truncated: false });
    console.warn("[file-index/browse] failed to list directory:", error);
    return jsonError("Failed to list directory", 500);
  }
}
