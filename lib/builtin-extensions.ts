import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getPackageDir,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionEvent,
  type ExtensionFactory,
  type ExtensionHandler,
  type InlineExtension,
  type McpTransportFactory,
} from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { safeMcpTransportFactory, type McpValueParsers } from "./mcp-transport";
import { loadSafeMcpConfig, type McpConfigValidator } from "./mcp-config-read";
import { editMcpConfigFileSync, patchMcpServer } from "./mcp-config-file";

/**
 * The CLI's built-in extensions. SDK sessions get
 * none of them by default. As `builtin: true` entries they are `builtin:<name>` resources:
 * `-builtin:<name>` in `extensions` and `--no-extensions` disable them, and `replaceable`
 * lets an installed extension that registers `/mcp` (pi-mcp-adapter) take over.
 */
export const BUILTIN_EXTENSION_NAMES = ["codemode", "tool-search", "mcp"] as const;

export const BUILTIN_EXTENSION_PREFIX = "builtin:";

const sdkFilePromises = new Map<string, Promise<unknown>>();

/**
 * Load a module the SDK ships but does not export, by file path under its `dist`. Loaded at
 * runtime from the installed SDK, not bundled: the bundler cannot follow a computed path.
 */
export function importSdkFile<T>(file: string): Promise<T> {
  let cached = sdkFilePromises.get(file);
  if (!cached) {
    cached = import(/* webpackIgnore: true */ /* turbopackIgnore: true */ pathToFileURL(join(getPackageDir(), "dist", file)).href)
      .catch((error) => {
        sdkFilePromises.delete(file);
        throw error;
      });
    sdkFilePromises.set(file, cached);
  }
  return cached as Promise<T>;
}

type McpTransport = ReturnType<McpTransportFactory>;
type StdioOptions = { command: string; env?: Record<string, string>; inheritEnv?: boolean };

let defaultTransportPromise: Promise<McpTransportFactory | null> | undefined;

function loadDefaultTransport(): Promise<McpTransportFactory | null> {
  defaultTransportPromise ??= importSdkFile<{ createDefaultTransport: McpTransportFactory }>("extensions/mcp/runtime.js")
    .then((runtime) => runtime.createDefaultTransport, (error) => {
      console.error("[pi-web] MCP transport unavailable:", error instanceof Error ? error.message : error);
      return null;
    });
  return defaultTransportPromise;
}

/**
 * The SDK's stdio transport passes the whole server environment to MCP servers. Rebuild it with
 * the environment project bash commands get: no `PORT` (some servers switch to HTTP on it),
 * `NODE_ENV`, `NEXT_*`, or `PI_WEB_PASSWORD`. Exported for the test.
 */
