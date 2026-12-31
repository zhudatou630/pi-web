import type { AssistantContentBlock, ToolResultMessage } from "./types";
import { applyPatchPaths } from "./apply-patch";
import { resolveLocalFilePath } from "./file-links";
import { bridgeMutationPath, isApplyPatchToolName, isEditToolName, isWriteToolName } from "./tool-names";

export interface WrittenFile {
  /** Resolved absolute path of a file this turn wrote. */
  filePath: string;
}

function isFileWritingToolName(toolName: string): boolean {
  return isWriteToolName(toolName) || isEditToolName(toolName) || isApplyPatchToolName(toolName);
}

/** A catch-all bridge call (`*_tool`) whose ACP kind moves or deletes a file with a known path. */
export function isBridgeFileMutation(toolName: string, input: Record<string, unknown> | undefined): boolean {
  return bridgeMutationPath(toolName, input) !== null;
}

function readToolPath(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  const value = input.file_path ?? input.path;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Paths a call wrote. `apply_patch` has no path argument: the targets live inside
 * the patch document, and a `*** Move to:` target replaces the source path.
 */
function readToolPaths(toolName: string, input: Record<string, unknown> | undefined): string[] {
  const mutationTarget = bridgeMutationPath(toolName, input);
  if (mutationTarget) return [mutationTarget];
  const single = readToolPath(input);
  if (single) return [single];
  const patch = typeof input?.patch === "string" ? input.patch : null;
  return patch ? applyPatchPaths(patch) : [];
}

/**
 * Collect the distinct files a single assistant turn actually wrote.
 *
 * Every entry is derived from a `write`/`edit` tool call whose result arrived
 * and did not error — never from the reply text. A path the assistant merely
 * mentions in prose is not evidence that any file was touched, so it is not a
 * source here; the tool call is the record of what happened.
 *
 * Paths are resolved against `cwd`, deduped, and kept in first-seen order.
 */
export function extractTurnWrittenFiles(
  content: AssistantContentBlock[],
  toolResults: Map<string, ToolResultMessage> | undefined,
  cwd?: string,
  homeDir?: string,
): WrittenFile[] {
  const seen = new Set<string>();
  const writtenFiles: WrittenFile[] = [];

  for (const block of content) {
    if (block.type !== "toolCall") continue;
    if (!isFileWritingToolName(block.toolName) && !isBridgeFileMutation(block.toolName, block.input)) continue;

    // No result yet (still streaming) or the call failed — nothing was written.
    const result = toolResults?.get(block.toolCallId);
    if (!result || result.isError) continue;

    for (const rawPath of readToolPaths(block.toolName, block.input)) {
      // Tool arguments are filesystem paths, not hrefs: preserve characters such
      // as #, ?, and :digits that have special meaning in links and source refs.
      const filePath = resolveLocalFilePath(rawPath, cwd, homeDir);
      if (!filePath) continue;

      if (seen.has(filePath)) continue;
      seen.add(filePath);
      writtenFiles.push({ filePath });
    }
  }

  return writtenFiles;
}
