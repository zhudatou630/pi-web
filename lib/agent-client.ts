// Client-side helper for POST /api/agent/[id].
//
// Every /api/agent/[id] route returns one of:
//   { success: true, data: <result> }
//   { error: string }              (non-2xx)
//
// Call sites previously repeated the same 5-line fetch block 13× in
// hooks/useAgentSession.ts. This helper collapses that down to one line.

import { missingCwdFromBody } from "./missing-cwd";
import { invalidateModelsClientCache } from "./models-client-cache";

// These commands also persist the default model/effort for new sessions.
const DEFAULT_CHANGING_COMMANDS = new Set(["set_model", "set_thinking_level"]);

export const EXTENSION_REPORTED_CODE = "extension_reported";

export class AgentCommandError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly accepted?: boolean,
    public readonly reason?: string,
    public readonly cwd?: string,
  ) {
    super(message);
    this.name = "AgentCommandError";
  }
}

export function isPromptRejectedError(error: unknown): error is AgentCommandError {
  return error instanceof AgentCommandError
    && error.code === "prompt_rejected"
    && error.accepted === false;
}

export async function sendAgentCommand<T = unknown>(
  sessionId: string,
  command: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(`/api/agent/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
    signal,
  });
  const body = (await res.json().catch((error) => {
    if (res.ok && command.type === "extension_ui_input") throw error;
    return {};
  })) as {
    success?: boolean;
    data?: T;
    error?: string;
    code?: string;
    accepted?: boolean;
  };
  if (!res.ok || body.error) {
    throw new AgentCommandError(
      body.error ?? `HTTP ${res.status}`,
      res.status,
      body.code,
      body.accepted,
      missingCwdFromBody(body)?.reason,
      missingCwdFromBody(body)?.cwd,
    );
  }
  if (DEFAULT_CHANGING_COMMANDS.has(command.type as string)) invalidateModelsClientCache();
  return body.data as T;
}
