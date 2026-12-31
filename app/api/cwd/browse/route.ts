import { jsonError } from "@/lib/api-route";
import { errorCode } from "@/lib/errors";
import { NextRequest, NextResponse } from "next/server";
import { stat } from "fs/promises";
import {
  getBrowseStartDirectory,
  getParentDirectory,
  listDirectories,
  listWindowsDrives,
  resolveDirectory,
  shouldShowWindowsDrivePicker,
} from "@/lib/directory-browser";

// GET /api/cwd/browse?path=...：列出文件系统中的可读子目录。
export async function GET(request: NextRequest) {
  try {
    const requested = request.nextUrl.searchParams.get("path")?.trim();

    if (shouldShowWindowsDrivePicker(requested)) {
      return NextResponse.json({
        path: "",
        parentPath: null,
        drives: await listWindowsDrives(),
        directories: [],
      });
    }

    const resolved = await resolveDirectory(getBrowseStartDirectory(requested));

    const directoryStat = await stat(resolved);
    if (!directoryStat.isDirectory()) return jsonError("Path is not a directory", 400);

    const directories = await listDirectories(resolved);

    return NextResponse.json({
      path: resolved,
      parentPath: getParentDirectory(resolved),
      directories,
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === "EACCES" || code === "EPERM") return jsonError("Permission denied", 403);
    if (code === "ENOENT" || code === "ENOTDIR") return jsonError("Directory does not exist", 404);
    return jsonError("Directory cannot be read", 500);
  }
}
