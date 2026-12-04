export const LAUNCHER_IPC_ENV = "PI_WEB_LAUNCHER_IPC";
export const LAUNCHER_GONE_EXIT_MS = 5_000;

const noop = () => {};

type LauncherProcess = Pick<NodeJS.Process, "env" | "pid" | "connected" | "send" | "once" | "kill" | "exit"> & {
  emit(event: "SIGTERM", signal: "SIGTERM"): boolean;
};

export function exitWithLauncher(
  proc: LauncherProcess = process,
  deadlineMs = LAUNCHER_GONE_EXIT_MS,
  platform: NodeJS.Platform = process.platform,
) {
  if (proc.env[LAUNCHER_IPC_ENV] !== "1") return;
  delete proc.env[LAUNCHER_IPC_ENV];
  if (typeof proc.send !== "function") return;

  const shutDown = () => {
    setTimeout(() => proc.exit(143), deadlineMs).unref();
    // On Windows, process.kill(pid, "SIGTERM") terminates immediately without running JS handlers.
    if (platform === "win32") {
      proc.emit("SIGTERM", "SIGTERM");
      return;
    }
    proc.kill(proc.pid, "SIGTERM");
  };
  if (proc.connected) proc.once("disconnect", shutDown);
  else shutDown();
}

export function ignoreClosedOutput(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]) {
  // Logging an uncaught write error to the same closed pipe can repeat forever.
  for (const stream of streams) {
    if (!stream.listeners("error").includes(noop)) stream.on("error", noop);
  }
}
