import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import type { BashSupervisor } from "./bash-supervision";
import { sanitizeProjectCommandEnvironment } from "./host-environment";

export { sanitizeProjectCommandEnvironment };

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
const ABORT_SETTLE_GRACE_MS = 1_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withAgentBinDirectory(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        agentBinDir,
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        env: environment,
        onData: (data) => { if (!released) onData(data); },
      });
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // A survivor outside Pi's kill tree can hold stdout open forever. Bound
      // settling, not execution; Pi still owns killing the process tree.
      // ponytail: unreachable children keep running; killing them needs SDK support.
      return new Promise<Awaited<ReturnType<BashOperations["exec"]>>>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(ABORT_SETTLE_GRACE_MS, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + ABORT_SETTLE_GRACE_MS, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/** Pi Web's bash, for a main session and its subagents alike. */
export function createProjectCommandBashToolDefinition(
  cwd: string,
  settings: ProjectShellSettings,
  supervisor: BashSupervisor,
  createOperations = createProjectCommandBashOperations,
) {
  // Kept across commands: on Windows pi remembers the shell it found per operations object.
  let shell: { path: string | undefined; operations: BashOperations } | undefined;
  return supervisor.createTool(createBashToolDefinition, cwd, () => {
    const path = settings.getShellPath();
    if (!shell || shell.path !== path) shell = { path, operations: createOperations({ shellPath: path }) };
    return {
      commandPrefix: settings.getShellCommandPrefix(),
      operations: shell.operations,
    };
  });
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
  supervisor: BashSupervisor;
}, createOperations = createProjectCommandBashOperations): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.registerTool({
        ...createProjectCommandBashToolDefinition(options.cwd, options.settings, options.supervisor, createOperations),
        // Active only when named (defaultTools / preset), like the built-in it replaces; also across ctx.reload().
        defaultActive: false,
      });
    },
  };
}

export function createProjectCommandPowerShellToolDefinition(cwd: string, supervisor: BashSupervisor, localOperations = createLocalPowerShellOperations()) {
  const operations = createProjectCommandBashOperations({ localOperations });
  return supervisor.createTool(createPowerShellToolDefinition, cwd, () => ({ operations }));
}

export function createProjectCommandPowerShellExtension(cwd: string, supervisor: BashSupervisor, localOperations?: BashOperations): InlineExtension {
  return {
    name: `${HOST_EXTENSION_NAME}-powershell`,
    hidden: true,
    factory: (pi) => {
      pi.registerTool({ ...createProjectCommandPowerShellToolDefinition(cwd, supervisor, localOperations), defaultActive: false });
    },
  };
}

export function preferUserShellExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  for (const [toolName, hostPath] of [
    ["bash", HOST_EXTENSION_PATH],
    ["powershell", `<inline:${HOST_EXTENSION_NAME}-powershell>`],
  ]) {
    base = preferUserShellExtension(base, toolName, hostPath);
  }
  return base;
}

function preferUserShellExtension(base: LoadExtensionsResult, toolName: string, hostPath: string): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === hostPath);
  if (hostExtensionIndex < 0) return base;

  const userShellOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has(toolName));
  if (!userShellOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === hostPath
      && error.error === `Tool "${toolName}" conflicts with ${userShellOwner.path}`
    )),
  };
}
