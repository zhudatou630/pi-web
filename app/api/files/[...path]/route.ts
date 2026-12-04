import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
} from "@/lib/file-access";
import {
  BINARY_FILE_ERROR,
  DOCX_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getDocumentMime,
  getFileExt,
  getImageMime,
  getFileLanguage as getLanguage,
  getVideoMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { isIgnoredEntryName } from "@/lib/file-ignore";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { isApiRequestAllowed } from "@/lib/request-security";
import {
  inspectUploadTargets,
  parseUploadConflictStrategy,
  uploadDestination,
  validateUploadPaths,
  writeUploadFile,
} from "@/lib/file-upload";
import { parseFormDataWithinLimit, parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { filePathFromApiSegments, samePath } from "@/lib/paths";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { readTextPreviewChunk } from "@/lib/text-preview";
import { MAX_TEXT_EDIT_REQUEST_BYTES, TextEditError } from "@/lib/text-edit";
import { isEditableFile, writeEditedTextFile } from "@/lib/text-edit-write";
import { streamFile } from "@/lib/file-stream";
import { FileMutationError, fileMutationError, manageFile, resolveMutationDirectory } from "@/lib/file-manage";

const FILE_REQUEST_TYPES = ["list", "read", "download", "meta", "preview", "watch", "kind"] as const;
type FileRequestType = typeof FILE_REQUEST_TYPES[number];
const FILE_REQUEST_TYPE_SET = new Set<string>(FILE_REQUEST_TYPES);
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;

function getFileVersion(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function parseFileRequestType(value: string): FileRequestType | null {
  return FILE_REQUEST_TYPE_SET.has(value) ? (value as FileRequestType) : null;
}

function mutationResponse(error: unknown, fallback: string) {
  const failure = fileMutationError(error, fallback);
  return NextResponse.json({ error: failure.message }, { status: failure.status });
}

async function writeText(request: NextRequest, target: string, roots: Set<string>) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "Expected application/json" }, { status: 415 });
  }
  try {
    const body = await parseJsonWithinLimit(request, MAX_TEXT_EDIT_REQUEST_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
    }
    const { text, base } = body as { text?: unknown; base?: unknown };
    return NextResponse.json(await writeEditedTextFile(target, text, base, roots));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return NextResponse.json({ error: error.message }, { status: 413 });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    if (error instanceof TextEditError) return NextResponse.json({ error: error.message }, { status: error.status });
    return mutationResponse(error, "Could not save file");
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const target = filePathFromApiSegments((await params).path);
    const type = request.nextUrl.searchParams.get("type") ?? "upload";
    const roots = await getAllowedFileRoots();
    if (type === "write") return await writeText(request, target, roots);
    if (type === "mkdir" || type === "rename" || type === "move") {
      const body = await request.json().catch(() => null) as { name?: unknown; directory?: unknown } | null;
      if (type === "move") {
        if (typeof body?.directory !== "string") {
          return NextResponse.json({ error: "Missing destination directory" }, { status: 400 });
        }
        return NextResponse.json({ path: await manageFile(target, { type, directory: body.directory }, roots) });
      }
      return NextResponse.json({ path: await manageFile(target, { type, name: body?.name }, roots) });
    }
    if (type !== "upload" && type !== "upload-check") {
      return NextResponse.json({ error: "Invalid upload request type" }, { status: 400 });
    }
    const directory = resolveMutationDirectory(target, roots);

    if (type === "upload-check") {
      const body = await request.json().catch(() => null) as { paths?: unknown } | null;
      const paths = body?.paths;
      if (!Array.isArray(paths) || !paths.every((value) => typeof value === "string")) {
        return NextResponse.json({ error: "paths must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadPaths(paths);
      if (validationError) return NextResponse.json({ error: validationError }, { status: 400 });
      return NextResponse.json(inspectUploadTargets(directory, paths));
    }

    const strategy = parseUploadConflictStrategy(request.nextUrl.searchParams.get("conflict"));
    if (!strategy) {
      return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
    }

    const initialDirectory = fs.statSync(directory);
    let formData: FormData;
    try {
      formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      throw error;
    }
    const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
    if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
      return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
    }
    const paths = formData.getAll("paths");
    if (paths.length !== files.length || !paths.every((value) => typeof value === "string")) {
      return NextResponse.json({ error: "Each file must have a relative path" }, { status: 400 });
    }
    const validationError = validateUploadPaths(paths);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    const verifyDirectory = () => {
      const current = fs.lstatSync(directory);
      if (current.dev !== initialDirectory.dev || current.ino !== initialDirectory.ino || fs.realpathSync(directory) !== directory) {
        throw new FileMutationError("Upload directory changed", 409);
      }
    };
    verifyDirectory();
    const inspection = inspectUploadTargets(directory, paths);
    if (strategy === "error" && inspection.conflicts.length > 0) {
      return NextResponse.json({
        error: "One or more files already exist",
        conflicts: inspection.conflicts,
        nonReplaceable: inspection.nonReplaceable,
      }, { status: 409 });
    }

    const conflictSet = new Set(inspection.conflicts);
    const nonReplaceableSet = new Set(inspection.nonReplaceable);
    const uploaded: string[] = [];
    const skipped: string[] = [];
    const errors = inspection.errors;
    const blocked = new Set(errors.map(({ name }) => name));

    for (const [index, file] of files.entries()) {
      const name = paths[index];
      if (blocked.has(name)) continue;
      if (conflictSet.has(name) && strategy === "skip") {
        skipped.push(name);
        continue;
      }
      if (nonReplaceableSet.has(name)) {
        errors.push({ name, error: "Cannot replace a non-regular file" });
        continue;
      }

      try {
        const bytes = Buffer.from(await file.arrayBuffer());
        verifyDirectory();
        const destination = uploadDestination(directory, name, true)!;
        const parent = path.dirname(destination);
        const original = fs.statSync(parent);
        const recheck = () => {
          verifyDirectory();
          if (!uploadDestination(directory, name, false)) throw new FileMutationError("Upload directory changed", 409);
          const current = fs.statSync(parent);
          if (current.dev !== original.dev || current.ino !== original.ino) throw new FileMutationError("Upload directory changed", 409);
        };
        await writeUploadFile(destination, bytes, conflictSet.has(name), recheck);
        uploaded.push(name);
      } catch (error) {
        errors.push({ name, error: fileMutationError(error, "Could not write file").message });
      }
    }

    return NextResponse.json(
      { uploaded, skipped, errors },
      { status: errors.length > 0 ? 207 : 200 },
    );
  } catch (error) {
    return mutationResponse(error, "Upload failed");
  }
}

/** Deletes the entry itself; real directories are removed recursively after protection checks. */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const filePath = filePathFromApiSegments((await params).path);
    const recursive = request.nextUrl.searchParams.get("recursive") === "1";
    await manageFile(filePath, { type: "delete", recursive }, await getAllowedFileRoots());
    return NextResponse.json({ ok: true });
  } catch (error) {
    return mutationResponse(error, "Delete failed");
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    background: #fff;
    box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
  }
  .file-title {
    margin: 0 0 28px;
    padding-bottom: 10px;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #111827; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 9px; vertical-align: top; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #2563eb; }
  @media (max-width: 720px) {
    body { padding: 0; background: #fff; }
    main { min-height: 100vh; padding: 28px 22px; box-shadow: none; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    // Session references bypass realpath authorization, but must never bypass traversal refusal.
    if (hasParentDirectorySegment(filePath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const rawType = request.nextUrl.searchParams.get("type") ?? "list";
    const type = parseFileRequestType(rawType);
    if (!type) {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    const sessionId = request.nextUrl.searchParams.get("sessionId");

    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    // A link may open a folder only if Files could list it, not via a session reference.
    const allowedBySessionReference =
      !allowedByRoot &&
      type !== "list" && type !== "kind" &&
      await isFilePathReferencedBySession(filePath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (type !== "watch") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    const existingAuthorizationPath = stat ? filePath : path.dirname(filePath);
    if (
      !allowedBySessionReference
      && !isExistingFilePathAllowed(existingAuthorizationPath, allowedRoots)
    ) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if (type === "kind") {
      return NextResponse.json({ isDirectory: stat?.isDirectory() === true });
    }

    if (type === "read") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
        }
        return streamFile(filePath, stat, imageMime, request);
      }
      const audioMime = getAudioMime(filePath);
      if (audioMime) {
        return streamFile(filePath, stat, audioMime, request);
      }
      const videoMime = getVideoMime(filePath);
      if (videoMime) {
        return streamFile(filePath, stat, videoMime, request);
      }
      const documentMime = getDocumentMime(filePath);
      if (documentMime) {
        return streamFile(filePath, stat, documentMime, request);
      }
      const rawOffset = request.nextUrl.searchParams.get("offset");
      if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const offset = Number(rawOffset ?? 0);
      if (!Number.isSafeInteger(offset) || offset > stat.size) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const chunk = readTextPreviewChunk(filePath, stat.size, offset);
      if (offset === 0 && chunk.content.slice(0, 8000).includes("\0")) {
        return NextResponse.json({ error: BINARY_FILE_ERROR }, { status: 415 });
      }
      if (chunk.edit?.editable && !isEditableFile(filePath, allowedRoots)) {
        chunk.edit = { editable: false, reason: "access" };
      }
      const language = getLanguage(filePath);
      return NextResponse.json({
        ...chunk,
        language,
        size: stat.size,
        version: getFileVersion(stat),
      });
    }

    if (type === "download") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const mime = getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
      return streamFile(filePath, stat, mime, request, { asDownload: true });
    }

    if (type === "meta") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const videoMime = getVideoMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return NextResponse.json({
        size: stat.size,
        version: getFileVersion(stat),
        language: getLanguage(filePath),
        mime: imageMime || audioMime || videoMime || documentMime || "text/plain",
        previewKind: documentPreviewKind(filePath),
      });
    }

    if (type === "preview") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      if (getFileExt(filePath) !== "docx") {
        return NextResponse.json({ error: "Preview not available for this file type" }, { status: 400 });
      }
      if (stat.size > DOCX_PREVIEW_MAX_BYTES) {
        return NextResponse.json({ error: "DOCX too large for preview (>10MB)" }, { status: 413 });
      }

      const mammoth = await import("mammoth");
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          externalFileAccess: false,
          convertImage: mammoth.images.dataUri,
        }
      );
      const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (type === "watch") {
      if (stat && !stat.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      let watcher: fs.FSWatcher | null = null;
      let lastMtimeMs = stat?.mtimeMs ?? 0;
      let lastCtimeMs = stat?.ctimeMs ?? 0;
      let lastIno = stat?.ino ?? 0;
      let lastSize = stat?.size ?? 0;
      let lastExists = stat !== undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let cleanup: (closeController: boolean) => void = () => { watcher?.close(); };
      const stream = new ReadableStream({
        start(controller) {
          let closed = false;
          const abort = () => cleanup(true);
          cleanup = (closeController) => {
            if (closed) return;
            closed = true;
            clearInterval(heartbeat);
            watcher?.close();
            watcher = null;
            request.signal.removeEventListener("abort", abort);
            if (closeController) {
              try { controller.close(); } catch { /* already closed */ }
            }
          };
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) { cleanup(true); return; }
          const send = (eventName: string, data: Record<string, unknown>) => {
            if (closed) return;
            const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
            try {
              controller.enqueue(new TextEncoder().encode(payload));
            } catch {
              cleanup(false);
            }
          };
          try {
            const watchedDirectory = path.dirname(filePath);
            watcher = fs.watch(watchedDirectory, (_eventType, changedName) => {
              if (
                changedName != null
                && !samePath(path.join(watchedDirectory, changedName.toString()), filePath)
              ) return;
              try {
                const s = fs.statSync(filePath);
                // Some platforms emit watch events for file reads/attribute
                // access. Ignore those or the client's refresh read loops.
                if (
                  lastExists
                  && s.mtimeMs === lastMtimeMs
                  && s.ctimeMs === lastCtimeMs
                  && s.ino === lastIno
                  && s.size === lastSize
                ) return;
                lastExists = true;
                lastMtimeMs = s.mtimeMs;
                lastCtimeMs = s.ctimeMs;
                lastIno = s.ino;
                lastSize = s.size;
                send("change", {
                  mtime: s.mtime.toISOString(),
                  size: s.size,
                  version: getFileVersion(s),
                });
              } catch {
                if (!lastExists) return;
                lastExists = false;
                send("change", { mtime: new Date().toISOString(), size: 0 });
              }
            });
            watcher.on("error", () => cleanup(true));
            heartbeat = setInterval(() => send("heartbeat", {}), 30_000);
            // The client snapshots only after this event, so emit it after the
            // watcher exists to avoid dropping changes between those steps.
            send("connected", {
              filePath,
              version: stat ? getFileVersion(stat) : null,
            });
          } catch {
            send("error", { message: "Failed to watch file" });
            cleanup(true);
          }
        },
        cancel() {
          cleanup(false);
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // type === "list"
    if (!stat?.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }

    // Avoid per-entry stat calls for normal files and directories. Symlinks and
    // filesystems without directory type information use the stat fallback.
    const dirents = fs.readdirSync(filePath, { withFileTypes: true });
    const entries = dirents
      .filter((d) => !isIgnoredEntryName(d.name))
      .flatMap((d) => {
        const isDir = resolveDirentIsDirectory(d, path.join(filePath, d.name));
        return isDir === null
          ? []
          : [{ name: d.name, isDir, size: 0, modified: "" }];
      })
      .sort((a, b) => {
        // Dirs first, then files, both alphabetically
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    return NextResponse.json({ entries, path: filePath });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