export function withProjectEnvironment(transport: McpTransport, baseEnvironment: NodeJS.ProcessEnv = process.env): McpTransport {
  const options = (transport as { options?: StdioOptions }).options;
  if (typeof options?.command !== "string") return transport; // HTTP
  const environment = Object.fromEntries(
    Object.entries(sanitizeProjectCommandEnvironment(baseEnvironment))
      .filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const Stdio = transport.constructor as new (options: StdioOptions) => McpTransport;
  return new Stdio({ ...options, inheritEnv: false, env: { ...environment, ...options.env } });
}

export async function loadSafeMcpTransport(): Promise<McpTransportFactory> {
  const [factory, parsers] = await Promise.all([
    loadDefaultTransport(),
    importSdkFile<McpValueParsers>("core/resolve-config-value.js"),
  ]);
  // Never fall back to the SDK's own factory: it would hand servers the whole environment.
  if (!factory) throw new Error("MCP transport unavailable in Pi Web; see the server log");
  return safeMcpTransportFactory(factory, parsers, withProjectEnvironment);
}

type PendingMcpStart = { start?: (ctx: ExtensionContext) => Promise<void> };

// Exported for the lifecycle test; keep the SDK's connection and tool-discovery logic intact.
export function deferMcpStart(factory: ExtensionFactory, pending: PendingMcpStart = {}): ExtensionFactory {
  return (pi) => {
    let startHandler: ExtensionHandler<ExtensionEvent, unknown> | undefined;
    let started = false;
    const start = async (ctx: ExtensionContext) => {
      if (started) return;
      started = true;
      delete pending.start;
      await startHandler?.({ type: "session_start", reason: "startup" }, ctx);
    };
    // Replaced built-ins still run their factories, but never receive session_start.
    pi.on("session_start", () => { pending.start = start; });
    return factory(new Proxy(pi, {
      get(target, property) {
        if (property === "on") return (event: string, handler: ExtensionHandler<ExtensionEvent, unknown>) => {
          if (event === "session_start") {
            startHandler = handler;
            return () => { startHandler = undefined; };
          }
          return Reflect.apply(target.on, target, [event, async (event: ExtensionEvent, ctx: ExtensionContext) => {
            // _prepareRun reconciles live tools after this event; MCP's own handler waits for direct tools.
            if (event.type === "before_agent_start") await start(ctx);
            if (event.type === "mcp_servers_change" && !started) return;
            try { return await handler(event, ctx); }
            finally {
              if (event.type === "session_shutdown") {
                started = false;
                delete pending.start;
              }
            }
          }]);
        };
        if (property === "registerCommand") return (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
          pi.registerCommand(name, {
            ...command,
            handler: async (args, ctx) => {
              await start(ctx);
              return command.handler(args, ctx);
            },
          });
        };
        return Reflect.get(target, property);
      },
    }));
  };
}

// Only the provider: /llama's command and widgets require the CLI's TUI.
export const llamaCppExtension: InlineExtension = {
  name: "llama.cpp",
  builtin: true,
  async factory(pi) {
    const { createLlamaProvider } = await importSdkFile<{ createLlamaProvider(): { provider: Provider } }>("extensions/llama/provider.js");
    pi.registerProvider(createLlamaProvider().provider);
  },
};

export interface SubagentMcpOptions {
  /** MCP servers the child may connect; `["*"]` = all. The rest are treated as disabled. */
  servers: readonly string[];
  /** The parent's directory: a child's own cwd may be a tmpdir worktree without the project's config. */
  configCwd: string;
}

export async function createBuiltinExtensions(subagent?: SubagentMcpOptions, sideChat = false): Promise<InlineExtension[]> {
  const [createTransport, validator, parsers] = await Promise.all([
    loadSafeMcpTransport(), importSdkFile<McpConfigValidator>("core/mcp-servers.js"),
    importSdkFile<McpValueParsers>("core/resolve-config-value.js"),
  ]);
  const pending: PendingMcpStart = {};
  return [
    // A child uses its parent's model runtime: no provider extension.
    ...(subagent ? [] : [llamaCppExtension]),
    {
      name: "codemode", replaceable: true, builtin: true,
      factory(pi) {
        // Pi 1.10 snapshots pending namespaces in codemode's before_agent_start, before MCP's own hook.
        pi.on("before_agent_start", (_, ctx) => pending.start?.(ctx));
        return createCodemodeExtension({ models: !sideChat })(pi);
      },
    },
    { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
    // The OAuth page must open in the user's browser, not on the server: the URL is
    // shown through ui.notify and the redirect URL is pasted back through ui.input.
    {
      name: "mcp",
      factory: deferMcpStart(createMcpExtension({
        openUrl: () => {}, createTransport,
        loadConfig: (ctx) => {
          const config = loadSafeMcpConfig({ agentDir: getAgentDir(), cwd: subagent?.configCwd ?? ctx.cwd, projectTrusted: ctx.isProjectTrusted() }, validator, parsers);
          if (!subagent || subagent.servers.includes("*")) return config;
          // Narrows only: a server switched off in the config stays off.
          return {
            ...config,
            servers: config.servers.map((server) => subagent.servers.includes(server.name)
              ? server
              : { ...server, config: { ...server.config, enabled: false } }),
          };
        },
        updateConfig: (entry, patch) => {
          const path = entry.override ?? entry.source;
          const projectRoot = entry.override || entry.scope === "project" ? dirname(dirname(path)) : undefined;
          editMcpConfigFileSync(path, (servers) => patchMcpServer(servers, entry.name, patch), projectRoot);
        },
      }), pending),
      replaceable: true,
      builtin: true,
    },
  ];
}
