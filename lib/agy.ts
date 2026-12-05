import { accessSync, constants, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { getAgentDir, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { readJsonObjectSync } from "./atomic-file";
import { samePath } from "./paths";

/**
 * Built-in Antigravity provider (`extensions/agy`, formerly the pi-agy-acp package). Off by default,
 * switched on from Settings › Models. Loaded by file path through pi's extension loader, never bundled:
 * it locates its helper script with `import.meta.url`. `next dev` and `bin/pi-web.js` both run in the package root.
 */
export const AGY_EXTENSION_PATH = join(process.cwd(), "extensions", "agy", "src", "index.ts");
/** How a sub-agent snapshot names it: the path differs between a dev checkout and the npm install. */
export const AGY_EXTENSION_REF = "pi-web:agy";

/** A snapshot ref for an extension path: the built-in agy by name, anything else by path. */
export function extensionRef(path: string): string {
  return samePath(path, AGY_EXTENSION_PATH) ? AGY_EXTENSION_REF : path;
}

function statePath(agentDir: string): string {
  return join(agentDir, "pi-web", "agy.json");
}

export function isAgyEnabled(agentDir = getAgentDir()): boolean {
  try {
    return readJsonObjectSync(statePath(agentDir), "Invalid agy settings").enabled === true;
  } catch {
    return false; // missing or unreadable: off, the default
  }
}

export function setAgyEnabled(enabled: boolean, agentDir = getAgentDir()): void {
  const path = statePath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ enabled }, null, 2)}\n`);
  renameSync(temp, path);
}

// git:host/owner/pi-agy-acp[@ref], npm:pi-agy-acp[@version], or a local checkout path.
const AGY_PACKAGE = /(?:^|[/:\\])pi-agy-acp(?:@[^/\\]*)?[/\\]?$/;

/** A pi-agy-acp package provides the same provider and tools: it wins. pi loads global and project packages both. */
export function isAgyPackageInstalled(settings: SettingsManager): boolean {
  return [settings.getGlobalSettings().packages, settings.getProjectSettings().packages]
    .some((packages) => (packages ?? []).some((entry) => AGY_PACKAGE.test(typeof entry === "string" ? entry : entry.source)));
}

/** `additionalExtensionPaths` that load the built-in provider, when it is on and no package provides it. */
export function agyExtensionPaths(settings: SettingsManager, agentDir = getAgentDir()): string[] {
  return isAgyEnabled(agentDir) && !isAgyPackageInstalled(settings) ? [AGY_EXTENSION_PATH] : [];
}

/** Candidate executable filenames for `agy` in a PATH or bin directory. */
export function agyExecutableNames(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? ["agy.exe", "agy"] : ["agy"];
}

/** The `agy` CLI, found like the extension's `Runtime.agyPath()` (`extensions/agy/src/runtime.ts`). */
export function findAgyCli(agentDir = getAgentDir(), platform: NodeJS.Platform = process.platform): string | null {
  let configured: unknown;
  try {
    const home = process.env.PI_AGY_ACP_HOME ?? join(agentDir, "pi-agy-acp");
    configured = readJsonObjectSync(join(home, "config.json"), "Invalid agy config").agyPath;
  } catch {
    // no config
  }
  const names = agyExecutableNames(platform);
  const candidates = [typeof configured === "string" ? configured : undefined, process.env.PI_AGY_BIN];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) candidates.push(join(dir, name));
  }
  for (const name of names) candidates.push(join(homedir(), ".local", "bin", name));
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const absolute = resolve(candidate);
      accessSync(absolute, constants.X_OK);
      if (statSync(absolute).isFile()) return absolute;
    } catch {
      // not executable here
    }
  }
  return null;
}
