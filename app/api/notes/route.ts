import { withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { createNote, listNotes } from "@/lib/notes-store";
import { noteErrorStatus, readNoteBody } from "./request";

// GET /api/notes — every note (docs/notes.md).
export const GET = withApiError(() => {
  return NextResponse.json({ notes: listNotes() });
}, noteErrorStatus);

// POST /api/notes  body: { text, kind?, tag? }
export const POST = withApiError(async (req: Request) => {
  return NextResponse.json({ note: await createNote(await readNoteBody(req) as Parameters<typeof createNote>[0]) }, { status: 201 });
}, noteErrorStatus);
