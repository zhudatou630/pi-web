const globals = globalThis as Record<string, unknown>;

/** Keep process-wide state under its original key across hot reloads. */
export function getGlobalSingleton<T>(key: string, init: () => T): T {
  return (globals[key] ??= init()) as T;
}
