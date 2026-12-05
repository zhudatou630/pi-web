import { withApiError } from "@/lib/api-route";
import { NextResponse } from "next/server";
import { nextRunAt, parseRoutineInput, RoutineStore } from "@/lib/routines";
import { isRoutineSchedulerEnabled } from "@/lib/routine-scheduler-flag";
import { routineErrorStatus } from "./request";
import { assertRoutineTargetExists } from "./target";

// GET /api/routines — every routine with its next run time and recent runs.
export const GET = withApiError(() => {
  const now = new Date();
  const routines = new RoutineStore().list().map((routine) => ({
    ...routine,
    nextRunAt: nextRunAt(routine, now)?.toISOString() ?? null,
  }));
  return NextResponse.json({
    routines,
    schedulerEnabled: isRoutineSchedulerEnabled(),
    // Schedules fire in the server's local zone; the browser may be elsewhere.
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
}, routineErrorStatus);

// POST /api/routines  body: RoutineInput
export const POST = withApiError(async (req: Request) => {
  const input = parseRoutineInput(await req.json());
  await assertRoutineTargetExists(input.target);
  return NextResponse.json({ routine: await new RoutineStore().create(input) }, { status: 201 });
}, routineErrorStatus);
