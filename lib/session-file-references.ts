import os from "node:os";
import { getRpcSession } from "./rpc-manager";
import { getSessionEntries, resolveSessionPath } from "./session-reader";
import {
  isBashOutputPathReferencedByEntries,
  isFilePathReferencedByEntries,
  isValidSessionId,
} from "./session-file-references-core";

export { isFilePathReferencedByEntries };

export async function isFilePathReferencedBySession(filePath: string, sessionId: string | null): Promise<boolean> {
  if (!isValidSessionId(sessionId)) return false;
  try {
    const home = os.homedir();
    const wrapper = getRpcSession(sessionId);
    if (wrapper?.isAlive()) {
      const message = wrapper.streamingMessage;
      if (message?.role === "assistant" &&
          isFilePathReferencedByEntries(filePath, [{ type: "message", message }], home)) return true;
    }
    const sessionPath = await resolveSessionPath(sessionId);
    if (!sessionPath) return false;
    return isFilePathReferencedByEntries(filePath, getSessionEntries(sessionPath), home);
  } catch {
    return false;
  }
}

export async function isBashOutputPathReferencedBySession(filePath: string, sessionId: string | null): Promise<boolean> {
  if (!isValidSessionId(sessionId)) return false;
  try {
    const sessionPath = await resolveSessionPath(sessionId);
    if (!sessionPath) return false;
    return isBashOutputPathReferencedByEntries(filePath, getSessionEntries(sessionPath));
  } catch {
    return false;
  }
}
