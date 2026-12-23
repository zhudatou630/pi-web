/** pi's tools whose `details.truncation` repeats the kept output already in the result's text. */
const TRUNCATING_TOOLS: ReadonlySet<unknown> = new Set(["bash", "powershell", "read", "grep", "find", "ls"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function omit(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

/**
 * A built-in tool's `details` without what the browser never reads: an `edit`'s `diff` beside its
 * `patch`, and `truncation.content`. Browser copies only; pi's own object is never changed.
 */
export function withoutRepeatedDetails(toolName: unknown, details: unknown): unknown {
  if (!isRecord(details)) return details;
  if (toolName === "edit") {
    return typeof details.patch === "string" && details.patch && Object.hasOwn(details, "diff") ? omit(details, "diff") : details;
  }
  return TRUNCATING_TOOLS.has(toolName) && isRecord(details.truncation) && Object.hasOwn(details.truncation, "content")
    ? { ...details, truncation: omit(details.truncation, "content") }
    : details;
}

/** The same for whatever carries the `details`: a tool result message, a final or a partial result. */
export function withoutRepeatedToolDetails<T>(toolName: unknown, result: T): T {
  if (!isRecord(result)) return result;
  const details = withoutRepeatedDetails(toolName, result.details);
  return details === result.details ? result : { ...result, details } as T;
}
