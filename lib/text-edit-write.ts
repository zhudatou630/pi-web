import fs from "node:fs";
import path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { FileMutationError, resolveManagedEntry, resolveMutationDirectory } from "./file-manage";
import { replaceFileContentsSync } from "./file-upload";
import { encodeEditedText, MAX_TEXT_EDIT_REQUEST_BYTES, sha256Hex, TextEditError } from "./text-edit";

// A saved file can be larger than its JSON text after CRLF conversion.
const MAX_BASE_FILE_BYTES = 2 * MAX_TEXT_EDIT_REQUEST_BYTES;

export class TextEditConflictError extends TextEditError {
  constructor() {
    super(409, "The file changed on disk");
  }
}

function editableEntry(target: string, allowedRoots: Set<string>) {
  const entry = resolveManagedEntry(target, allowedRoots);
  if (!entry.stat.isFile()) throw new FileMutationError("Not a regular file", 400);
  return entry;
}

export function resolveEditableFile(target: string, allowedRoots: Set<string>): string {
  return editableEntry(target, allowedRoots).canonical;
}

export function isEditableFile(target: string, allowedRoots: Set<string>): boolean {
  try {
    resolveEditableFile(target, allowedRoots);
    return true;
  } catch {
    return false;
  }
}

function readSameEditableFile(target: string, allowedRoots: Set<string>, filePath: string): Buffer {
  const { canonical, stat } = editableEntry(target, allowedRoots);
  if (canonical !== filePath || stat.size > MAX_BASE_FILE_BYTES) throw new TextEditConflictError();
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new TextEditConflictError();
    }
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
    }
    if (read !== stat.size) throw new TextEditConflictError();
    return bytes.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

export async function writeEditedTextFile(target: string, text: unknown, base: unknown, allowedRoots: Set<string>): Promise<{ sha256: string }> {
  if (typeof text !== "string") throw new TextEditError(400, "text must be a string");
  if (typeof base !== "string" || !/^[0-9a-f]{64}$/.test(base)) throw new TextEditError(400, "base must be a SHA-256 hash");
  const filePath = resolveEditableFile(target, allowedRoots);
  return withFileMutationQueue(filePath, async () => {
    const readBase = () => {
      const current = readSameEditableFile(target, allowedRoots, filePath);
      if (sha256Hex(current) !== base) throw new TextEditConflictError();
      return current;
    };
    const verifyParent = () => {
      if (resolveMutationDirectory(path.dirname(target), allowedRoots) !== path.dirname(filePath)) {
        throw new TextEditConflictError();
      }
    };
    const bytes = encodeEditedText(text, readBase());
    // shortcut: the last check and rename are synchronous, not atomic against external writers; use a native conditional rename if available.
    replaceFileContentsSync(filePath, bytes, readBase, verifyParent);
    return { sha256: sha256Hex(bytes) };
  });
}
