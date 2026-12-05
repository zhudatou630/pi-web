import { jsonError, withApiError } from "@/lib/api-route";
import { NextRequest, NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed, isWindowsAbsolutePath } from "@/lib/file-access";
import { getGitFileDiff } from "@/lib/git-changes";
import { isPathWithExistingAncestorWithinRoots } from "@/lib/path-security";

export const GET = withApiError(async (request: NextRequest) => {
  const cwd = request.nextUrl.searchParams.get("cwd") ?? "";
  const filePath = request.nextUrl.searchParams.get("path") ?? "";
  if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) return jsonError("cwd must be an absolute path", 400);
  if (!filePath || (!filePath.startsWith("/") && !isWindowsAbsolutePath(filePath))) return jsonError("path must be an absolute path", 400);

  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isFilePathAllowed(filePath, allowedRoots)) return jsonError("Access denied", 403);
  // Authorize the target's nearest existing entry so deleted-file diffs still work,
  // without letting a symlink or junction redirect the target outside the roots.
  if (!isExistingFilePathAllowed(cwd, allowedRoots) || !isPathWithExistingAncestorWithinRoots(filePath, allowedRoots)) return jsonError("Access denied", 403);

  return NextResponse.json(await getGitFileDiff(cwd, filePath));
});
