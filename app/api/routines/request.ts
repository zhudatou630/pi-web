import { jsonError } from "@/lib/api-route";
import { RoutineError } from "@/lib/routines";

export function routineErrorStatus(error: unknown) {
  if (error instanceof RoutineError) return error.status;
  return error instanceof SyntaxError ? jsonError("Invalid JSON", 400) : 500;
}
