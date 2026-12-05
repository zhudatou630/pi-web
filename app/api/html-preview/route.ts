import { guardJsonMutation, jsonError } from "@/lib/api-route";
import fs from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { getFileLanguage } from "@/lib/file-types";
import { chooseHtmlPreviewRoot, createHtmlPreviewUrl } from "@/lib/html-preview";
import { hasParentDirectorySegment, isPathWithinRoots } from "@/lib/path-security";

/**
 * Issues a preview URL for an HTML file inside an allowed root. Files reachable
 * only as a session reference get 403; the viewer then previews them inline.
 */
export async function POST(request: Request) {
  const denied = guardJsonMutation(request);
  if (denied) return denied;

  let filePath: unknown;
  try {
    ({ path: filePath } = await request.json() as { path?: unknown });
  } catch {
    return jsonError("Invalid JSON", 400);
  }
  if (typeof filePath !== "string" || !filePath || hasParentDirectorySegment(filePath)) return jsonError("path must be a file path", 400);
  if (getFileLanguage(filePath) !== "html") return jsonError("Not an HTML file", 400);

  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(filePath, allowedRoots) || !isExistingFilePathAllowed(filePath, allowedRoots)) return jsonError("Access denied", 403);
  let realFile: string;
  let entry: string;
  try {
    realFile = fs.realpathSync(filePath);
    if (!fs.statSync(realFile).isFile()) return jsonError("Not a file", 400);
    // A symlinked page keeps its name and directory, as when opened from disk.
    entry = path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
  } catch {
    return jsonError("Not found", 404);
  }

  const root = await chooseHtmlPreviewRoot(entry, allowedRoots);
  // The page itself must be servable under the root, or the preview would 404.
  if (!root || !isPathWithinRoots(realFile, new Set([root]))) return jsonError("Access denied", 403);
  return NextResponse.json({ url: createHtmlPreviewUrl(root, entry) });
}
