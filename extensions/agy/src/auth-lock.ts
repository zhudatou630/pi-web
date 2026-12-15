// Shared by Next's provider page and the path-loaded extension. Do not import the ACP runtime here.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";

interface AuthRuntime {
  prepareSignIn(): Promise<() => void>;
}

const registry = globalThis as typeof globalThis & { __piAgyAuthRuntime?: AuthRuntime };

export function registerAuthRuntime(runtime: AuthRuntime): void {
  registry.__piAgyAuthRuntime = runtime;
}

export async function prepareSignIn(): Promise<() => void> {
  const release = await registry.__piAgyAuthRuntime?.prepareSignIn() ?? (() => {});
  try {
    // Invalidate before changing credentials, while the login lock blocks new ACP processes.
    // A cancelled switch can already have signed out, and there may be no local runtime.
    const file = join(directory(), "auth-generation");
    const temp = file + ".tmp";
    writeFileSync(temp, randomUUID(), { mode: 0o600 });
    renameSync(temp, file);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function directory(): string {
  return process.env.PI_AGY_ACP_HOME ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "pi-agy-acp");
}

export function authGeneration(home: string): string | undefined {
  try { return readFileSync(join(home, "auth-generation"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const options = { realpath: false, stale: 60_000 };

export function authLocked(): boolean {
  return lockfile.checkSync(join(directory(), "login"), options);
}

/** A browser can hold the login prompt open for minutes; proper-lockfile renews the lease. */
export async function acquireAuthLock(): Promise<() => void> {
  const dir = directory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    let lost = false;
    const release = lockfile.lockSync(join(dir, "login"), {
      ...options,
      onCompromised() {
        lost = true;
        console.error("[pi-web] Antigravity sign-in lock lost");
      },
    });
    return () => { if (!lost) release(); };
  } catch {
    throw new Error("Cannot start sign-in. Check for another Antigravity login and try again.");
  }
}
