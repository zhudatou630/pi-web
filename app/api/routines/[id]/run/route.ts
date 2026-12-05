import { withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { startManualRoutineRun } from "@/lib/routine-runner";
import { routineErrorStatus } from "../../request";

// POST /api/routines/[id]/run — "Run now"; 409 while the previous run is going.
export const POST = withApiError(async (_req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  return NextResponse.json({ run: await startManualRoutineRun(id) }, { status: 202 });
}, routineErrorStatus);
