export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export type RefusalStatus = 400 | 404 | 409;
const REFUSAL_STATUSES = new Set<number>([400, 404, 409]);

export function refusal(message: string, status: RefusalStatus): Error & { status: RefusalStatus; refusal: true } {
  return Object.assign(new Error(message), { status, refusal: true as const });
}

export function httpErrorStatus(error: unknown): number {
  // Next route bundles can have separate class instances; upstream statuses are not our refusals.
  const fields = error as { status?: unknown; refusal?: unknown } | null;
  return fields?.refusal === true && typeof fields.status === "number" && REFUSAL_STATUSES.has(fields.status)
    ? fields.status
    : 500;
}
