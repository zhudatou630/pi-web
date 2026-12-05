import { jsonError } from "@/lib/api-route";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { NOTE_REQUEST_MAX_BYTES, NoteError } from "@/lib/notes-store";

export const readNoteBody = (req: Request) => parseJsonWithinLimit(req, NOTE_REQUEST_MAX_BYTES);

export function noteErrorStatus(error: unknown) {
  if (error instanceof NoteError) return jsonError(error.message, error.status, error.note ? { note: error.note } : undefined);
  if (error instanceof RequestBodyTooLargeError) return 413;
  return error instanceof SyntaxError ? jsonError("Invalid JSON", 400) : 500;
}
