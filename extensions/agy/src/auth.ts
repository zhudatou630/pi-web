// Official Antigravity CLI sign-in (`agy login --no-browser`), shared by `/agy login` and pi-web's Provider page.
// Bundled by Next: keep this file free of imports from the rest of the extension.
import { type ChildProcess, execFile, spawn } from "node:child_process";

export function agyChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Don't leak Pi session details or its Node bootstrap to agy and its tools.
  for (const key of Object.keys(env)) if (key.startsWith("PI_") || key === "NODE_OPTIONS") delete env[key];
  return env;
}

const URL_TIMEOUT_MS = 20_000;
const CODE_TIMEOUT_MS = 10 * 60_000; // abandoned sign-ins must not keep the CLI waiting forever
const FINISH_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 20_000;
const MAX_CODE = 4096;

export interface PendingLogin {
  url: string;
  /** Sends the code (or the redirected address) and verifies with `agy login --status`. */
  finish(code: string): Promise<void>;
  /** Idempotent; also runs after finish or a timeout. */
  cancel(): void;
  /** Resolves once the CLI process is gone for any reason (early exit, cancel, timeout, finish). */
  closed: Promise<void>;
}

/** Errors carry fixed messages only: CLI output can echo codes or account details. */
export async function startLogin(command: string, env: NodeJS.ProcessEnv): Promise<PendingLogin> {
  const child = spawn(command, ["login", "--no-browser"], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => {}); // EPIPE once it exited; reported via the exit code
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(-1));
  });
  const cancel = () => stop(child);
  const abandon = setTimeout(cancel, CODE_TIMEOUT_MS);
  abandon.unref();
  void exited.then(() => clearTimeout(abandon));

  const url = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), URL_TIMEOUT_MS);
    // A long OAuth URL can span several pipe reads. Wait for its line ending.
    const readLink = () => {
      let out = "";
      return (d: Buffer) => {
        if (out.length >= 64_000) return;
        out += d.toString();
        const m = out.match(/https:\/\/accounts\.google\.com\/\S+(?=\s)/);
        if (m) { clearTimeout(timer); resolve(m[0]); }
      };
    };
    child.stdout!.on("data", readLink());
    child.stderr!.on("data", readLink());
    void exited.then(() => { clearTimeout(timer); resolve(undefined); });
  });
  if (!url) {
    cancel();
    throw new Error("agy gave no sign-in link. Update agy and try again.");
  }

  let finishing: Promise<void> | undefined;
  return {
    url,
    cancel,
    closed: exited.then(() => {}),
    finish(code: string) {
      return finishing ??= (async () => {
        const value = code.trim();
        // one line on stdin: a newline or control character would answer prompts we never saw
        if (!value || value.length > MAX_CODE || /[\x00-\x1f\x7f]/.test(value)) {
          cancel();
          throw new Error("Invalid authorization code.");
        }
        if (child.exitCode !== null || child.signalCode !== null) throw new Error("Sign-in expired. Start again.");
        clearTimeout(abandon); // the code arrived; verification has its own deadline
        child.stdin!.end(value + "\n");
        let timer: NodeJS.Timeout | undefined;
        const result = await Promise.race([exited, new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), FINISH_TIMEOUT_MS); })]);
        clearTimeout(timer);
        cancel();
        if (result === "timeout") throw new Error("Sign-in timed out. Try again.");
        if (result !== 0) throw new Error("Sign-in failed. Check the code and try again.");
        try {
          await new Promise<void>((resolve, reject) => {
            execFile(command, ["login", "--status"], { env, timeout: STATUS_TIMEOUT_MS }, (err) => (err ? reject(err) : resolve()));
          });
        } catch {
          throw new Error("Could not verify sign-in. Check agy login --status.");
        }
      })();
    },
  };
}

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  // the CLI may ignore SIGTERM while waiting on stdin
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000).unref();
}
