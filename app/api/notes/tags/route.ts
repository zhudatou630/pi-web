import { withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { renameTag } from "@/lib/notes-store";
import { noteErrorStatus, readNoteBody } from "../request";

// PATCH /api/notes/tags  body: { from, to } — renames a tag on every note (merges into an existing one).
export const PATCH = withApiError(async (req: Request) => {
  const body = (await readNoteBody(req)) as { from?: unknown; to?: unknown } | null;
  await renameTag(body?.from, body?.to);
  return NextResponse.json({ ok: true });
}, noteErrorStatus);
