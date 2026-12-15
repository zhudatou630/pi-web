import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { agyChildEnv, startLogin, type PendingLogin } from "../extensions/agy/src/auth";
import { acquireAuthLock, prepareSignIn } from "../extensions/agy/src/auth-lock";
import { invalidateModelsCache } from "./models-cache";

const run = promisify(execFile);
const registry = globalThis as typeof globalThis & {
  /** `takeover` may only cancel this flow; it cannot submit a code (only `id` can). */
  __piAgyLogin?: { id: string; takeover: string; login: PendingLogin; release: () => void };
};

/** Another tab or device is waiting on a sign-in. Retrying with `takeover` cancels exactly that flow. */
export class AgyLoginPendingError extends Error {
  readonly code = "LOGIN_PENDING";
  constructor(readonly takeover: string) {
    super("Another Antigravity sign-in is waiting for its code.");
  }
}

// Only the documented CLI owns the credentials. Never forward its raw output to the client.
export async function agyAccount(command: string) {
  const options = { env: agyChildEnv(), timeout: 15_000 };
  const versionRead = run(command, ["--version"], options).then(
    ({ stdout }) => stdout.trim().match(/^v?\d+\.\d+\.\d+$/)?.[0], () => undefined,
  );
  try {
    const [version, { stdout }] = await Promise.all([versionRead, run(command, ["login", "--status"], options)]);
    const email = /^Signed in as ([^\s@]+@[^\s@]+)(?:\s|$)/i.exec(stdout)?.[1];
    return { signedIn: true, email, version };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    if (failure.code === 1 && /not signed in/i.test(`${failure.stdout} ${failure.stderr}`)) {
      return { signedIn: false, version: await versionRead };
    }
    throw new Error("Could not check Antigravity login. Check that agy supports login --status.");
  }
}

export async function beginAgyAuth(
  command: string, action: "login" | "switch" | "logout", signal: AbortSignal, takeover?: string,
) {
  // A reloaded tab or another device lacks the flow ID: replacing the waiting prompt needs
  // the takeover token from a confirmed 409, so a stale confirm cannot cancel a newer flow.
  // finish removes its entry before verification, so it cannot be interrupted.
  const waiting = registry.__piAgyLogin;
  if (takeover && !waiting) throw new Error("The previous sign-in has ended. Check the current account and try again.");
  if (action === "login" && waiting) {
    if (takeover !== waiting.takeover) throw new AgyLoginPendingError(waiting.takeover);
    await completeAgyAuth(waiting.id);
  }
  const unlock = await acquireAuthLock();
  let resume: (() => void) | undefined;
  const release = () => {
    try { resume?.(); } finally { unlock(); }
  };
  const env = agyChildEnv();
  const options = { env, timeout: 20_000 };
  try {
    if (action === "switch") {
      const help = await run(command, ["login", "--help"], options).catch(() => null);
      if (!help || !(help.stdout + help.stderr).includes("--no-browser")) {
        throw new Error("Update agy before switching accounts. No sign-out was attempted.");
      }
    }
    resume = await prepareSignIn();
    if (signal.aborted) throw new Error("Request cancelled.");
    if (action !== "login") {
      try { await run(command, ["logout"], options); }
      catch { throw new Error("Could not confirm Antigravity sign-out. Check the account and try again."); }
      invalidateModelsCache();
      if (action === "logout") {
        release();
        return { ok: true };
      }
    }
    const login = await startLogin(command, env);
    const id = randomUUID();
    registry.__piAgyLogin = { id, takeover: randomUUID(), login, release };
    // The CLI also exits if the link expires or the user abandons the page.
    void login.closed.then(() => {
      if (registry.__piAgyLogin?.id !== id) return;
      delete registry.__piAgyLogin;
      release();
    });
    if (signal.aborted) login.cancel();
    return { id, url: login.url };
  } catch (error) {
    release();
    throw error;
  }
}

export async function completeAgyAuth(id: string, code?: string) {
  const pending = registry.__piAgyLogin;
  if (!pending || pending.id !== id) throw new Error("Sign-in expired. Start again.");
  // Claim once, before awaiting anything: two tabs must not submit or cancel the same code.
  delete registry.__piAgyLogin;
  try {
    if (code === undefined) pending.login.cancel();
    else {
      await pending.login.finish(code);
      invalidateModelsCache();
    }
    return { ok: true };
  } finally {
    await pending.login.closed;
    pending.release();
  }
}
