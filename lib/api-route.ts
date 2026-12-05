import { NextResponse } from "next/server";
import { errorMessage } from "./errors";
import { isRecord } from "./model-config-validation";
import { hasJsonContentType, isApiRequestAllowed } from "./request-security";

export function jsonError(error: string, status: number, extra?: Record<string, unknown>, init?: ResponseInit) {
  return NextResponse.json({ ...extra, error }, { ...init, status });
}

export function withApiError<Args extends unknown[]>(
  handler: (...args: Args) => Response | Promise<Response>,
  fallbackStatus: number | ((error: unknown) => number | Response) = 500,
) {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      const fallback = typeof fallbackStatus === "function" ? fallbackStatus(error) : fallbackStatus;
      return fallback instanceof Response ? fallback : jsonError(errorMessage(error), fallback);
    }
  };
}

export function guardApiRequest(req: Request) {
  return isApiRequestAllowed(req) ? null : jsonError("Untrusted API request", 403);
}

export function guardJsonMutation(req: Request) {
  return guardApiRequest(req) ?? (hasJsonContentType(req) ? null : jsonError("Content-Type must be application/json", 415));
}

export async function readJsonMutation<T = Record<string, unknown>>(
  req: Request,
  opts?: { invalidJson?: string; notObject?: string },
): Promise<T | Response> {
  const denied = guardJsonMutation(req);
  if (denied) return denied;
  let body: unknown;
  try { body = await req.json(); }
  catch { return jsonError(opts?.invalidJson ?? "Invalid JSON", 400); }
  return isRecord(body) ? body as T : jsonError(opts?.notObject ?? "Expected an object", 400);
}
